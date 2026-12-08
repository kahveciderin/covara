---
id: multi-app
title: Several apps on one Worker
sidebar_label: Several apps on one Worker
description: Serve several products (stickers.example.com, music.example.com, …) and an admin app from one Worker and one Covara backend — app from the Host, per-app plans and credits, SSO across subdomains, an admin realm, and read-only impersonation.
---

# Several apps on one Worker

One Covara backend can serve several products on their own subdomains plus a separate admin app, all from one Worker and one database:

```mermaid
flowchart LR
  S["stickers.example.com"] --> W
  M["music.example.com"] --> W
  A["admin.example.com"] --> W
  W["One Worker: createCovara()"] --> R{"resolveApp (Host)"}
  R --> DB[("One database, one billing account")]
```

Each request is tagged with its app from the Host header. Scopes, hooks, plans and credits then key off that app.

## Host → app

```typescript
import { createCovara, resolveApp, getApp } from "covara";

const app = createCovara({
  middleware: [
    resolveApp({
      apps: {
        stickers: ["stickers.example.com", "*.stickers.example.com"],
        music: "music.example.com",
        admin: "admin.example.com",
      },
      fallback: env.DEV ? "stickers" : undefined, // localhost in development
    }),
  ],
  auth,
});

app.get("/api/hello", (c) => c.json({ app: getApp(c) })); // "stickers" | "music" | "admin"
```

- Hosts are matched case-insensitively, without the port or a trailing dot. `*.domain` matches any subdomain (not `domain` itself).
- **Unknown host:** 404 by default. Set `fallback` to use an app instead, or `unknownHost: "continue"` to let the request through with no app (`getApp` returns `null`).
- **`apps` can be a function** `(host, c) => appName | undefined` when the mapping lives in a table.
- **Proxies:** `X-Forwarded-Host` is read only when `createCovara({ trustProxy })` trusts the peer (a hop count above 0, or the socket peer is in the trusted list). With `trustProxy: "cloudflare"` or none it is ignored: Cloudflare forwards the real Host itself. Force it with `trustForwardedHost: true | false`.
- **`header: "x-covara-app"`** lets a client name the app directly (local development, native apps). Off by default; only known app names are accepted, but the client picks it, so don't rely on the app as a security boundary when this is on.

### The app in scopes and hooks

`createCovara()` runs every request inside a request context, so the app is reachable where you aren't handed the Hono context:

```typescript
app.resource(projects, {
  id: projects.id,
  db,
  auth: {
    // Scopes get an optional second argument: { app, context }.
    read: async (user, ctx) => rsql`userId==${user.id};app==${ctx?.app}`,
    update: async (user) => rsql`userId==${user.id};app==${getApp()}`, // getApp() with no argument works too
  },
  fields: { writable: [projects.title] }, // the client can't choose the app column
  generatedFields: ["app"], // filled by the hook below, so input validation doesn't require it
  hooks: {
    // Create scopes aren't matched against the new row: stamp the app here.
    onBeforeCreate: async (ctx, data) => ({ ...data, app: getApp(ctx.context)! }),
  },
});
```

Scopes written as `(user) => ...` keep working. `getRequestContext()` returns the current Hono context anywhere inside the request. On Workers this uses `AsyncLocalStorage`, which `nodejs_compat` (already required by Covara) provides. On a bare Hono app, add `requestContextMiddleware()` yourself.

## Per-app plans

Keep one Stripe account and **one customer per user**; each app is its own subscription on that customer. Tag products and plans with the app:

```typescript
const product = await billing.catalog.createProduct({ name: "Stickers Pro", metadata: { app: "stickers" } });

const billing = createBilling({
  adapter,
  plans: [
    { key: "stickers_pro", priceId: "price_s1", type: "subscription", metadata: { app: "stickers" } },
    { key: "music_pro", priceId: "price_m1", type: "subscription", metadata: { app: "music" } },
  ],
});

// Pricing page for the current app:
const plans = (await billing.listPlans()).filter((p) => p.metadata?.app === getApp(c));
// Or straight from the catalog (filtering by metadata arrives in the same release):
const products = await billing.catalog.listProducts?.({ metadata: { app: "stickers" } });

// Checkout reuses the user's customer, so a second app adds a second subscription:
await billing.checkoutPlan(`${getApp(c)}_pro`, {
  customerId: user.metadata?.stripeCustomerId as string,
  successUrl: `https://${getApp(c)}.example.com/welcome`,
  metadata: { accountId: user.id, app: getApp(c)! },
});
```

Create the customer once (`billing.createCustomer({ email, metadata: { userId } })`) and store its id on the user. Webhooks carry the checkout `metadata`, so a `subscription.*` event tells you which app it is for; entitlement is "has an active subscription whose plan's `metadata.app` is this app".

## Per-app credits

Give each user one credits account per app: `user:<id>:<app>`.

```typescript
const account = `user:${user.id}:${getApp(c)}`;

