import type { Context, MiddlewareHandler } from "hono";
import { getUser } from "./context";
import type { UserContext } from "@/resource/types";
import type { AdminBypassPredicate } from "./admin-bypass";
import { ForbiddenError } from "@/resource/error";
import { logAdminAction } from "@/ui/admin-auth";
import { getClientIP } from "./request";
import { getRequestContext } from "./request-context";

const IMPERSONATE_HEADER = "x-covara-impersonate";

export type ImpersonationUserResolver = (
  userId: string,
  c: Context
) => UserContext | null | Promise<UserContext | null>;

let predicate: AdminBypassPredicate | null = null;
let userResolver: ImpersonationUserResolver | null = null;

export const setImpersonationPredicate = (
  fn: AdminBypassPredicate | null
): void => {
  predicate = fn;
};

export const setImpersonationUserResolver = (
  fn: ImpersonationUserResolver | null
): void => {
  userResolver = fn;
};

export const markImpersonate = (userId: string): Record<string, string> => ({
  [IMPERSONATE_HEADER]: userId,
});

export const getImpersonationTargetId = (c: Context): string | null => {
  const value = c.req.header(IMPERSONATE_HEADER);
  return value != null && value !== "" ? value : null;
};

export const resolveImpersonatedUser = async (
  c: Context,
  overrides: { predicate?: AdminBypassPredicate; resolveUser?: ImpersonationUserResolver } = {}
): Promise<UserContext | null> => {
  const allow = overrides.predicate ?? predicate;
  const resolve = overrides.resolveUser ?? userResolver;
  if (!allow || !resolve) return null;
  const targetId = getImpersonationTargetId(c);
  if (targetId == null) return null;
  try {
    if ((await allow(getUser(c), c)) !== true) return null;
    return await resolve(targetId, c);
  } catch {
    return null;
  }
};

export const isImpersonationRequest = async (c: Context): Promise<boolean> =>
  (await resolveImpersonatedUser(c)) !== null;

declare module "hono" {
  interface ContextVariableMap {
    impersonatorId?: string;
    impersonatedId?: string;
    /** Set with impersonatorId/impersonatedId while a request is impersonated. */
    impersonationMode?: ImpersonationMode;
  }
}

/**
 * `"read-write"` (the default, and the only behaviour before 0.24) runs every
 * request as the target user. `"read-only"` refuses every request that isn't
 * GET, HEAD or OPTIONS with a 403, so resource writes, batch writes, file
 * uploads and RPC calls (all POST/PUT/PATCH/DELETE) can't run as the target.
 */
export type ImpersonationMode = "read-write" | "read-only";

export interface ImpersonationInfo {
  /** The real signed-in user (the admin). */
  impersonator: UserContext | null;
  /** The user being impersonated. */
  target: UserContext;
  c: Context;
}

export interface ImpersonationStartEvent {
  impersonatorId: string | null;
  impersonatorEmail: string | null;
  targetId: string;
  targetEmail: string | null;
  mode: ImpersonationMode;
  /** Epoch ms. */
  at: number;
  method: string;
  path: string;
  app: string | null;
  ip: string;
}

