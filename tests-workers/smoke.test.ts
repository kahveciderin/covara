// workerd smoke test: bundles tests-workers/worker.ts the way wrangler would
// (esbuild, Node builtins left to nodejs_compat) and runs it in Miniflare with
// real D1, R2, Durable Object and Queues bindings. Local only, no network.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { build, type Plugin } from "esbuild";
import { builtinModules } from "node:module";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

let mf: Miniflare;
const BASE = "http://smoke.example.com";

const request = async (path: string, init: RequestInit & { headers?: Record<string, string> } = {}) => {
  const res = await mf.dispatchFetch(`${BASE}${path}`, init as never);
  return res as unknown as Response;
};

const json = async <T = Record<string, unknown>>(path: string, init: RequestInit & { headers?: Record<string, string> } = {}) => {
  const res = await request(path, init);
  return { status: res.status, body: (await res.json()) as T, headers: res.headers };
};

const waitFor = async <T>(fn: () => Promise<T>, ok: (value: T) => boolean, timeoutMs = 15_000): Promise<T> => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (ok(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out; last value: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
};

// What wrangler does for nodejs_compat: Node builtins stay external, and a
// CommonJS `require("buffer")` (which an ESM bundle can't do at runtime) is
// rewritten into an import of the builtin.
const builtins = new Set(builtinModules.flatMap((m) => [m, `node:${m}`]));
const nodeBuiltinRequires: Plugin = {
  name: "node-builtin-requires",
  setup(b) {
    b.onResolve({ filter: /.*/ }, (args) => {
      if (!builtins.has(args.path)) return undefined;
      if (args.kind === "require-call") return { path: args.path, namespace: "node-builtin-require" };
      return { path: args.path, external: true };
    });
    b.onLoad({ filter: /.*/, namespace: "node-builtin-require" }, (args) => {
      const spec = args.path.startsWith("node:") ? args.path : `node:${args.path}`;
      return { contents: `import * as m from "${spec}"; module.exports = m.default ?? m;`, loader: "js" };
    });
  },
};

beforeAll(async () => {
  const bundle = await build({
    entryPoints: ["tests-workers/worker.ts"],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    conditions: ["workerd", "worker", "browser"],
    target: "es2022",
    external: ["cloudflare:*"],
    plugins: [nodeBuiltinRequires],
    tsconfig: "tsconfig.json",
    logLevel: "error",
  });

  // Miniflare 5 takes a new config shape; convertV4MiniflareOptions maps the
  // long-standing (v4 / wrangler-like) option names onto it.
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: bundle.outputFiles[0].text,
      compatibilityDate: "2026-06-01",
      compatibilityFlags: ["nodejs_compat"],
      d1Databases: ["DB"],
      r2Buckets: ["BUCKET"],
      durableObjects: { COVARA_KV: "CovaraKVDurableObject" },
      queueProducers: { TASKS: "covara-tasks" },
      queueConsumers: { "covara-tasks": { maxBatchSize: 10, maxBatchTimeout: 1 } },
    })
  );
  await mf.ready;

  const d1 = await mf.getD1Database("DB");
  await d1.exec(
    "CREATE TABLE todos (id TEXT PRIMARY KEY, title TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0)"
  );
  await d1.exec(
    "CREATE TABLE files (id TEXT PRIMARY KEY, userId TEXT, filename TEXT NOT NULL, mimeType TEXT NOT NULL, size INTEGER NOT NULL, storagePath TEXT NOT NULL, url TEXT, status TEXT NOT NULL DEFAULT 'pending', createdAt INTEGER NOT NULL)"
  );
});

afterAll(async () => {
  await mf?.dispose();
});

