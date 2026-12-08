import { describe, it, expect, beforeEach, vi } from "vitest";
import { Hono } from "hono";
import { createMemoryKV, type KVAdapter } from "@/kv";
import { defineTask } from "@/tasks/define";
import { createTaskRegistry, type TaskRegistry } from "@/tasks/scheduler";
import { createTaskStorage } from "@/tasks/storage";
import { createRecurringManager } from "@/tasks/recurring";
import {
  createQueueConsumer,
  createCloudflareQueueProducer,
  TaskTimeoutError,
  type QueueTaskMessage,
  type QueueMessageLike,
} from "@/tasks/cloudflare-queues";
import { mountTaskStatusRoutes, createTaskStatusHandler } from "@/tasks/status-route";
import { createScheduledHandler, createWorkersScheduledHandler } from "@/server/scheduled";

const fakeMessage = (body: QueueTaskMessage, attempts = 1) => ({
  id: crypto.randomUUID(),
  timestamp: new Date(),
  body,
  attempts,
  acked: false,
  retried: false,
  retryDelay: undefined as number | undefined,
  ack() {
    this.acked = true;
  },
  retry(options?: { delaySeconds?: number }) {
    this.retried = true;
    this.retryDelay = options?.delaySeconds;
  },
});

const messageFor = (name: string, overrides: Partial<QueueTaskMessage> = {}): QueueTaskMessage => ({
  taskId: crypto.randomUUID(),
  name,
  input: {},
  attempt: 0,
  maxAttempts: 3,
  priority: 50,
  scheduledFor: Date.now(),
  createdAt: Date.now(),
  ...overrides,
});

const batch = (messages: QueueMessageLike<QueueTaskMessage>[]) => ({ queue: "q", messages });

const fakeCtx = () => {
  const pending: Promise<unknown>[] = [];
  return { pending, waitUntil: (p: Promise<unknown>) => void pending.push(p) };
};

let kv: KVAdapter;
let registry: TaskRegistry;

beforeEach(async () => {
  kv = createMemoryKV(`workers-runtime-${crypto.randomUUID()}`);
  await kv.connect();
  registry = createTaskRegistry();
});

describe("Queues consumer timeout", () => {
  it("aborts the task signal on timeout and retries the message", async () => {
    let seenSignal: AbortSignal | undefined;
    registry.register(
      defineTask({
        name: "slow",
        timeout: 20,
        retry: { maxAttempts: 3, backoff: "fixed", initialDelayMs: 1000 },
        handler: async (ctx) => {
          seenSignal = ctx.signal;
          await new Promise((resolve) => setTimeout(resolve, 200));
          return "late";
        },
      })
    );
    const consumer = createQueueConsumer({ kv, registry });
    const body = messageFor("slow");
    const message = fakeMessage(body);
    await consumer.process(batch([message]));

    expect(seenSignal?.aborted).toBe(true);
    expect(seenSignal?.reason).toBeInstanceOf(TaskTimeoutError);
    expect(message.retried).toBe(true);
    expect(message.acked).toBe(false);
    const stored = await createTaskStorage(kv).get(body.taskId);
    expect(stored?.status).toBe("scheduled");
    expect(stored?.lastError).toBe("Task timeout");
  });

  it("dead-letters a timed-out task on its last attempt", async () => {
    registry.register(
      defineTask({
        name: "slow-last",
        timeout: 10,
        handler: (ctx) =>
          new Promise((_, reject) => ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason))),
      })
    );
    const consumer = createQueueConsumer({ kv, registry });
    const body = messageFor("slow-last", { maxAttempts: 1 });
    const message = fakeMessage(body, 1);
    await consumer.process(batch([message]));
    expect(message.acked).toBe(true);
    expect((await createTaskStorage(kv).get(body.taskId))?.status).toBe("dead");
  });
});

describe("producer status records + status route", () => {
  const sent: unknown[] = [];
  const binding = { send: async (m: unknown) => void sent.push(m) };

  it("records enqueued tasks as pending when given kv, then running→completed through the consumer", async () => {
    const task = defineTask({
      name: "report",
      handler: async (ctx, input: { userId: string }) => {
        await ctx.reportProgress(50, "halfway");
        return { ok: input.userId };
      },
    });
    registry.register(task);
    const producer = createCloudflareQueueProducer(binding, { kv });
    const id = await producer.enqueue(task, { userId: "u1" });

    const app = new Hono();
    mountTaskStatusRoutes(app, {
      kv,
      authorize: (c, t) => (t.input as { userId: string }).userId === c.req.header("x-user"),
    });

    const pending = await app.request(`/tasks/${id}`, { headers: { "x-user": "u1" } });
    expect(pending.status).toBe(200);
    expect(pending.headers.get("cache-control")).toBe("no-store");
    expect(await pending.json()).toMatchObject({ id, status: "pending", done: false, progress: null });

    const consumer = createQueueConsumer({ kv, registry });
    await consumer.process(batch([fakeMessage(sent[sent.length - 1] as QueueTaskMessage)]));

    const done = await app.request(`/tasks/${id}`, { headers: { "x-user": "u1" } });
    const view = await done.json();
    expect(view).toMatchObject({ status: "completed", done: true, result: { ok: "u1" } });
    expect(view.progress).toMatchObject({ percent: 50, message: "halfway" });
    expect(view.input).toBeUndefined();

    // pending index no longer lists it
    const pendingTasks = await createTaskStorage(kv).query({ status: "pending" });
    expect(pendingTasks.map((t) => t.id)).not.toContain(id);
  });

  it("answers 404 for unauthorized, unknown, and filtered-out tasks", async () => {
    const task = defineTask({ name: "secret", handler: async () => 1 });
    const other = defineTask({ name: "other", handler: async () => 1 });
    const producer = createCloudflareQueueProducer(binding, { kv });
    const id = await producer.enqueue(task, { userId: "u1" });
    const otherId = await producer.enqueue(other, { userId: "u1" });

    const app = new Hono();
    app.get(
      "/status/:id",
      createTaskStatusHandler({
        kv: () => kv,
        taskNames: ["secret"],
        authorize: (c, t) => (t.input as { userId: string }).userId === c.req.header("x-user"),
      })
    );
    expect((await app.request(`/status/${id}`, { headers: { "x-user": "u2" } })).status).toBe(404);
    expect((await app.request(`/status/nope`, { headers: { "x-user": "u1" } })).status).toBe(404);
    expect((await app.request(`/status/${otherId}`, { headers: { "x-user": "u1" } })).status).toBe(404);
    expect((await app.request(`/status/${id}`, { headers: { "x-user": "u1" } })).status).toBe(200);
  });

  it("requires authorize", () => {
    expect(() => createTaskStatusHandler({} as never)).toThrow(/authorize/);
  });
});