const { ok } = await billing.credits.consume(account, cost, {
  reason: "render",
  idempotencyKey: `job:${taskId}`, // a retried request charges once
});
if (!ok) return c.json({ error: "Out of credits" }, 402);

try {
  await runJob(taskId);
} catch (err) {
  // Refund as a grant, with its own key so a retried failure refunds once.
  await billing.credits.grant(account, cost, { reason: "refund", idempotencyKey: `refund:${taskId}` });
  throw err;
}
```

Idempotency keys are unique per account, so `job:<taskId>` and `refund:<taskId>` never collide across apps. To grant plan credits to the right account, set the plan's `credits` and resolve the account from the webhook's `metadata.app`.

## One sign-in across apps (SSO)

All apps share the same user table and session store. Scope the session cookie to the parent domain so a sign-in on one subdomain is a sign-in on all of them:

```typescript
useAuth({
  session: cookieSession({
    getUserById,
    store, // shared, e.g. KV or the database
    cookieOptions: { domain: ".example.com" },
  }),
  // ...
});
```

Keep CSRF protection on: with a parent-domain cookie, every subdomain is same-site. If an app should not see the others' users, store the per-app data (profile, plan, credits) under the app instead of separate sessions.

## The admin realm

`admin.example.com` is just another app on the same backend. Guard its routes by app and by role:

```typescript
import { requireAnyRole, getApp } from "covara";

const admin = new Hono();
admin.use("*", async (c, next) => {
  if (getApp(c) !== "admin") return c.notFound(); // admin API only on the admin host
  await next();
});
admin.use("*", requireAnyRole("admin", "support"));
app.route("/api/admin", admin);
```

`requireAnyRole(...roles)` reads `user.metadata.role` (string), `user.metadata.roles` (array) and `user.roles`, and answers **401 when signed out and 403 when signed in without the role**. The older `requireRole(...roles)` is unchanged: it reads only the string `user.metadata.role` and answers 401 in both cases. `getUserRoles(user)` and `hasAnyRole(user, roles)` are the same checks as functions.

You don't need the built-in [admin UI](../tooling/admin-ui.md) for this; it can stay off.

## Read-only impersonation

Support staff can see a product exactly as a user does, without being able to change anything:

```typescript
const app = createCovara({
  middleware: [resolveApp({ apps })],
  auth,
  impersonation: {
    predicate: (user) => hasAnyRole(user, ["admin", "support"]),
    resolveUser: async (id) => toUserContext(await db.query.users.findFirst({ where: eq(users.id, id) })),
    mode: "read-only",
  },
});
```

The admin app sends `x-covara-impersonate: <userId>` (`markImpersonate(userId)` builds the header). When the real signed-in user passes `predicate`, the request runs as the target user, under their scopes. Then:

- **`mode: "read-only"`** refuses every request that isn't GET, HEAD or OPTIONS with **403**, before it reaches a route: resource creates, updates, deletes, batch writes, file uploads and RPC calls. Let a known read-only POST through with `allowWhileReadOnly: (c) => c.req.path.endsWith("/rpc/search")`. `mode` can also be a function `({ impersonator, target, c }) => "read-only" | "read-write"`, e.g. read-write only for admins. The default stays `"read-write"`.
- **Audit:** the first impersonated request for an admin/target/mode writes an `impersonation.start` entry with `logAdminAction`: who (`userId`, `details.impersonatorId`), whom (`resourceId`, `details.impersonatedId`), when (`timestamp`, `details.startedAt`), the mode, path, app and IP. It lands in the admin audit log and in `setAdminAuditSink` / `setAdminAuditAdapter`, admin UI or not. Repeats are folded per admin/target/mode for `auditIntervalMs` (30 minutes, per isolate). Pass `audit: (event) => ...` to send events elsewhere, or call `recordImpersonationStart({ impersonator, target, mode })` when the admin clicks "Impersonate" for an exact record.
- A forged header from someone who fails `predicate` is ignored, and the admin's own requests are never restricted.
- In handlers, `getImpersonation(c)` returns `{ impersonatorId, impersonatedId, mode }` or `null`.

With `adminUI` on, impersonation is wired automatically (read-write, the admin UI's predicate and `userManager`); pass `impersonation: { mode: "read-only" }` to restrict it, or `impersonation: false` to turn it off. On a bare Hono app, use `createImpersonationMiddleware(options)` after your auth middleware.
