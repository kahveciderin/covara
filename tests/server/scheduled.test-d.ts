import { expectTypeOf, test } from "vitest";
import { createScheduledHandler, createWorkersScheduledHandler } from "@/server/scheduled";

// Shapes of @cloudflare/workers-types' ScheduledController / ExecutionContext.
interface ScheduledController {
  readonly scheduledTime: number;
  readonly cron: string;
  noRetry(): void;
}
interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}
type ExportedScheduled<Env> = (controller: ScheduledController, env: Env, ctx: ExecutionContext) => void | Promise<void>;

test("createWorkersScheduledHandler fits ExportedHandler['scheduled']", () => {
  const scheduled = createWorkersScheduledHandler<{ A: string }>({ jobs: { a: ({ cron }) => cron.length } });
  expectTypeOf(scheduled).toMatchTypeOf<ExportedScheduled<{ A: string }>>();
});

test("job context cron is a string", () => {
  createScheduledHandler({
    jobs: {
      a: (ctx) => {
        expectTypeOf(ctx.cron).toEqualTypeOf<string>();
      },
    },
  });
});

test("createScheduledHandler keeps returning outcomes", () => {
  const handler = createScheduledHandler({});
  expectTypeOf(handler).not.toMatchTypeOf<ExportedScheduled<unknown>>();
});