export interface ImpersonationOptions {
  /** Who may impersonate. Defaults to the one set with setImpersonationPredicate (the admin UI's predicate when adminUI is on). */
  predicate?: AdminBypassPredicate;
  /** Loads the target user. Defaults to the one set with setImpersonationUserResolver. */
  resolveUser?: ImpersonationUserResolver;
  /** `"read-write"` (default) or `"read-only"`, or a function choosing per admin/target/request. */
  mode?:
    | ImpersonationMode
    | ((info: ImpersonationInfo) => ImpersonationMode | Promise<ImpersonationMode>);
  /**
   * Lets a non-GET request through under read-only impersonation, e.g. an RPC
   * you know only reads: `(c) => c.req.path.endsWith("/rpc/search")`.
   */
  allowWhileReadOnly?: (c: Context) => boolean;
  /**
   * Record the start of an impersonation. `true` (default) writes an
   * `impersonation.start` entry with logAdminAction (so it lands in the admin
   * audit log and its sink, with or without the admin UI). A function receives
   * the event instead; `false` records nothing.
   */
  audit?: boolean | ((event: ImpersonationStartEvent) => void | Promise<void>);
  /**
   * The header rides on every request, so "start" means the first request for
   * an admin/target/mode within this window, per isolate (default 30 minutes).
   * Call {@link recordImpersonationStart} yourself for an exact record (e.g.
   * when the admin clicks "Impersonate").
   */
  auditIntervalMs?: number;
  /** Paths that are never impersonated. Default: the admin UI's own `/__covara` routes. */
  skip?: (c: Context) => boolean;
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** Builds the start event for the current request. */
const startEvent = (
  c: Context,
  impersonator: UserContext | null,
  target: UserContext,
  mode: ImpersonationMode
): ImpersonationStartEvent => ({
  impersonatorId: impersonator?.id ?? null,
  impersonatorEmail: impersonator?.email ?? null,
  targetId: target.id,
  targetEmail: target.email ?? null,
  mode,
  at: Date.now(),
  method: c.req.method,
  path: c.req.path,
  app: c.get("app") ?? null,
  ip: getClientIP(c),
});

const writeAuditEntry = (event: ImpersonationStartEvent): void => {
  logAdminAction({
    userId: event.impersonatorId ?? "unknown",
    userEmail: event.impersonatorEmail ?? "",
    operation: "impersonation.start",
    resource: "user",
    resourceId: event.targetId,
    details: {
      impersonatorId: event.impersonatorId,
      impersonatedId: event.targetId,
      impersonatedEmail: event.targetEmail,
      mode: event.mode,
      startedAt: new Date(event.at).toISOString(),
      method: event.method,
      path: event.path,
      app: event.app,
      ip: event.ip,
    },
  });
};

/**
 * Writes an `impersonation.start` audit entry now. Use it from your own admin
 * app when an admin starts impersonating, for an exact record independent of
 * the middleware's per-window dedupe.
 */
export const recordImpersonationStart = (
  input: {
    impersonator: UserContext | null;
    target: UserContext;
    mode?: ImpersonationMode;
  },
  c: Context | null = getRequestContext()
): ImpersonationStartEvent => {
  const mode = input.mode ?? "read-write";
  const event: ImpersonationStartEvent = c
    ? startEvent(c, input.impersonator, input.target, mode)
    : {
        impersonatorId: input.impersonator?.id ?? null,
        impersonatorEmail: input.impersonator?.email ?? null,
        targetId: input.target.id,
        targetEmail: input.target.email ?? null,
        mode,
        at: Date.now(),
        method: "",
        path: "",
        app: null,
        ip: "unknown",
      };
  writeAuditEntry(event);
  return event;
};

const MAX_RECENT_STARTS = 1000;

export const createImpersonationMiddleware = (
  options: ImpersonationOptions = {}
): MiddlewareHandler => {
  const interval = options.auditIntervalMs ?? 30 * 60 * 1000;
  const recentStarts = new Map<string, number>();
  const audit = options.audit ?? true;

  const auditStart = (event: ImpersonationStartEvent): void => {
    if (audit === false) return;
    const key = `${event.impersonatorId ?? ""}\u0000${event.targetId}\u0000${event.mode}`;
    const last = recentStarts.get(key);
    if (last !== undefined && event.at - last < interval) return;
    recentStarts.delete(key);
    recentStarts.set(key, event.at);
    if (recentStarts.size > MAX_RECENT_STARTS) {
      const oldest = recentStarts.keys().next().value;
      if (oldest !== undefined) recentStarts.delete(oldest);
    }
    try {
      if (audit === true) {
        writeAuditEntry(event);
      } else {
        const result = audit(event);
        if (result instanceof Promise) result.catch(() => {});
      }
    } catch {
      // Never let auditing break the request.
    }
  };

  return async (c, next) => {
    // Never swap the user on the admin UI's own routes: those rely on the real
    // authenticated user for admin authorization, and the admin UI resolves
    // impersonation explicitly where it needs it (data explorer, previews).
    const skipped = options.skip ? options.skip(c) : c.req.path.startsWith("/__covara");
    if (skipped) {
      await next();
      return;
    }
    const impersonated = await resolveImpersonatedUser(c, {
      predicate: options.predicate,
      resolveUser: options.resolveUser,
    });
    if (impersonated) {
      const real = getUser(c);
      const mode =
        typeof options.mode === "function"
          ? await options.mode({ impersonator: real, target: impersonated, c })
          : (options.mode ?? "read-write");
      auditStart(startEvent(c, real, impersonated, mode));
      if (
        mode === "read-only" &&
        !SAFE_METHODS.has(c.req.method.toUpperCase()) &&
        options.allowWhileReadOnly?.(c) !== true
      ) {
        throw new ForbiddenError("Read-only impersonation: changes aren't allowed while impersonating");
      }
      c.set("impersonatorId", real?.id);
      c.set("impersonatedId", impersonated.id);
      c.set("impersonationMode", mode);
      c.set("user", impersonated);
    }
    await next();
  };
};

/** Whether this request runs as an impersonated user, and in which mode. */
export const getImpersonation = (
  c: Context
): { impersonatorId: string | null; impersonatedId: string; mode: ImpersonationMode } | null => {
  const impersonatedId = c.get("impersonatedId");
  if (impersonatedId === undefined) return null;
  return {
    impersonatorId: c.get("impersonatorId") ?? null,
    impersonatedId,
    mode: c.get("impersonationMode") ?? "read-write",
  };
};
