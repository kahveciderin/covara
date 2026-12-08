import type { KVAdapter } from "@/kv/types";
import { getLogger } from "@/server/logger";
import { createRecurringManager } from "@/tasks/recurring";
import type { TaskRegistry } from "@/tasks/scheduler";
import type { TaskDefinition } from "@/tasks/types";
import type { CloudflareQueueProducer } from "@/tasks/cloudflare-queues";
import { drainSearchOutbox, type SearchOutboxConfig } from "@/resource/search-outbox";
import { drainBlobDeletions, type BlobDeletionConfig } from "@/storage/cleanup";

// Structural stand-ins for the Workers types, so Covara doesn't depend on
// @cloudflare/workers-types.
export interface ScheduledEventLike {
  cron?: string;
  scheduledTime?: number;
  type?: string;
}

export interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

export interface ScheduledJobContext<Env = unknown> {
  event: ScheduledEventLike;
  // The cron expression that fired (Workers always sets it); "" when the
  // handler is called by hand without one.
  cron: string;
  env: Env;
  ctx: ExecutionContextLike;
  now: number;
}

export type ScheduledJob<Env = unknown> = (context: ScheduledJobContext<Env>) => unknown;

export type RecurringEnqueue = (taskName: string, input: unknown) => Promise<string>;

export type ScheduledRecurringOptions =
  | { kv: KVAdapter; enqueue: RecurringEnqueue }
  | { kv: KVAdapter; producer: CloudflareQueueProducer; registry?: TaskRegistry };

export interface ScheduledHandlerOptions<Env = unknown> {
  // Fire due recurring schedules (createRecurringManager(kv).tick): each due
  // schedule is enqueued, typically onto a Cloudflare Queue whose consumer
  // runs it. This is what makes scheduleRecurring (and the billing reconcile
  // task) work without a poller.
  recurring?: ScheduledRecurringOptions;
  // Drain the search outbox (drainSearchOutbox). Needs the global KV and search.
  searchOutbox?: boolean | (SearchOutboxConfig & { batchSize?: number });
  // Drain pending blob deletions from file resources (drainBlobDeletions).
  blobDeletions?: boolean | BlobDeletionConfig;
  // Your own work, by name. Each job sees the event (check `event.cron` to
  // run only on some triggers).
  jobs?: Record<string, ScheduledJob<Env>>;
  // Called for each job that throws. Default: logs it.
  onError?: (error: unknown, job: string, context: ScheduledJobContext<Env>) => void | Promise<void>;
  // Rethrow after all jobs settle if any failed, so the cron invocation shows
  // as failed in the Cloudflare dashboard. Default false.
  throwOnError?: boolean;
}

export type ScheduledJobOutcome =
  | { job: string; ok: true; result: unknown }
  | { job: string; ok: false; error: unknown };

export type ScheduledHandler<Env = unknown> = (
  event: ScheduledEventLike,
  env: Env,
  ctx: ExecutionContextLike
) => Promise<ScheduledJobOutcome[]>;

const unknownTask = (name: string): TaskDefinition => ({
  name,
  handler: async () => {
    throw new Error(`Unknown task type: ${name}`);
  },
});

const recurringEnqueue = (options: ScheduledRecurringOptions): RecurringEnqueue => {
  if ("enqueue" in options) return options.enqueue;
  const { producer, registry } = options;
  // A schedule whose task isn't registered here is still enqueued; the
  // consumer dead-letters it if it doesn't know it either.
  return (taskName, input) =>
    producer.enqueue((registry?.get(taskName) as TaskDefinition | undefined) ?? unknownTask(taskName), input);
};

const buildJobs = <Env>(options: ScheduledHandlerOptions<Env>): [string, ScheduledJob<Env>][] => {
  const jobs: [string, ScheduledJob<Env>][] = [];
  if (options.recurring) {
    const recurring = options.recurring;
    jobs.push([
      "recurring",
      () => createRecurringManager(recurring.kv).tick(recurringEnqueue(recurring)),
    ]);
  }
  if (options.searchOutbox) {
    const config = options.searchOutbox === true ? {} : options.searchOutbox;
    jobs.push(["searchOutbox", ({ now }) => drainSearchOutbox(config, now)]);
  }
  if (options.blobDeletions) {
    const config = options.blobDeletions === true ? {} : options.blobDeletions;
    jobs.push(["blobDeletions", ({ now }) => drainBlobDeletions(config, now)]);
  }
  for (const [name, job] of Object.entries(options.jobs ?? {})) jobs.push([name, job]);
  return jobs;
};

// Builds a Workers `scheduled` handler: runs the recurring-task tick, the
// search-outbox and blob-deletion drains, and your own jobs concurrently,
// under ctx.waitUntil. A failing job doesn't stop the others.
//
//   export default {
//     fetch: (req, env, ctx) => app.fetch(req, env, ctx),
//     scheduled: createScheduledHandler((env) => ({
//       recurring: { kv: createDurableObjectKV(env.COVARA_KV), producer: createCloudflareQueueProducer(env.TASKS), registry },
//       searchOutbox: true,
//     })),
//   };
//
// Pass a function of `env` when options need bindings; it runs on every event.
export const createScheduledHandler = <Env = unknown>(
  options:
    | ScheduledHandlerOptions<Env>
    | ((env: Env) => ScheduledHandlerOptions<Env> | Promise<ScheduledHandlerOptions<Env>>)
): ScheduledHandler<Env> => {
  return (event, env, ctx) => {
    const run = async (): Promise<ScheduledJobOutcome[]> => {
      const resolved = typeof options === "function" ? await options(env) : options;
      const context: ScheduledJobContext<Env> = {
        event,
        cron: event.cron ?? "",
        env,
        ctx,
        now: event.scheduledTime ?? Date.now(),
      };
      const onError =
        resolved.onError ??
        ((error: unknown, job: string) => {
          getLogger().error("Scheduled job failed", {
            job,
            cron: event.cron,
            error: error instanceof Error ? error.message : String(error),
          });
        });

      const outcomes = await Promise.all(
        buildJobs(resolved).map(async ([job, fn]): Promise<ScheduledJobOutcome> => {
          try {
            return { job, ok: true, result: await fn(context) };
          } catch (error) {
            await Promise.resolve(onError(error, job, context)).catch(() => undefined);
            return { job, ok: false, error };
          }
        })
      );

      const failed = outcomes.filter((o) => !o.ok);
      if (resolved.throwOnError && failed.length > 0) {
        throw new Error(`Scheduled jobs failed: ${failed.map((o) => o.job).join(", ")}`);
      }
      return outcomes;
    };

    const promise = run();
    // Keep the invocation alive until the work settles even if the caller
    // doesn't await the returned promise.
    ctx.waitUntil(promise.catch(() => undefined));
    return promise;
  };
};

// The same handler typed for `ExportedHandler<Env>["scheduled"]`, which must
// return void: assign it directly in `export default { scheduled }`. Use
// createScheduledHandler when you want the per-job outcomes.
export type WorkersScheduledHandler<Env = unknown> = (
  event: ScheduledEventLike,
  env: Env,
  ctx: ExecutionContextLike
) => Promise<void>;

export const createWorkersScheduledHandler = <Env = unknown>(
  options: Parameters<typeof createScheduledHandler<Env>>[0]
): WorkersScheduledHandler<Env> => {
  const handler = createScheduledHandler<Env>(options);
  return async (event, env, ctx) => {
    await handler(event, env, ctx);
  };
};
