import type { Context, MiddlewareHandler } from "hono";
import { ResourceError } from "@/resource/error";
import { isTrustedProxyRequest } from "./request";
import { getRequestContext } from "./request-context";

declare module "hono" {
  interface ContextVariableMap {
    /** The app this request belongs to, set by {@link resolveApp}. */
    app?: string;
  }
}

/**
 * Hosts per app: `{ stickers: ["stickers.gsbs.app"], admin: "admin.gsbs.app" }`.
 * A host may start with `*.` to match any subdomain (`*.stickers.gsbs.app`
 * matches `eu.stickers.gsbs.app`, not `stickers.gsbs.app` itself).
 */
export type AppHostMap = Record<string, string | readonly string[]>;

/** Maps a normalised host (lowercase, no port, no trailing dot) to an app name. */
export type AppHostResolver = (
  host: string,
  c: Context
) => string | undefined | null | Promise<string | undefined | null>;

export interface ResolveAppOptions {
  /** A host map or a function from host to app name. */
  apps: AppHostMap | AppHostResolver;
  /**
   * App for hosts that match nothing (e.g. `localhost` in development). Without
   * it, see `unknownHost`.
   */
  fallback?: string;
  /**
   * What to do with a host that matches nothing when there's no `fallback`:
   * `"reject"` (default) answers 404, `"continue"` lets the request through
   * with no app set (`getApp(c)` returns null).
   */
  unknownHost?: "reject" | "continue";
  /**
   * Read X-Forwarded-Host. Default: only when `createCovara({ trustProxy })`
   * trusts the peer (a hop count above 0, or a listed peer). `true` always
   * reads it, `false` never does. With `trustProxy: "cloudflare"` or none it is
   * ignored, since Cloudflare forwards the real Host.
   */
  trustForwardedHost?: boolean;
  /**
   * A request header that names the app directly (e.g. `"x-covara-app"`), for
   * local development or native clients with no meaningful host. Off by
   * default. Only names known to the host map are accepted (any name when
   * `apps` is a function), but the client chooses it, so don't treat the app
   * as a security boundary when this is on.
   */
  header?: string;
}

class UnknownHostError extends ResourceError {
  constructor(host: string) {
    super(`No app is served at host '${host}'`, 404, "UNKNOWN_HOST", { host });
    this.name = "UnknownHostError";
  }
}

/** Lowercases a Host header value and drops its port and trailing dot. */
export const normalizeHost = (value: string): string => {
  let host = value.trim().toLowerCase();
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    host = end === -1 ? host : host.slice(0, end + 1);
  } else {
    const colon = host.indexOf(":");
    // A single colon is a port; several mean a bare IPv6 address.
    if (colon !== -1 && host.indexOf(":", colon + 1) === -1) host = host.slice(0, colon);
  }
  return host.endsWith(".") ? host.slice(0, -1) : host;
};

const lastListEntry = (value: string): string => {
  const parts = value.split(",").map((p) => p.trim()).filter(Boolean);
  return parts[parts.length - 1] ?? "";
};

/** The host the client asked for, honouring X-Forwarded-Host only from a trusted proxy. */
export const getRequestHost = (
  c: Context,
  options: { trustForwardedHost?: boolean } = {}
): string | null => {
  const trustForwarded = options.trustForwardedHost ?? isTrustedProxyRequest(c);
  if (trustForwarded) {
    const forwarded = c.req.header("x-forwarded-host");
    // The nearest proxy's entry is the one it vouches for.
    if (forwarded) {
      const host = normalizeHost(lastListEntry(forwarded));
      if (host) return host;
    }
  }
  const raw = c.req.header("host") ?? safeUrlHost(c.req.url);
  if (!raw) return null;
  const host = normalizeHost(raw);
  return host || null;
};

const safeUrlHost = (url: string): string | null => {
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
};

const compileHostMap = (
  map: AppHostMap
): { lookup: (host: string) => string | undefined; names: Set<string> } => {
  const exact = new Map<string, string>();
  const wildcards: Array<{ suffix: string; app: string }> = [];
  for (const [app, hosts] of Object.entries(map)) {
    const list: readonly string[] = typeof hosts === "string" ? [hosts] : hosts;
    for (const entry of list) {
      const host = normalizeHost(entry);
      if (host.startsWith("*.")) {
        wildcards.push({ suffix: host.slice(1), app });
      } else {
        const existing = exact.get(host);
        if (existing !== undefined && existing !== app) {
          throw new Error(`resolveApp: host '${host}' is listed for both '${existing}' and '${app}'`);
        }
        exact.set(host, app);
      }
    }
  }
  // Longest suffix first so a more specific wildcard wins.
  wildcards.sort((a, b) => b.suffix.length - a.suffix.length);
  return {
    names: new Set(Object.keys(map)),
    lookup: (host) => {
      const hit = exact.get(host);
      if (hit !== undefined) return hit;
      for (const { suffix, app } of wildcards) {
        if (host.length > suffix.length && host.endsWith(suffix)) return app;
      }
      return undefined;
    },
  };
};

/**
 * Works out which app a request belongs to from its host and stores it as the
 * `app` context variable (read it with {@link getApp}). For several apps on
 * one Worker; pass it in `createCovara({ middleware: [resolveApp(...)] })` so it
 * runs before auth and every resource.
 */
export const resolveApp = (options: ResolveAppOptions): MiddlewareHandler => {
  const compiled = typeof options.apps === "function" ? null : compileHostMap(options.apps);
  const resolver = options.apps;
  const headerName = options.header?.toLowerCase();

  const fromHost = async (host: string, c: Context): Promise<string | undefined> => {
    if (compiled) return compiled.lookup(host);
    const app = await (resolver as AppHostResolver)(host, c);
    return app ?? undefined;
  };

  return async (c, next) => {
    let app: string | undefined;
    if (headerName) {
      const named = c.req.header(headerName)?.trim();
      if (named && (!compiled || compiled.names.has(named))) app = named;
    }
    const host = getRequestHost(c, { trustForwardedHost: options.trustForwardedHost });
    if (app === undefined && host) app = await fromHost(host, c);
    if (app === undefined) app = options.fallback;
    if (app === undefined && (options.unknownHost ?? "reject") === "reject") {
      throw new UnknownHostError(host ?? "");
    }
    if (app !== undefined) c.set("app", app);
    await next();
  };
};

/**
 * The current request's app, or null. Pass the Hono context when you have it;
 * without one it reads the request in progress (works inside scopes, hooks and
 * helpers that run during a `createCovara` request).
 */
export const getApp = (c?: Context | null): string | null => {
  const ctx = c ?? getRequestContext();
  return ctx?.get("app") ?? null;
};

/** Like {@link getApp} but throws a 400 when no app was resolved. */
export const requireApp = (c?: Context | null): string => {
  const app = getApp(c);
  if (app === null) {
    throw new ResourceError("This request isn't bound to an app", 400, "APP_REQUIRED");
  }
  return app;
};
