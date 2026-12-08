import type { Context, MiddlewareHandler } from "hono";
import { deleteCookie } from "hono/cookie";
import {
  AuthAdapter,
  AuthMiddlewareOptions,
} from "./types";
import { UnauthorizedError, ForbiddenError } from "@/resource/error";
import { UserContext } from "@/resource/types";
import { getClientIP } from "@/server/request";

export const createAuthMiddleware = (
  adapter: AuthAdapter,
  options: AuthMiddlewareOptions = {}
): MiddlewareHandler => {
  return async (c, next) => {
    if (options.skipPaths) {
      for (const path of options.skipPaths) {
        if (c.req.path.startsWith(path)) {
          return next();
        }
      }
    }

    const extractor = options.extractCredentials ?? adapter.extractCredentials.bind(adapter);
    const credentials = extractor(c);

    if (!credentials) {
      return next();
    }

    const result = await adapter.validateCredentials(credentials);

    if (!result.success) {
      throw new UnauthorizedError(
        result.error ?? options.unauthorizedMessage ?? "Invalid credentials"
      );
    }

    c.set("user", result.user);

    if (credentials.type === "session" && credentials.sessionId) {
      c.set("session", (await adapter.getSession(credentials.sessionId)) ?? undefined);
    } else if (credentials.type === "bearer" && credentials.token) {
      c.set("session", (await adapter.getSession(credentials.token)) ?? undefined);
    }

    return next();
  };
};

export const requireAuth = (
  options: { message?: string } = {}
): MiddlewareHandler => {
  return async (c, next) => {
    if (!c.get("user")) {
      throw new UnauthorizedError(options.message ?? "Authentication required");
    }
    return next();
  };
};

export const optionalAuth = (): MiddlewareHandler => {
  return async (_c, next) => next();
};

export const requirePermission = (permission: string): MiddlewareHandler => {
  return async (c, next) => {
    const user = c.get("user");
    if (!user) {
      throw new UnauthorizedError("Authentication required");
    }

    const permissions = user.metadata?.permissions;
    if (!Array.isArray(permissions) || !permissions.includes(permission)) {
      throw new UnauthorizedError(`Permission '${permission}' required`);
    }

    return next();
  };
};

/**
 * Every role a user has, from `user.roles` (array or string),
 * `user.metadata.roles` (array or string) and `user.metadata.role` (string or
 * array), de-duplicated.
 */
export const getUserRoles = (user: UserContext | null | undefined): string[] => {
  if (!user) return [];
  const roles = new Set<string>();
  const add = (value: unknown): void => {
    if (typeof value === "string") {
      if (value !== "") roles.add(value);
    } else if (Array.isArray(value)) {
      for (const v of value) if (typeof v === "string" && v !== "") roles.add(v);
    }
  };
  add((user as UserContext & { roles?: unknown }).roles);
  add(user.metadata?.roles);
  add(user.metadata?.role);
  return [...roles];
};

/** Whether the user has at least one of `roles` (see {@link getUserRoles}). */
export const hasAnyRole = (
  user: UserContext | null | undefined,
  roles: readonly string[]
): boolean => {
  const own = getUserRoles(user);
  return roles.some((role) => own.includes(role));
};

/**
 * Lets the request through when the user has at least one of `roles`, read
 * from `user.metadata.role`, `user.metadata.roles` and `user.roles`.
 * Signed out → 401; signed in without the role → 403.
 *
 * Differs from {@link requireRole}, which only reads the single string
 * `user.metadata.role` and answers 401 in both cases; that one is unchanged
 * for compatibility.
 */
export const requireAnyRole = (...roles: string[]): MiddlewareHandler => {
  if (roles.length === 0) {
    throw new Error("requireAnyRole: name at least one role");
  }
  return async (c, next) => {
    const user = c.get("user");
    if (!user) {
      throw new UnauthorizedError("Authentication required");
    }
    if (!hasAnyRole(user, roles)) {
      throw new ForbiddenError(`One of roles [${roles.join(", ")}] required`);
    }
    return next();
  };
};

/**
 * Only reads the single string `user.metadata.role`, and answers 401 even for
 * a signed-in user without the role. Prefer {@link requireAnyRole} (403, role
 * arrays) in new code.
 */
export const requireRole = (...roles: string[]): MiddlewareHandler => {
  return async (c, next) => {
    const user = c.get("user");
    if (!user) {
      throw new UnauthorizedError("Authentication required");
    }

    const userRole = user.metadata?.role;
    if (typeof userRole !== "string" || !roles.includes(userRole)) {
      throw new UnauthorizedError(`One of roles [${roles.join(", ")}] required`);
    }

    return next();
  };
};

export const requireOwnership = (
  getResourceOwnerId: (c: Context) => string | Promise<string>,
  options: { allowAdmin?: boolean; adminCheck?: (c: Context) => boolean } = {}
): MiddlewareHandler => {
  return async (c, next) => {
    const user = c.get("user");
    if (!user) {
      throw new UnauthorizedError("Authentication required");
    }

    if (options.allowAdmin && options.adminCheck?.(c)) {
      return next();
    }

    const ownerId = await getResourceOwnerId(c);
    if (ownerId !== user.id) {
      throw new UnauthorizedError("You don't own this resource");
    }

    return next();
  };
};

export const refreshSession = (adapter: AuthAdapter): MiddlewareHandler => {
  return async (c, next) => {
    const session = c.get("session");
    if (session && adapter.refreshSession) {
      const refreshed = await adapter.refreshSession(session.id);
      if (refreshed) {
        c.set("session", refreshed);
      }
    }
    return next();
  };
};

export const createLogoutHandler = (adapter: AuthAdapter) => {
  return async (c: Context): Promise<Response> => {
    const session = c.get("session");
    if (session) {
      await adapter.invalidateSession(session.id);
    }

    deleteCookie(c, "session");

    return c.json({ success: true });
  };
};

export const getUser = (c: Context): UserContext | undefined => {
  return c.get("user");
};

export const getSession = (c: Context) => {
  return c.get("session");
};

export const rateByUser = (c: Context): string => {
  return c.get("user")?.id ?? getClientIP(c);
};