describe("Covara on workerd", () => {
  it("serves CRUD over a D1-backed drizzle resource", async () => {
    const created = await json<{ id: string; title: string }>("/api/todos", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "t1", title: "write smoke test" }),
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ id: "t1", title: "write smoke test" });

    const one = await json<{ title: string }>("/api/todos/t1");
    expect(one.status).toBe(200);
    expect(one.body.title).toBe("write smoke test");

    const patched = await json<{ done: boolean }>("/api/todos/t1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ done: true }),
    });
    expect(patched.status).toBe(200);
    expect(patched.body.done).toBe(true);

    const list = await json<{ items?: unknown[]; data?: unknown[] }>("/api/todos");
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.body)).toContain("t1");

    expect((await request("/api/todos/t1", { method: "DELETE" })).status).toBeLessThan(300);
    expect((await request("/api/todos/t1")).status).toBe(404);
  });

  it("keeps cookie sessions in a Durable Object KV store", async () => {
    const login = await request("/smoke/login", { method: "POST" });
    expect(login.status).toBe(200);
    const setCookie = login.headers.get("set-cookie") ?? "";
    expect(setCookie).toMatch(/Domain=\.example\.com/i);
    const cookie = setCookie.split(";")[0];

    const me = await json<{ id: string }>("/smoke/me", { headers: { cookie } });
    expect(me.status).toBe(200);
    expect(me.body.id).toBe("u1");
    expect((await request("/smoke/me")).status).toBe(401);
  });

  it("streams a raw-body upload into R2 and reads it back", async () => {
    const payload = "hello from workerd ".repeat(1000);
    const upload = await json<{ id: string; size: number; storagePath: string }>("/api/files", {
      method: "POST",
      headers: {
        "content-type": "text/plain",
        "content-length": String(payload.length),
        "x-filename": "hello.txt",
      },
      body: payload,
    });
    expect(upload.status).toBe(201);
    expect(upload.body.size).toBe(payload.length);

    const bucket = await mf.getR2Bucket("BUCKET");
    const object = await bucket.get(upload.body.storagePath);
    expect(await object?.text()).toBe(payload);

    const tooBig = await request("/api/files", {
      method: "POST",
      headers: { "content-type": "text/plain", "content-length": String(2 * 1024 * 1024), "x-filename": "big.txt" },
      body: "x".repeat(2 * 1024 * 1024),
    });
    expect(tooBig.status).toBe(413);
  });

  it("enqueues a task on Queues, consumes it, and serves its status to the owner", async () => {
    const enqueued = await json<{ id: string }>("/smoke/enqueue", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ owner: "alice", text: "hi" }),
    });
    expect(enqueued.status).toBe(200);
    const id = enqueued.body.id;

    // Not the owner: indistinguishable from a missing task.
    expect((await request(`/smoke/tasks/${id}`, { headers: { "x-owner": "bob" } })).status).toBe(404);

    const done = await waitFor(
      () => json<{ status: string; result?: unknown; progress?: { percent: number } }>(`/smoke/tasks/${id}`, { headers: { "x-owner": "alice" } }),
      (r) => r.body.status === "completed"
    );
    expect(done.body.result).toEqual({ echoed: "HI" });
    expect(done.body.progress?.percent).toBe(50);
  });

  it("runs recurring tasks and custom jobs from the scheduled handler", async () => {
    const created = await json<{ id: string }>("/smoke/recurring", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ key: "ticks" }),
    });
    expect(created.status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 10));

    const worker = await mf.getWorker();
    const result = await worker.scheduled({ cron: "* * * * *", scheduledTime: new Date() });
    expect(result.outcome).toBe("ok");

    const marker = await json<{ value: string | null }>("/smoke/kv/scheduled:last-cron");
    expect(marker.body.value).toBe("* * * * *");

    // The tick enqueued the recurring task; the Queues consumer runs it.
    const ticks = await waitFor(
      () => json<{ value: string | null }>("/smoke/kv/ticks"),
      (r) => r.body.value !== null
    );
    expect(Number(ticks.body.value)).toBeGreaterThanOrEqual(1);
  });
});
