// The Worker the workerd smoke test runs (bundled by esbuild, run in Miniflare).
// It imports Covara's public entry the way an app on Workers would.
import { drizzle } from "drizzle-orm/d1";
import { sqliteTable, text, integer } from "drizzle-orm/sqlite-core";
import { Hono } from "hono";
import {
  createCovara,
  createDurableObjectKV,
  setGlobalKV,
  cookieSession,
  createScheduledHandler,
  createCloudflareQueueProducer,
  createQueueConsumer,
  createRecurringManager,
  createTaskRegistry,
  defineTask,
  mountTaskStatusRoutes,
  type CovaraApp,
  type KVAdapter,
} from "../src/index";
import { KVSessionStore } from "../src/auth/stores/kv";
import { createR2Adapter, type R2Bucket } from "../src/storage/r2";
import { useFileResource } from "../src/storage/resource";

export { CovaraKVDurableObject } from "../src/index";

interface Env {
  DB: unknown;
  BUCKET: R2Bucket;
  COVARA_KV: Parameters<typeof createDurableObjectKV>[0];
  TASKS: Parameters<typeof createCloudflareQueueProducer>[0];
}

export const todos = sqliteTable("todos", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  done: integer("done", { mode: "boolean" }).notNull().default(false),
});

export const files = sqliteTable("files", {
  id: text("id").primaryKey(),
  userId: text("userId"),
  filename: text("filename").notNull(),
  mimeType: text("mimeType").notNull(),
  size: integer("size").notNull(),
  storagePath: text("storagePath").notNull(),
  url: text("url"),
  status: text("status").notNull().default("pending"),
  createdAt: integer("createdAt", { mode: "timestamp" }).notNull(),
});

const registry = createTaskRegistry();

const echo = defineTask<{ owner: string; text: string }, { echoed: string }>({
  name: "echo",
  handler: async (ctx, input) => {
    await ctx.reportProgress(50, "halfway");
    return { echoed: input.text.toUpperCase() };
  },
});
registry.register(echo);

const counted = defineTask<{ key: string }, number>({
  name: "count",
  handler: async (_ctx, input) => kvOf().incr(input.key),
});
registry.register(counted);

let kv: KVAdapter | undefined;
const kvOf = (): KVAdapter => {
  if (!kv) throw new Error("KV not initialized");
  return kv;
};

const init = (env: Env): KVAdapter => {
  kv ??= createDurableObjectKV(env.COVARA_KV);
  setGlobalKV(kv);
  return kv;
};

const users: Record<string, { id: string; email: string; name: string }> = {
  u1: { id: "u1", email: "u1@example.com", name: "User One" },
};

let app: CovaraApp | undefined;
const buildApp = (env: Env): CovaraApp => {
  const store = init(env);
  const db = drizzle(env.DB as never);
  const session = cookieSession({
    getUserById: async (id) => users[id] ?? null,
    store: new KVSessionStore({ kv: store }),
    cookieOptions: { domain: ".example.com" },
  });
  const producer = createCloudflareQueueProducer(env.TASKS, { kv: store });

  const covara = createCovara().resource(todos, { db, id: todos.id, auth: { public: { read: true, create: true, update: true, delete: true } } });
  covara.route(
    "/api/files",
    useFileResource(files, {
      db,
      id: files.id,
      storage: createR2Adapter({ binding: env.BUCKET }),
      auth: { public: { read: true, create: true, update: true, delete: true } },
      maxFileSize: 1024 * 1024,
    } as never)
  );

  const extra = new Hono();
  extra.post("/login", async (c) => {
    const issued = await session.issue(c, "u1");
    return c.json({ sessionId: issued.sessionId });
  });
  extra.get("/me", async (c) => {
    const result = await session.authenticate(c);
    return result.success ? c.json({ id: result.user!.id }) : c.json({ error: result.error }, 401);
  });
  extra.post("/enqueue", async (c) => {
    const body = (await c.req.json()) as { owner: string; text: string };
    return c.json({ id: await producer.enqueue(echo, body) });
  });
  extra.post("/recurring", async (c) => {
    const { key } = (await c.req.json()) as { key: string };
    return c.json({ id: await createRecurringManager(store).create(counted, { key }, { interval: 1 }) });
  });
  extra.get("/kv/:key", async (c) => c.json({ value: await store.get(c.req.param("key")) }));
  mountTaskStatusRoutes(extra, {
    kv: store,
    authorize: (c, task) => (task.input as { owner?: string }).owner === c.req.header("x-owner"),
  });
  covara.route("/smoke", extra);
  return covara;
};

const scheduled = createScheduledHandler<Env>((env) => {
  const store = init(env);
  return {
    recurring: { kv: store, producer: createCloudflareQueueProducer(env.TASKS, { kv: store }), registry },
    jobs: {
      marker: async ({ event }) => {
        await store.set("scheduled:last-cron", event.cron ?? "");
      },
    },
  };
});

export default {
  fetch(request: Request, env: Env, ctx: { waitUntil(p: Promise<unknown>): void }) {
    app ??= buildApp(env);
    return app.fetch(request, env, ctx as never);
  },
  async queue(batch: never, env: Env) {
    await createQueueConsumer({ kv: init(env), registry }).process(batch);
  },
  async scheduled(event: { cron?: string; scheduledTime?: number }, env: Env, ctx: { waitUntil(p: Promise<unknown>): void }) {
    await scheduled(event, env, ctx);
  },
};
