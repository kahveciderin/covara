---
id: tasks
title: Background tasks
sidebar_label: Background tasks
description: A distributed job queue — task definitions with Zod validation, retry strategies, scheduling and cron recurrence with catchup, idempotency, concurrency caps, a dead-letter queue with replay lineage, Cloudflare Queues, and resource-trigger hooks.
---

# Background tasks

Covara ships a distributed task queue backed by the [KV store](./kv.md): Zod-validated task definitions, retry strategies, delayed/cron scheduling, idempotency, concurrency caps, a dead-letter queue, and a Cloudflare Queues adapter for the edge.

## Quick start

```typescript
import {
  defineTask, initializeTasks, getTaskScheduler, getTaskRegistry, startTaskWorkers,
} from "covara/tasks";
import { createKV } from "covara/kv";
import { z } from "zod";

const kv = await createKV({ type: "redis", redis: { url: "redis://localhost" } });
initializeTasks(kv);

const sendEmailTask = defineTask({
  name: "send-email",
  input: z.object({ to: z.string().email(), subject: z.string(), body: z.string() }),
  handler: async (ctx, input) => {
    await sendEmail(input.to, input.subject, input.body);
    return { sent: true };
  },
});

getTaskRegistry().register(sendEmailTask);
await startTaskWorkers(kv, getTaskRegistry(), 3);

const taskId = await getTaskScheduler().enqueue(sendEmailTask, {
  to: "user@example.com", subject: "Welcome!", body: "Thanks for signing up.",
});
```

```mermaid
flowchart LR
  Enqueue[enqueue / schedule] --> Queue[(KV priority queue)]
  Queue --> Worker[worker pool]
  Worker -->|success| Result[result + TTL]
  Worker -->|retry| Queue
  Worker -->|exhausted| DLQ[dead letter queue]
  DLQ -->|dlq.retry| Queue
```

## Defining tasks

```typescript
const myTask = defineTask({
  name: "my-task",
  input: z.object({ data: z.string() }),
  output: z.object({ result: z.number() }),
  handler: async (ctx, input) => { /* ... */ },

  retry: {
    maxAttempts: 5,
    backoff: "exponential",   // "exponential" | "linear" | "fixed"
    initialDelayMs: 1000,
    maxDelayMs: 60000,
    retryOn: (error) => error.name !== "ValidationError",
  },

  timeout: 30000,
  maxConcurrency: 10,          // enforced fleet-wide cap
  priority: 75,                // higher = sooner (0-100)
  debounce: { windowMs: 5000, key: (input) => input.userId },
  idempotencyKey: (input) => `order-${input.orderId}`,
  idempotencyRetentionMs: 24 * 60 * 60 * 1000,
  resultTtlMs: 60 * 60 * 1000,
});
```

### Task context

| Property | Description |
|----------|-------------|
| `taskId` | Unique id |
| `attempt` | Current attempt (1-based) |
| `scheduledAt` / `startedAt` | Timestamps |
| `workerId` | Processing worker |
| `signal` | `AbortSignal` for cancellation |
| `reportProgress(percent, message?)` | Persist progress (0–100, clamped) |

```typescript
handler: async (ctx, input) => {
  for (let i = 0; i < input.rows.length; i++) {
    await importRow(input.rows[i]);
    await ctx.reportProgress((i / input.rows.length) * 100, `row ${i}`);
  }
}
// elsewhere: (await scheduler.getTask(id))?.progress → { percent, message?, updatedAt }
```

While running, the worker writes a heartbeat (`lastHeartbeatAt`, default every 10s) and extends its distributed lock; if the lock can't be extended, the task is aborted via `ctx.signal` and rescheduled.

### Idempotency & concurrency (enforced)

- **Idempotency:** when `idempotencyKey` is set, the first successful completion is recorded in KV. A second execution with the same key within `idempotencyRetentionMs` (default 24h) short-circuits and returns the stored result. Use a distributed KV so this holds across workers.
- **Concurrency:** `maxConcurrency` is enforced via leased slots — workers reserve a slot before running, renew it while they work, and release it on completion or `stop()`; over-cap tasks wait for free capacity.

