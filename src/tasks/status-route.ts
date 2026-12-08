import type { Context } from "hono";
import { KVAdapter, getGlobalKV } from "@/kv/types";
import { createTaskStorage } from "./storage";
import type { Task, TaskProgress, TaskStatus } from "./types";

// What a client polling a task sees. The task's input is never included by
// default (it often holds data the caller shouldn't echo back); pass
// `serialize` to shape the response yourself.
export interface TaskStatusView {
  id: string;
  name: string;
  status: TaskStatus;
  attempt: number;
  maxAttempts: number;
  progress: TaskProgress | null;
  result?: unknown;
  error?: string;
  createdAt: number;
  startedAt?: number;
  completedAt?: number;
  done: boolean;
}

// Decide whether the current request may read this task. Return false to
// answer 404 (an unauthorized task is indistinguishable from a missing one).
// The task carries its input, so an owner id stored there can be checked:
//   authorize: (c, task) => (task.input as { userId?: string }).userId === getUser(c)?.id
export type TaskStatusAuthorize = (c: Context, task: Task) => boolean | Promise<boolean>;

export interface TaskStatusRouteOptions {
  // Required: there is no default policy, tasks are never readable unless you
  // say which ones a request may see.
  authorize: TaskStatusAuthorize;
  // KV the tasks live in. Defaults to the global KV at request time.
  kv?: KVAdapter | (() => KVAdapter);
  // Only expose tasks with these names (checked before `authorize`).
  taskNames?: string[];
  // Include `result` for completed tasks (default true).
  includeResult?: boolean;
  serialize?: (task: Task, progress: TaskProgress | null) => unknown;
}

const isDone = (status: TaskStatus): boolean =>
  status === "completed" || status === "failed" || status === "dead";

export const toTaskStatusView = (
  task: Task,
  progress: TaskProgress | null,
  options: { includeResult?: boolean } = {}
): TaskStatusView => ({
  id: task.id,
  name: task.name,
  status: task.status,
  attempt: task.attempt,
  maxAttempts: task.maxAttempts,
  progress: progress ?? task.progress ?? null,
  ...(options.includeResult !== false &&
    task.status === "completed" &&
    task.result !== undefined && { result: task.result }),
  ...(task.lastError !== undefined && { error: task.lastError }),
  createdAt: task.createdAt,
  ...(task.startedAt !== undefined && { startedAt: task.startedAt }),
  ...(task.completedAt !== undefined && { completedAt: task.completedAt }),
  done: isDone(task.status),
});

const NOT_FOUND = { error: "Task not found", code: "NOT_FOUND" };

// A Hono handler for `GET .../:id` that returns a task's status and progress
// for client polling. Mount it yourself, or use mountTaskStatusRoutes.
export const createTaskStatusHandler = (options: TaskStatusRouteOptions) => {
  if (typeof options.authorize !== "function") {
    throw new Error("createTaskStatusHandler: `authorize` is required");
  }
  const resolveKv = (): KVAdapter =>
    typeof options.kv === "function" ? options.kv() : options.kv ?? getGlobalKV();
  const allowed = options.taskNames ? new Set(options.taskNames) : null;

  return async (c: Context): Promise<Response> => {
    c.header("Cache-Control", "no-store");
    const id = c.req.param("id");
    if (!id) return c.json(NOT_FOUND, 404);

    const storage = createTaskStorage(resolveKv());
    const task = await storage.get(id);
    if (!task) return c.json(NOT_FOUND, 404);
    if (allowed && !allowed.has(task.name)) return c.json(NOT_FOUND, 404);
    if (!(await options.authorize(c, task))) return c.json(NOT_FOUND, 404);

    const progress = await storage.getProgress(id);
    const body = options.serialize
      ? options.serialize(task, progress)
      : toTaskStatusView(task, progress, { includeResult: options.includeResult });
    return c.json(body as Record<string, unknown>, 200);
  };
};

interface RouteTarget {
  get(path: string, handler: (c: Context) => Promise<Response>): unknown;
}

// Opt-in: mounts `GET {path}/:id` (default `/tasks/:id`) on a Hono / CovaraApp.
export const mountTaskStatusRoutes = (
  app: RouteTarget,
  options: TaskStatusRouteOptions & { path?: string }
): void => {
  const base = (options.path ?? "/tasks").replace(/\/$/, "");
  app.get(`${base}/:id`, createTaskStatusHandler(options));
};
