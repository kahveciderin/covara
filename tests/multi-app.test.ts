import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import { sqliteTable, text, integer } from "drizzle-orm/sqlite-core";
import { drizzle } from "drizzle-orm/libsql";
import { createClient as createLibsqlClient } from "@libsql/client";
import { z } from "zod";
import { createCovara } from "@/server/app";
import { resolveApp, getApp, normalizeHost } from "@/server/app-resolver";
import { requestContextMiddleware } from "@/server/request-context";
import { configureClientIp } from "@/server/request";
import { rsql } from "@/auth/rsql";
import {
  markImpersonate,
  createImpersonationMiddleware,
  setImpersonationPredicate,
  setImpersonationUserResolver,
  getImpersonation,
} from "@/server/impersonation";
import { requireAnyRole, requireRole, getUserRoles } from "@/auth/middleware";
import { clearAdminAuditLog, getAdminAuditLog } from "@/ui/admin-auth";
import type { UserContext } from "@/resource/types";
import { createTestApp, injectUser, testUser, get, post, patch, del, request } from "./helpers/hono";

const json = async (res: Response) => ({ status: res.status, body: await res.json() });

describe("resolveApp", () => {
  const build = (options: Parameters<typeof resolveApp>[0]) => {
    const app = createTestApp({ middleware: [requestContextMiddleware(), resolveApp(options)] });
    app.get("/whoami", (c) => c.json({ app: getApp(c), viaContext: getApp() }));
    return app;
  };
  const apps = {
    stickers: ["stickers.gsbs.app", "*.stickers.gsbs.app"],
    admin: "admin.gsbs.app",
  };

  afterEach(() => configureClientIp({ trustProxy: false }));

  it("maps the host to an app, ignoring case, port and a trailing dot", async () => {
    const app = build({ apps });
    for (const host of ["stickers.gsbs.app", "STICKERS.gsbs.APP:8787", "stickers.gsbs.app."]) {
      const { status, body } = await json(await app.request("/whoami", { headers: { host } }));
      expect(status).toBe(200);
      expect(body).toEqual({ app: "stickers", viaContext: "stickers" });
    }
    const admin = await json(await app.request("http://admin.gsbs.app/whoami"));
    expect(admin.body.app).toBe("admin");
  });

  it("matches wildcard subdomains but not the bare domain through the wildcard", async () => {
    const app = build({ apps: { eu: "*.gsbs.app" } });
    expect((await json(await app.request("http://x.gsbs.app/whoami"))).body.app).toBe("eu");
    expect((await app.request("http://gsbs.app/whoami")).status).toBe(404);
  });

  it("answers 404 for an unknown host by default", async () => {
    const app = build({ apps });
    const { status, body } = await json(await app.request("http://evil.example/whoami"));
    expect(status).toBe(404);
    expect(JSON.stringify(body)).toContain("evil.example");
  });

  it("uses the fallback for an unknown host", async () => {
    const app = build({ apps, fallback: "stickers" });
    expect((await json(await app.request("http://localhost:8787/whoami"))).body.app).toBe("stickers");
  });

  it("lets an unknown host through with no app when unknownHost is continue", async () => {
    const app = build({ apps, unknownHost: "continue" });
    const { status, body } = await json(await app.request("http://localhost/whoami"));
    expect(status).toBe(200);
    expect(body.app).toBeNull();
  });

  it("accepts a function resolver", async () => {
    const app = build({ apps: (host) => (host.endsWith(".gsbs.app") ? host.split(".")[0] : undefined) });
    expect((await json(await app.request("http://music.gsbs.app/whoami"))).body.app).toBe("music");
  });

  it("ignores X-Forwarded-Host unless trustProxy trusts the peer", async () => {
    const app = build({ apps });
    const headers = { host: "stickers.gsbs.app", "x-forwarded-host": "admin.gsbs.app" };
    expect((await json(await app.request("/whoami", { headers }))).body.app).toBe("stickers");

    configureClientIp({ trustProxy: "cloudflare" });
    expect((await json(await app.request("/whoami", { headers }))).body.app).toBe("stickers");

    configureClientIp({ trustProxy: 1 });
    expect((await json(await app.request("/whoami", { headers }))).body.app).toBe("admin");
  });

  it("reads the nearest proxy's X-Forwarded-Host entry when forced on", async () => {
    const app = build({ apps, trustForwardedHost: true });
    const headers = { host: "internal:3000", "x-forwarded-host": "admin.gsbs.app, stickers.gsbs.app" };
    expect((await json(await app.request("/whoami", { headers }))).body.app).toBe("stickers");
  });

  it("honours the app header only for known app names", async () => {
    const app = build({ apps, header: "x-covara-app" });
    const ok = await app.request("http://localhost/whoami", { headers: { "x-covara-app": "admin" } });
    expect((await json(ok)).body.app).toBe("admin");
    const bad = await app.request("http://localhost/whoami", { headers: { "x-covara-app": "nope" } });
    expect(bad.status).toBe(404);
  });

  it("refuses a host listed for two apps", () => {
    expect(() => resolveApp({ apps: { a: "x.app", b: "X.app" } })).toThrow(/both/);
  });

  it("normalises IPv6 hosts", () => {
    expect(normalizeHost("[::1]:8787")).toBe("[::1]");
    expect(normalizeHost("::1")).toBe("::1");
  });
});