### Crashes and restarts

If a worker is killed mid-task, its lock and slot expire within `lockTtlMs` (default 30s). Any worker then requeues the task with one attempt spent, or sends it to the DLQ if none are left. A task with `maxAttempts: 1` is therefore not rerun after a crash.

Covara installs no signal handlers for workers. To hand tasks back immediately on deploy, stop them yourself; `stop()` requeues without spending an attempt:

```typescript
process.on("SIGTERM", async () => {
  await Promise.all(workers.map((w) => w.stop({ drain: true, timeoutMs: 8000 })));
  process.exit(0);
});
```

### Result TTL

A completed/failed task carries `resultExpiresAt = completedAt + resultTtlMs` (default 24h) and expires from the KV at that time, read or not. Dead tasks live in the DLQ until purged.

## Scheduling

```typescript
const scheduler = getTaskScheduler();

await scheduler.enqueue(myTask, { data: "hello" });                       // ASAP
await scheduler.schedule(myTask, { data: "hello" }, { delay: 5 * 60_000 }); // delayed
await scheduler.schedule(myTask, { data: "hello" }, { at: new Date("2024-12-25T00:00:00Z") });
await scheduler.schedule(myTask, { data: "urgent" }, { delay: 1000, priority: 100 });
```

### Recurring tasks

```typescript
await scheduler.scheduleRecurring(dailyReportTask, {}, { interval: 60 * 60 * 1000 });
await scheduler.scheduleRecurring(dailyReportTask, {}, { cron: "0 0 * * *", timezone: "UTC" });
await scheduler.scheduleRecurring(weeklyDigestTask, {}, { cron: "0 9 * * 1", timezone: "America/New_York" });
```

**Missed-occurrence catchup** decides what happens when the scheduler comes back after downtime:

| `catchup` | Behavior |
|-----------|----------|
| `"skip"` (default) | Fire once for the current occurrence; drop missed ones |
| `"last"` | Run only the latest missed occurrence |
| `"all"` | One task per missed occurrence, capped at 1000 |

### Managing tasks

```typescript
const task = await scheduler.getTask(taskId);   // status: pending|scheduled|running|completed|failed|dead
await scheduler.cancel(taskId);
await scheduler.getTasks({ status: ["pending", "scheduled"], name: "send-email", limit: 100 });
await scheduler.getQueueDepth();
```

## Workers

```typescript
import { startTaskWorkers, createTaskWorker } from "covara/tasks";

const workers = await startTaskWorkers(kv, registry, 3, {
  concurrency: 5, pollIntervalMs: 1000, lockTtlMs: 30000, heartbeatMs: 10000,
});

const worker = createTaskWorker(kv, registry, { id: "worker-main", concurrency: 10, taskTypes: ["send-email"] });
await worker.start();

worker.pause(); worker.resume();
await worker.drain(30000);                       // stop claiming, wait for in-flight
await worker.stop({ drain: true, timeoutMs: 30000 });
worker.getStats();                               // { activeTasks, processedCount, failedCount, uptime, ... }
```

## Retry strategies

```typescript
retry: { backoff: "exponential", initialDelayMs: 1000, maxDelayMs: 60000 } // 1,2,4,8,16s (cap 60), +10-20% jitter
retry: { backoff: "linear", initialDelayMs: 2000, maxDelayMs: 30000 }      // 2,4,6,8s (cap 30)
retry: { backoff: "fixed", initialDelayMs: 5000 }                          // 5,5,5s
retry: { maxAttempts: 3, retryOn: (e) => e.name !== "ValidationError" }     // conditional
retry: { retryDelayMs: (e) => (e as { retryAfterMs?: number }).retryAfterMs } // per-error delay
```

