---
id: workers
title: Deploy on Cloudflare Workers
sidebar_label: Cloudflare Workers
description: Run a Covara app at the edge — D1/Postgres, nodejs_compat, the Durable Object KV for shared state and sessions, cron via a scheduled() handler, Queues tasks and their limits, streaming R2 uploads, and SSE cost notes.
---

# Deploy on Cloudflare Workers

A `CovaraApp` is a Hono app, so it works directly as a Worker fetch handler.

```typescript
// src/worker.ts
import { drizzle } from "drizzle-orm/d1";
import { createCovara, type CovaraApp } from "covara";
import { todos } from "./schema";

interface Env { DB: D1Database }

let app: CovaraApp | undefined;

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    app ??= createCovara({ cors: true }).resource(todos, {
      db: drizzle(env.DB), id: todos.id, auth: { public: true },
    });
    return app.fetch(request, env, ctx);
  },
};
```

If your app needs nothing from `env`, `export default app` works too.

### D1 and transactions

Cloudflare D1 has **no interactive transactions** (drizzle's `db.transaction()` would issue `BEGIN`/`COMMIT`, which D1 rejects). Covara detects D1 automatically and adapts: single-statement mutations (create/update/replace/delete) auto-commit atomically, and batch upsert uses D1's atomic `db.batch()`. Two limitations are inherent to D1: `nestedWrites` creates run sequentially (not atomic), and a throwing `onAfter*` hook can't roll back an already-committed write. If you wire a custom driver the detection can't classify, set `transactions: true | false` in the resource config. See the [mutation-tracking contract](../contracts/track-mutations.md#engines-without-interactive-transactions-cloudflare-d1).

## wrangler.toml

`nodejs_compat` is required (Covara uses `node:crypto`):

```toml
name = "my-app"
main = "src/worker.ts"
compatibility_date = "2026-06-01"
compatibility_flags = ["nodejs_compat"]

[[d1_databases]]
binding = "DB"
database_name = "my-app-db"
database_id = "REPLACE_WITH_YOUR_D1_DATABASE_ID"
```

```bash
wrangler d1 create my-app-db          # copy database_id into wrangler.toml
npx drizzle-kit generate
wrangler d1 migrations apply my-app-db --local
wrangler d1 migrations apply my-app-db --remote
wrangler deploy
```

## PostgreSQL on Workers

Use `postgres-js` with a connection-string secret, and consider [Hyperdrive](https://developers.cloudflare.com/hyperdrive/) for pooling:

```typescript
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";

const buildApp = (env: { DATABASE_URL: string }) => {
  const client = postgres(env.DATABASE_URL, { max: 5, fetch_types: false });
  return createCovara({ cors: true }).resource(todos, { db: drizzle(client), id: todos.id });
};
```

```bash
wrangler secret put DATABASE_URL
```

See the full [database matrix](./databases.md).

## Shared state: Durable Object KV

The in-memory KV is per-isolate, and Cloudflare runs many isolates — without a shared KV, a mutation handled by one isolate never reaches [SSE subscribers](../realtime/subscriptions.md) on another, and rate limits/sessions aren't shared. Use the [Durable Object KV](./durable-object-kv.md):

```typescript
import { createCovara, createDurableObjectKV, setGlobalKV, type CovaraApp } from "covara";
export { CovaraKVDurableObject } from "covara";

interface Env { DB: D1Database; COVARA_KV: DurableObjectNamespace }

let app: CovaraApp | undefined;
const buildApp = (env: Env): CovaraApp => {
  // Safe to memoize: createDurableObjectKV derives a fresh DO stub per operation
  // (Workers requires request-scoped I/O), and subscription fan-out is set up
  // lazily per live SSE stream — no eager cross-request socket.
  setGlobalKV(createDurableObjectKV(env.COVARA_KV));
  return createCovara().resource(/* ... */);
};

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    app ??= buildApp(env);
    return app.fetch(request, env, ctx);
  },
};
```

```toml
[durable_objects]
bindings = [{ name = "COVARA_KV", class_name = "CovaraKVDurableObject" }]

[[migrations]]
tag = "v1"
new_sqlite_classes = ["CovaraKVDurableObject"]
```

Projects from `npx covara create --template cloudflare` wire all of this up. See [Durable Object KV](./durable-object-kv.md) for how it works.

### Sessions in the Durable Object KV

The default session store is in-memory (per isolate), so on Workers give `cookieSession` a KV-backed store. Set the cookie `domain` to share one login across subdomains (`app.example.com`, `admin.example.com`, ...):

```typescript
session: cookieSession({ getUserById, store: new KVSessionStore({ kv: createDurableObjectKV(env.COVARA_KV) }), cookieOptions: { domain: ".example.com" } }),
```

`KVSessionStore` is exported from `covara/auth`.

## Scaling across instances

Run as many instances as you like behind a load balancer. For realtime to stay correct, give every instance a shared distributed [KV](../platform/kv.md) (Redis on Node, the Durable Object KV on Workers) and initialize it via `initializeKV` so subscription fan-out is wired up:

```typescript
import { initializeKV } from "covara/kv";
await initializeKV({ type: "redis", redis: { url: env.REDIS_URL } });
```

`initializeKV` sets the global KV so a mutation on one instance reaches subscribers on another, and rate limits, sessions, and the task queue are shared. Cross-process subscription fan-out is established **lazily and per SSE stream** — each live stream opens its own subscribe connection to the distributed KV and closes it when it ends, so a process doing only KV ops never opens one. The in-memory KV is per-process and must not be used when state spans instances.

:::note Workers I/O safety
On Cloudflare Workers, request-scoped I/O objects must not be reused across requests. Covara handles this end-to-end: the Durable Object KV derives a fresh stub per operation, and each live SSE stream owns its **own** fan-out subscribe socket bound to its request context — so closing one stream never orphans another's, and a memoized `app` (`app ??= buildApp(env)`) is correct even under many concurrent subscriptions per isolate. `initializeEventSubscription()` still exists for back-compat but is no longer needed; fan-out self-establishes per subscription.
:::

## Cost: SSE subscriptions on Workers

Cloudflare bills **CPU time, not wall-clock time**. A long-lived idle SSE subscription costs essentially nothing while it waits — heartbeats and event pushes consume only microseconds of CPU each. Thousands of mostly-idle realtime connections are cheap to keep open.

## Background tasks on the edge

There's no long-lived poller on Workers. Tasks run on [Cloudflare Queues](../platform/tasks.md#cloudflare-queues), and anything that needs a timer (recurring tasks, the search outbox drain, blob deletions) runs from a Cron Trigger through `createScheduledHandler`.

### Cron: the scheduled() handler

```typescript
// src/worker.ts
import {
  createWorkersScheduledHandler, createCloudflareQueueProducer, createQueueConsumer,
  createDurableObjectKV, getTaskRegistry,
} from "covara";
export { CovaraKVDurableObject } from "covara";

export default {
  fetch: (request: Request, env: Env, ctx: ExecutionContext) => (app ??= buildApp(env)).fetch(request, env, ctx),

  queue: async (batch: MessageBatch, env: Env) =>
    createQueueConsumer({ kv: createDurableObjectKV(env.COVARA_KV), registry: getTaskRegistry() }).process(batch),

  scheduled: createWorkersScheduledHandler((env: Env) => {
    const kv = createDurableObjectKV(env.COVARA_KV);
    return {
      // fire due recurring schedules (scheduleRecurring, the billing reconcile task, ...) onto the queue
      recurring: { kv, producer: createCloudflareQueueProducer(env.TASK_QUEUE, { kv }), registry: getTaskRegistry() },
      searchOutbox: true,   // drainSearchOutbox(): needs the global KV + search
      blobDeletions: true,  // drainBlobDeletions(): deferred deletes from file resources
      jobs: {
        // your own work; check cron to run only on some triggers
        nightlyReport: async ({ cron, env }) => { if (cron === "0 3 * * *") await sendReport(env); },
      },
    };
  }),
} satisfies ExportedHandler<Env>;
```

```toml
[triggers]
crons = ["* * * * *", "0 3 * * *"]
```

All jobs run concurrently under `ctx.waitUntil`; one failing doesn't stop the others. Failures go to `onError(error, job, context)` (default: logged), and `throwOnError: true` rethrows after everything settles so the invocation shows as failed in the dashboard. `createWorkersScheduledHandler` returns `Promise<void>`, so it fits `ExportedHandler<Env>["scheduled"]`; `createScheduledHandler` takes the same options and resolves to `[{ job, ok, result | error }]` instead (useful in tests). Each job gets `cron` (the expression that fired) next to `event`, `env`, `ctx` and `now`. Pass a plain options object instead of a function when nothing depends on `env`. Notes:

- The cron period is the resolution of recurring schedules: run it every minute if you have minute-level schedules.
- A tick only enqueues; the tasks run in the queue consumer, under its limits.
- Cron runs can overlap if a tick is slow, and the recurring tick isn't locked, so a schedule could fire twice. Keep scheduled jobs short (enqueue, don't work) and tasks idempotent (`idempotencyKey`).

### Queues limits

Per Cloudflare's [Queues limits](https://developers.cloudflare.com/queues/platform/limits/) (checked December 2026):

- A consumer invocation has a **15 minute wall-clock** limit. CPU time defaults to **30 s** per invocation and can be raised up to 5 minutes with `limits.cpu_ms` in `wrangler.toml`. A batch shares one invocation, so a task's `timeout` × `max_batch_size` should stay well inside it (Covara processes a batch's messages one after another).
- Messages are at most **128 KB**: put large inputs in R2 or D1 and enqueue a reference.
- The task definition's `maxConcurrency` is **not enforced** on Queues. Use `max_concurrency` on the consumer (Cloudflare autoscales up to 250 concurrent invocations when it's unset), or give the task its own queue.
- Timeouts abort `ctx.signal` and retry the message; see [Timeouts on Queues](../platform/tasks.md#timeouts-on-queues). Retry delays are capped at 12 hours.
- Cron Triggers also have a 15 minute wall-clock limit per invocation.

```toml
[limits]
cpu_ms = 300_000

[[queues.consumers]]
queue = "tasks"
max_batch_size = 10
max_concurrency = 5
```

### Task progress for clients

Clients poll for status and progress through the opt-in, caller-authorized [task status route](../platform/tasks.md#polling-task-status-from-a-client) (`mountTaskStatusRoutes`). Server-sent progress from a Durable Object isn't provided.

## Uploads to R2

With the R2 binding, a file resource streams [raw-body uploads](../platform/storage.md#raw-body-upload-streaming) (`POST /api/files` with `X-Filename` and the file as the body) straight into R2: `maxFileSize` is enforced on the stream without buffering it. Multipart form uploads are still buffered, so for large files use the raw body, [resumable uploads](../platform/storage.md#resumable-uploads), or presigned URLs (R2 S3 mode).

## Testing against workerd

Covara's CI runs a smoke test in [Miniflare](https://developers.cloudflare.com/workers/testing/miniflare/) (local workerd, real D1 / R2 / Durable Object / Queues bindings): `pnpm test:workers`. It bundles a small app the way wrangler does (`nodejs_compat`, Node builtins external) and covers resource CRUD on D1, cookie sessions in the DO KV, a streaming R2 upload, a Queues task with status polling, and the `scheduled()` handler. See `tests-workers/` in the repository for a working example to copy.

## Runtime notes

- Covara never reads `process.env` directly (`readEnv`/`isProduction`/`isDebugEnabled`), so it works where `process` doesn't exist.
- [Local filesystem storage](../platform/storage.md) is Node-only; use R2 or S3-compatible storage on Workers.
- The client IP is `CF-Connecting-IP`, which Cloudflare's edge sets; `X-Forwarded-For` is ignored unless `trustProxy` says otherwise (see [Behind a proxy](./node.md#behind-a-proxy-the-client-ip)).

## Related

- [Durable Object KV](./durable-object-kv.md) · [Database matrix](./databases.md) · [Tasks](../platform/tasks.md)
- [Environment variables](./environment-variables.md) · [CLI](../tooling/cli.md)