const items = sqliteTable("ma_items", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull(),
  app: text("app").notNull(),
  userId: text("userId").notNull(),
});

describe("app in resource scopes and hooks (createCovara)", () => {
  let client: ReturnType<typeof createLibsqlClient>;

  beforeEach(async () => {
    client = createLibsqlClient({ url: ":memory:" });
    await client.execute(
      "CREATE TABLE ma_items (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, app TEXT NOT NULL, userId TEXT NOT NULL)"
    );
    for (const app of ["stickers", "music"]) {
      await client.execute(`INSERT INTO ma_items (title, app, userId) VALUES ('${app} item', '${app}', 'u1')`);
    }
  });
  afterEach(() => client.close());

  it("scopes get the app as a second argument, and getApp() works without a context", async () => {
    const db = drizzle(client);
    let hookApp: string | null = "unset";
    const app = createCovara({
      health: false,
      openapi: false,
      multiplex: false,
      middleware: [
        injectUser({ id: "u1" }),
        resolveApp({ apps: { stickers: "stickers.gsbs.app", music: "music.gsbs.app" } }),
      ],
    });
    app.resource(items, {
      id: items.id,
      db,
      auth: {
        read: async (u, ctx) => rsql`userId==${u.id};app==${ctx?.app ?? "none"}`,
        create: async (u) => rsql`userId==${u.id};app==${getApp() ?? "none"}`,
      },
      fields: { writable: [items.title, items.userId] },
      generatedFields: ["app"],
      hooks: {
        onBeforeCreate: async (ctx, data) => {
          hookApp = getApp(ctx.context);
          return { ...data, app: getApp(ctx.context)! };
        },
      },
    });

    const list = await json(await app.request("http://music.gsbs.app/api/ma_items"));
    expect(list.status).toBe(200);
    expect(list.body.items.map((i: { app: string }) => i.app)).toEqual(["music"]);

    const created = await app.request("http://stickers.gsbs.app/api/ma_items", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "new", userId: "u1" }),
    });
    expect(created.status).toBe(201);
    expect(hookApp).toBe("stickers");
    expect((await created.json()).app).toBe("stickers");
  });
});

const mkUser = (id: string, metadata?: Record<string, unknown>): UserContext =>
  testUser({ id, email: `${id}@test.com`, metadata });

const USERS: Record<string, UserContext> = {
  admin: mkUser("admin", { roles: ["admin"] }),
  alice: mkUser("alice"),
};

const docs = sqliteTable("ro_docs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull(),
  userId: text("userId").notNull(),
});