`retryOn` returning `false` sends the task straight to the DLQ. `retryDelayMs(error, attempt)` overrides the backoff for one retry when it returns a non-negative number (e.g. a provider's `Retry-After`); `undefined` falls back to the configured backoff. Both apply to the KV worker and the Cloudflare Queues consumer. [Durable email](./email.md#durable-delivery) is built on these.

## Dead letter queue

Tasks exceeding `maxAttempts` go to the DLQ.

```typescript
import { createDeadLetterQueue } from "covara/tasks";
const dlq = createDeadLetterQueue(kv, requeue);

await dlq.list(100, 0);
await dlq.get(taskId);
const newId = await dlq.retry(taskId, "ops@example.com"); // fresh task, preserves lineage
await dlq.retryAll({ limit: 100, replayedBy: "ops@example.com" });
await dlq.purge(7 * 24 * 60 * 60 * 1000);
await dlq.count();
await dlq.audit(100); // [{ originalTaskId, newTaskId, replayedAt, replayedBy?, replayCount }]
```

**Replay lineage:** a replay creates a fresh task (new id, reset attempts) while preserving `originalTaskId` (always the first task), `replayCount`, `replayedFromDlqAt`, and `replayedBy`, and appends a durable audit entry.

**Alerting:** provide `onDlqEnqueue` (on the worker config or the DLQ) to be paged when a task is parked. Callback failures never affect persistence.

```typescript
await startTaskWorkers(kv, registry, 3, {
  onDlqEnqueue: async (entry) => alert(`Task ${entry.taskId} dead: ${entry.reason}`),
});
```

## Cloudflare Queues

On Workers there is no long-lived poller — use the Queues adapter. Retries are delegated to Cloudflare (`message.retry()`); idempotency, DLQ, and result storage still use your [KV](./kv.md).

```typescript
import { createCloudflareQueueProducer, createQueueConsumer, getTaskRegistry } from "covara/tasks";
import { createDurableObjectKV } from "covara/kv";

export default {
  async fetch(req, env) {
    const producer = createCloudflareQueueProducer(env.TASK_QUEUE);
    return new Response(await producer.enqueue(sendEmailTask, { to: "a@b.com", subject: "Hi", body: "..." }));
  },
  async queue(batch, env) {
    const consumer = createQueueConsumer({
      kv: createDurableObjectKV(env.KV_DO),
      registry: getTaskRegistry(),
      onDlqEnqueue: async (entry) => { /* alert */ },
    });
    await consumer.process(batch);
  },
};
```

```toml
[[queues.producers]]
queue = "tasks"
binding = "TASK_QUEUE"

[[queues.consumers]]
queue = "tasks"
max_batch_size = 10
max_retries = 3
dead_letter_queue = "tasks-dlq"
```

The producer maps `delay`/`at` to the queue's `delaySeconds`. DLQ entries produced by the consumer are **not** auto-requeued — replay with `dlq.retry(...)` or use a Cloudflare dead-letter queue binding. See [Workers deployment](../deployment/workers.md).

### Timeouts on Queues

Each task runs under its `timeout` (default 30 s). When it expires the consumer **aborts `ctx.signal`** (the reason is a `TaskTimeoutError`) and fails the attempt, which goes through the normal retry path: `message.retry({ delaySeconds })` while attempts remain, the DLQ after the last one. A `retryOn` you wrote against the old error still matches — the message is still `"Task timeout"`. Pass the signal on so the work actually stops:

```typescript
handler: async (ctx, input) => {
  const res = await fetch(input.url, { signal: ctx.signal });
  for (const row of await res.json()) {
    if (ctx.signal.aborted) throw ctx.signal.reason;
    await importRow(row);
  }
}
```

Keep `timeout` well under the platform's limits — see [Queues limits](../deployment/workers.md#queues-limits). `maxConcurrency` on a task definition is **not enforced** by the Queues consumer (it's a KV-worker feature); cap consumer concurrency with `max_concurrency` in `wrangler.toml`, or route the task to its own queue.

### Polling task status from a client

There's no long-lived process on Workers to push progress, so clients poll. Give the producer your KV so a task is visible as `pending` right after enqueue, then mount the opt-in status route:

