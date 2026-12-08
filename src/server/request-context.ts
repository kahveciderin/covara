import { AsyncLocalStorage } from "node:async_hooks";
import type { Context, MiddlewareHandler } from "hono";

// The Hono context of the request currently being handled, reachable from code
// that isn't handed one (auth scopes, helpers deep in a call chain). On
// Cloudflare Workers this needs the `nodejs_compat` (or `nodejs_als`)
// compatibility flag, which Covara already requires for `node:crypto`.
const storage = new AsyncLocalStorage<Context>();

/**
 * Runs the rest of the request inside a request context so
 * {@link getRequestContext} works anywhere below it. `createCovara()` installs
 * this first on every request; add it yourself only on a bare Hono app.
 */
export const requestContextMiddleware = (): MiddlewareHandler => {
  return (c, next) => storage.run(c, next);
};

/** The current request's Hono context, or null outside a request. */
export const getRequestContext = (): Context | null => storage.getStore() ?? null;

/** Runs `fn` with `c` as the current request context (tests, jobs that replay a request). */
export const runWithRequestContext = <T>(c: Context, fn: () => T): T => storage.run(c, fn);