describe("read-only impersonation", () => {
  let client: ReturnType<typeof createLibsqlClient>;
  const isAdmin = (u: UserContext | null) => getUserRoles(u).includes("admin");

  beforeEach(async () => {
    clearAdminAuditLog();
    client = createLibsqlClient({ url: ":memory:" });
    await client.execute("CREATE TABLE ro_docs (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, userId TEXT NOT NULL)");
    await client.execute("INSERT INTO ro_docs (title, userId) VALUES ('alice doc', 'alice'), ('admin doc', 'admin')");
  });
  afterEach(() => {
    client.close();
    setImpersonationPredicate(null);
    setImpersonationUserResolver(null);
  });

  const buildApp = (real: UserContext, options: Parameters<typeof createImpersonationMiddleware>[0]) => {
    const db = drizzle(client);
    const app = createCovara({
      health: false,
      openapi: false,
      multiplex: false,
      auth: { router: new Hono(), middleware: injectUser(real) },
      impersonation: options,
    });
    app.resource(docs, {
      id: docs.id,
      db,
      auth: { scope: async (u) => rsql`userId==${u.id}` },
      procedures: {
        rename: {
          input: z.object({ id: z.number(), title: z.string() }),
          handler: async () => ({ ok: true }),
        },
        peek: { handler: async (ctx) => ({ user: ctx.user?.id }) },
      },
    });
    app.get("/me", (c) => c.json({ user: c.get("user")?.id, impersonation: getImpersonation(c) }));
    return app;
  };

  const options = {
    predicate: (u: UserContext | null) => isAdmin(u),
    resolveUser: (id: string) => USERS[id] ?? null,
    mode: "read-only" as const,
  };

  it("reads as the target user without the admin UI", async () => {
    const app = buildApp(USERS.admin, options);
    const res = await get(app, "/api/ro_docs", markImpersonate("alice"));
    expect(res.status).toBe(200);
    expect(res.body.items.map((d: { userId: string }) => d.userId)).toEqual(["alice"]);
    const me = await get(app, "/me", markImpersonate("alice"));
    expect(me.body).toEqual({
      user: "alice",
      impersonation: { impersonatorId: "admin", impersonatedId: "alice", mode: "read-only" },
    });
  });

  it("refuses every mutating request, RPC included, with 403", async () => {
    const app = buildApp(USERS.admin, options);
    const h = markImpersonate("alice");
    expect((await post(app, "/api/ro_docs", { title: "x", userId: "alice" }, h)).status).toBe(403);
    expect((await patch(app, "/api/ro_docs/1", { title: "x" }, h)).status).toBe(403);
    expect((await del(app, "/api/ro_docs/1", undefined, h)).status).toBe(403);
    expect((await request(app, "PUT", "/api/ro_docs/1", { title: "x", userId: "alice" }, h)).status).toBe(403);
    expect((await post(app, "/api/ro_docs/rpc/rename", { id: 1, title: "x" }, h)).status).toBe(403);
    expect((await post(app, "/api/ro_docs/batch", { operations: [] }, h)).status).toBe(403);
    const rows = await client.execute("SELECT title FROM ro_docs WHERE userId = 'alice'");
    expect(rows.rows[0].title).toBe("alice doc");
  });

  it("allowWhileReadOnly lets chosen POSTs through", async () => {
    const app = buildApp(USERS.admin, {
      ...options,
      allowWhileReadOnly: (c) => c.req.path.endsWith("/rpc/peek"),
    });
    const res = await post(app, "/api/ro_docs/rpc/peek", {}, markImpersonate("alice"));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: { user: "alice" } });
  });

  it("does not restrict the admin's own requests or read-write impersonation", async () => {
    const ro = buildApp(USERS.admin, options);
    expect((await post(ro, "/api/ro_docs", { title: "mine", userId: "admin" })).status).toBe(201);
    const rw = buildApp(USERS.admin, { ...options, mode: "read-write" });
    expect((await post(rw, "/api/ro_docs", { title: "as alice", userId: "alice" }, markImpersonate("alice"))).status).toBe(201);
  });

  it("lets a function choose the mode per admin and target", async () => {
    const app = buildApp(USERS.admin, {
      ...options,
      mode: ({ target }) => (target.id === "alice" ? "read-only" : "read-write"),
    });
    expect((await post(app, "/api/ro_docs", { title: "x", userId: "alice" }, markImpersonate("alice"))).status).toBe(403);
  });

  it("writes one impersonation.start audit entry per admin/target/window", async () => {
    const app = buildApp(USERS.admin, options);
    await get(app, "/api/ro_docs", markImpersonate("alice"));
    await get(app, "/api/ro_docs", markImpersonate("alice"));
    await post(app, "/api/ro_docs", { title: "x", userId: "alice" }, markImpersonate("alice"));
    const entries = getAdminAuditLog().filter((e) => e.operation === "impersonation.start");
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      userId: "admin",
      userEmail: "admin@test.com",
      resource: "user",
      resourceId: "alice",
      details: { impersonatorId: "admin", impersonatedId: "alice", mode: "read-only", method: "GET" },
    });
    expect(typeof entries[0].details?.startedAt).toBe("string");
  });

  it("sends the start event to an audit function instead when given", async () => {
    const events: unknown[] = [];
    const app = buildApp(USERS.admin, { ...options, audit: (e) => void events.push(e) });
    await get(app, "/api/ro_docs", markImpersonate("alice"));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ impersonatorId: "admin", targetId: "alice", mode: "read-only" });
    expect(getAdminAuditLog().filter((e) => e.operation === "impersonation.start")).toHaveLength(0);
  });

  it("keeps the header inert for non-admins", async () => {
    const app = buildApp(USERS.alice, options);
    const res = await post(app, "/api/ro_docs", { title: "mine", userId: "alice" }, markImpersonate("admin"));
    expect(res.status).toBe(201);
  });

  it("works on a bare Hono app with the global predicate and resolver", async () => {
    setImpersonationPredicate((u) => isAdmin(u));
    setImpersonationUserResolver((id) => USERS[id] ?? null);
    const app = createTestApp({ user: USERS.admin, middleware: [createImpersonationMiddleware({ mode: "read-only" })] });
    app.post("/thing", (c) => c.json({ ok: true }));
    expect((await post(app, "/thing", {}, markImpersonate("alice"))).status).toBe(403);
    expect((await post(app, "/thing", {})).status).toBe(200);
  });
});