```typescript
import { createCloudflareQueueProducer, mountTaskStatusRoutes } from "covara/tasks";
import { getUser } from "covara";

const producer = createCloudflareQueueProducer(env.TASK_QUEUE, { kv });
const id = await producer.enqueue(exportTask, { userId: user.id, range });

// GET /api/tasks/:id → { id, name, status, attempt, maxAttempts, progress, result?, error?, done, ... }
mountTaskStatusRoutes(app, {
  path: "/api/tasks",
  kv,
  taskNames: ["export"],                       // optional allow-list
  authorize: (c, task) => (task.input as { userId: string }).userId === getUser(c)?.id,
});
```

Nothing is exposed by default: `authorize` is required, and a task the request may not read answers `404`, the same as a missing one. The task's input is never echoed back (pass `serialize` to shape the body yourself); `result` is included once the task completed (`includeResult: false` to drop it). Responses are `Cache-Control: no-store`. `createTaskStatusHandler(options)` gives you the bare Hono handler to mount on your own route.

Poll with backoff until `done` is true:

```typescript
const waitForTask = async (id: string) => {
  for (let delay = 500; ; delay = Math.min(delay * 1.5, 5000)) {
    const task = await (await fetch(`/api/tasks/${id}`)).json();
    if (task.done) return task;
    await new Promise((r) => setTimeout(r, delay));
  }
};
```

Progress comes from `ctx.reportProgress(percent, message)`. Server-sent progress from a Durable Object is **not** provided; polling is the supported pattern on Workers (on Node you can also read `scheduler.getTask(id)`).

### Recurring tasks on Workers

`scheduleRecurring` / `createRecurringManager(kv).create(...)` store schedules in KV; on Node a poller fires them. On Workers, run the tick from a Cron Trigger with [`createScheduledHandler`](../deployment/workers.md#cron-the-scheduled-handler) — due schedules are enqueued onto your queue and the consumer runs them. The cron's granularity (one minute at best) is the schedule's resolution: an `interval` shorter than the cron period fires once per cron run (`catchup: "all"` enqueues every missed occurrence instead).

## Resource-trigger hooks

Fire tasks automatically when resources change:

```typescript
import { createTaskTriggerHooks, composeHooks } from "covara/tasks";

const taskHooks = createTaskTriggerHooks({
  onCreate: [
    { task: sendWelcomeEmailTask, when: (data) => data.role === "user" },
    { task: auditLogTask, delay: 1000 },
  ],
  onUpdate: [{ task: auditLogTask, transform: (data) => ({ changes: data }) }],
  onDelete: [{ task: auditLogTask }],
});

useResource(usersTable, { id: usersTable.id, db, hooks: composeHooks(taskHooks, { /* ... */ }) });
```

`ResourceTaskTrigger`: `{ task, when?(data), transform?(data), delay? }`.

## Recurring scheduler management

```typescript
import { createRecurringManager, startRecurringScheduler } from "covara/tasks";

const recurring = createRecurringManager(kv);
const scheduleId = await recurring.create(dailyReportTask, {}, { cron: "0 0 * * *", timezone: "America/New_York" });
await recurring.pause(scheduleId); await recurring.resume(scheduleId); await recurring.delete(scheduleId);

const stop = startRecurringScheduler(kv, async (name, input) => {
  const task = registry.get(name);
  return task ? scheduler.enqueue(task, input) : "";
}, 1000);
```

A tick that fails (the KV is unreachable, `enqueue` throws) is logged and retried on the next interval; it never surfaces as an unhandled rejection. Ticks don't overlap: while one is still waiting on a slow KV, later intervals are skipped.

## Best practices

1. Always set `timeout`. 2. Use `idempotencyKey` for payments/critical ops. 3. Don't retry non-transient errors (`retryOn`). 4. Alert on the DLQ. 5. Reserve high priority for time-sensitive work. 6. Scale workers horizontally. 7. Use a distributed KV (Redis / Durable Object) in production.

## Related

- [KV store](./kv.md) · [Email](./email.md) · [Procedures & hooks](../core/procedures.md)
- [Workers deployment](../deployment/workers.md) · [Tasks contract](../contracts/tasks.md)