describe("createScheduledHandler", () => {
  it("ticks recurring schedules onto the queue producer under waitUntil", async () => {
    const task = defineTask({ name: "nightly", handler: async () => 1 });
    registry.register(task);
    const manager = createRecurringManager(kv);
    const scheduleId = await manager.create(task, { n: 1 }, { interval: 1 });
    await new Promise((resolve) => setTimeout(resolve, 5));

    const sent: QueueTaskMessage[] = [];
    const producer = createCloudflareQueueProducer({ send: async (m) => void sent.push(m) });
    const scheduled = createScheduledHandler({ recurring: { kv, producer, registry } });
    const ctx = fakeCtx();
    const outcomes = await scheduled({ cron: "* * * * *", scheduledTime: Date.now() }, {}, ctx);

    expect(ctx.pending).toHaveLength(1);
    expect(outcomes).toEqual([{ job: "recurring", ok: true, result: undefined }]);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ name: "nightly", input: { n: 1 } });
    expect((await manager.get(scheduleId))?.lastRunAt).toBeDefined();
  });

  it("runs custom jobs with env, isolates failures, and reports them", async () => {
    const onError = vi.fn();
    const seen: unknown[] = [];
    const scheduled = createScheduledHandler<{ NAME: string }>((env) => ({
      jobs: {
        good: ({ env: e, event }) => void seen.push([e.NAME, event.cron]),
        bad: () => {
          throw new Error("boom");
        },
      },
      onError,
    }));
    const outcomes = await scheduled({ cron: "0 * * * *" }, { NAME: "x" }, fakeCtx());
    expect(seen).toEqual([["x", "0 * * * *"]]);
    expect(outcomes.map((o) => [o.job, o.ok])).toEqual([
      ["good", true],
      ["bad", false],
    ]);
    expect(onError).toHaveBeenCalledWith(expect.any(Error), "bad", expect.anything());
  });

  it("throwOnError rejects after all jobs settle", async () => {
    let ran = false;
    const scheduled = createScheduledHandler({
      throwOnError: true,
      onError: () => undefined,
      jobs: {
        bad: async () => {
          throw new Error("x");
        },
        slow: async () => {
          await new Promise((r) => setTimeout(r, 5));
          ran = true;
        },
      },
    });
    await expect(scheduled({}, {}, fakeCtx())).rejects.toThrow(/bad/);
    expect(ran).toBe(true);
  });

  it("enqueues unknown recurring task names so the consumer can dead-letter them", async () => {
    const manager = createRecurringManager(kv);
    await manager.create(defineTask({ name: "gone", handler: async () => 1 }), {}, { interval: 1 });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const sent: QueueTaskMessage[] = [];
    const producer = createCloudflareQueueProducer({ send: async (m) => void sent.push(m) });
    await createScheduledHandler({ recurring: { kv, producer } })({}, {}, fakeCtx());
    expect(sent.map((m) => m.name)).toEqual(["gone"]);
  });
});

describe("createWorkersScheduledHandler", () => {
  it("is assignable to a Workers ExportedHandler['scheduled'] and passes cron to jobs", async () => {
    // Shapes of @cloudflare/workers-types' ScheduledController / ExecutionContext.
    interface ScheduledController { readonly scheduledTime: number; readonly cron: string; noRetry(): void }
    interface ExecutionContext { waitUntil(promise: Promise<unknown>): void; passThroughOnException(): void }
    type ExportedScheduled<Env> = (controller: ScheduledController, env: Env, ctx: ExecutionContext) => void | Promise<void>;

    const seen: string[] = [];
    const scheduled: ExportedScheduled<{ A: string }> = createWorkersScheduledHandler<{ A: string }>({
      jobs: { mine: ({ cron }) => void seen.push(cron) },
    });
    const ctx: ExecutionContext = { waitUntil: () => undefined, passThroughOnException: () => undefined };
    const result = await scheduled({ cron: "*/5 * * * *", scheduledTime: Date.now(), noRetry: () => undefined }, { A: "x" }, ctx);
    expect(result).toBeUndefined();
    expect(seen).toEqual(["*/5 * * * *"]);
  });
});