describe("requireAnyRole", () => {
  const build = (user: Partial<UserContext> | null, guard = requireAnyRole("admin", "support")) => {
    const app = createTestApp({ user, middleware: [guard] });
    app.get("/x", (c) => c.json({ ok: true }));
    return app;
  };

  it("401 when signed out, 403 when signed in without the role", async () => {
    expect((await get(build(null), "/x")).status).toBe(401);
    expect((await get(build({ id: "u", metadata: { role: "user" } }), "/x")).status).toBe(403);
    expect((await get(build({ id: "u" }), "/x")).status).toBe(403);
  });

  it("accepts metadata.role, metadata.roles and user.roles", async () => {
    expect((await get(build({ id: "u", metadata: { role: "admin" } }), "/x")).status).toBe(200);
    expect((await get(build({ id: "u", metadata: { roles: ["viewer", "support"] } }), "/x")).status).toBe(200);
    expect((await get(build({ id: "u", roles: ["admin"] } as Partial<UserContext>), "/x")).status).toBe(200);
  });

  it("refuses to be built without roles", () => {
    expect(() => requireAnyRole()).toThrow();
  });

  it("leaves requireRole as it was (string metadata.role only, 401)", async () => {
    expect((await get(build({ id: "u", metadata: { roles: ["admin"] } }, requireRole("admin")), "/x")).status).toBe(401);
    expect((await get(build({ id: "u", metadata: { role: "admin" } }, requireRole("admin")), "/x")).status).toBe(200);
  });
});
