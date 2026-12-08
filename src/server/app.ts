import { Hono, type MiddlewareHandler } from "hono";
import { cors } from "hono/cors";
import { Table, TableConfig, getTableName } from "drizzle-orm";
import { errorHandler, notFoundHandler } from "@/middleware/error";
import { observabilityMiddleware, type ObservabilityConfig } from "@/middleware/observability";
import { useResource } from "@/resource/hook";
import { useFileResource, type FileResourceConfig, type FileTableSchema } from "@/storage";
import { hasGlobalStorage, getGlobalStorage } from "@/storage/types";
import { isActiveContentType } from "@/storage/sniff";
import { attachmentDisposition } from "@/storage/http";
import type { UserContext } from "@/resource/types";
import type { ResourceConfigInput } from "@/resource/column-ref";
import { createHealthEndpoints, type HealthConfig } from "@/health";
import { createAdminUI, createAdminRequestLogger, createAdminBypassPredicate, setResourceMountPath, type AdminUIConfig } from "@/ui";
import { setAdminBypassPredicate } from "@/server/admin-bypass";
import {
  setImpersonationPredicate,
  setImpersonationUserResolver,
  createImpersonationMiddleware,
  type ImpersonationOptions,
} from "@/server/impersonation";
import { listActiveSubscriptions, disconnectSubscription } from "@/resource/subscription";
import { changelog } from "@/resource/changelog";
import { createCovaraRouter, type CovaraRouterConfig } from "@/openapi/schema";
import { createMultiplexRouter, type MultiplexConfig } from "@/server/multiplex";
import { createSecurityHeaders, type SecurityHeadersOptions } from "@/middleware/securityHeaders";
import { onShutdown } from "@/server/lifecycle";
import { closeAllHandlers } from "@/resource/subscription";
import { installLiveSupport, type LiveSupport, type PageComponent } from "@/htmx/server";
import type { InternalSchemaBundle } from "@/db/internal-schema";
import { setAppSSELimits, type AppSSELimits } from "@/resource/sse-limits";
import {
  setGlobalAbuseProtection,
  type AbuseProtectionConfig,
  type AbuseProtectionInput,
} from "@/abuse/config";
import { configureClientIp, type TrustProxy, type ClientIpOptions } from "@/server/request";
import { requestContextMiddleware } from "@/server/request-context";

let sseDrainHookRegistered = false;

export interface CovaraAuthSetup {
  router: Hono;
  middleware: MiddlewareHandler;
  path?: string;
}

export interface CovaraOptions {
  basePath?: string;
  /** See {@link TrustProxy}. `"cloudflare"` is safe only if the origin can't be reached except through Cloudflare. */
  trustProxy?: TrustProxy;
  /** Overrides the client IP everywhere; return nothing to fall back to `trustProxy`. */
  clientIp?: ClientIpOptions["clientIp"];
  cors?: boolean | Parameters<typeof cors>[0];
  auth?: CovaraAuthSetup;
  middleware?: MiddlewareHandler[];
  observability?: boolean | ObservabilityConfig;
  health?: boolean | HealthConfig;
  adminUI?: boolean | AdminUIConfig;
  openapi?: boolean | CovaraRouterConfig;
  securityHeaders?: boolean | SecurityHeadersOptions;
  // When a local-disk storage adapter with a public `baseUrl` is configured
  // (via initializeStorage before createCovara), auto-mount static serving for
  // it so you never wire serveStatic by hand. Default true; set false to opt out.
  serveLocalStorage?: boolean;
  // A `defineInternalSchema(...)` bundle describing custom internal auth tables
  // (names / column remapping). Used for migration + introspection; it does NOT
  // rewire pre-built session/api-key stores — construct those with the matching
  // resolver yourself before createCovara.
  internalSchema?: InternalSchemaBundle;
  // Token-bucket budget + proof-of-work abuse protection. Build with
  // `abuseProtection({ budget, pow })`. Per-operation costs and PoW opt-ins live
  // on the individual resources / procedures / auth routes.
  abuseProtection?: AbuseProtectionConfig | AbuseProtectionInput;
  // SSE connection multiplexing: one shared stream carries many logical
  // subscriptions so the browser's per-host connection cap isn't exhausted by
  // many live hooks. On by default and invisible to app code (the client uses it
  // transparently and falls back to per-subscription streams when unavailable).
  // Set false to disable the endpoint, or pass tuning options.
  multiplex?: boolean | MultiplexConfig;
  /**
   * App-wide live-subscription caps, used by every resource that doesn't set
   * its own `sse` value. Signed-in subscribers count against
   * `maxSubscriptionsPerUser` only; anonymous ones against `maxSubscriptionsPerIP`.
   */
  sse?: AppSSELimits;
  /**
   * Honour the `x-covara-impersonate` header after auth. With `adminUI` on it is
   * wired automatically (read-write, the admin UI's predicate); pass options
   * here to change that (e.g. `{ mode: "read-only" }`) or `false` to turn it
   * off. Without `adminUI`, pass `{ predicate, resolveUser, ... }` (or call
   * setImpersonationPredicate / setImpersonationUserResolver) to enable it.
   */
  impersonation?: boolean | ImpersonationOptions;
}

export class CovaraApp extends Hono {
  private readonly resourceBasePath: string;
  private liveSupport?: LiveSupport;
  public readonly internalSchema?: InternalSchemaBundle;

  private get live(): LiveSupport {
    if (!this.liveSupport) {
      this.liveSupport = installLiveSupport(this);
    }
    return this.liveSupport;
  }

  constructor(options: CovaraOptions = {}) {
    super();
    this.resourceBasePath = normalizeBasePath(options.basePath ?? "/api");
    this.internalSchema = options.internalSchema;

    setAppSSELimits(options.sse);
    if (options.abuseProtection) {
      setGlobalAbuseProtection(options.abuseProtection);
    }
    if (options.trustProxy !== undefined || options.clientIp !== undefined) {
      configureClientIp({ trustProxy: options.trustProxy, clientIp: options.clientIp });
    }

    this.onError(errorHandler);
    this.notFound(notFoundHandler);

    if (!sseDrainHookRegistered) {
      sseDrainHookRegistered = true;
      onShutdown(() => {
        closeAllHandlers();
      });
    }

    // First, so scopes and helpers can reach the request (getRequestContext,
    // getApp) without being handed the Hono context.
    this.use("*", requestContextMiddleware());

    if (options.cors) {
      this.use("*", cors(options.cors === true ? undefined : options.cors));
    }

    if (options.securityHeaders !== false) {
      this.use(
        "*",
        createSecurityHeaders(
          options.securityHeaders === true || options.securityHeaders === undefined
            ? undefined
            : options.securityHeaders
        )
      );
    }

    if (options.observability) {
      this.use(
        "*",
        observabilityMiddleware(
          options.observability === true ? {} : options.observability
        )
      );
    }

    // Feed the admin dashboard's request/error logs from real traffic so it
    // works out of the box (the admin UI's own routes are skipped).
    if (options.adminUI) {
      this.use("*", createAdminRequestLogger());
    }

    for (const mw of options.middleware ?? []) {
      this.use("*", mw);
    }

    if (options.auth) {
      const authPath = options.auth.path ?? `${this.resourceBasePath}/auth`;
      this.route(authPath, options.auth.router);
      this.use("*", options.auth.middleware);
    }

    // Impersonation without the admin UI (e.g. a separate admin app): after
    // auth, so it sees the real signed-in user.
    if (!options.adminUI && options.impersonation) {
      this.use(
        "*",
        createImpersonationMiddleware(options.impersonation === true ? {} : options.impersonation)
      );
    }

    if (options.health !== false) {
      this.route(
        "/",
        createHealthEndpoints(
          options.health === true || options.health === undefined ? {} : options.health
        )
      );
    }

    if (options.adminUI) {
      const userAdmin = options.adminUI === true ? {} : options.adminUI;
      // Auto-wire the admin UI's live data sources (active subscriptions +
      // changelog) so the dashboard works out of the box; explicit user config
      // still takes precedence.
      const adminConfig: AdminUIConfig = {
        getActiveSubscriptions: () => listActiveSubscriptions(),
        disconnectSubscription: (id) => disconnectSubscription(id),
        changelog: {
          getCurrentSequence: () => changelog.getCurrentSequence(),
          getEntries: (fromSeq, limit) => changelog.getEntriesInRange(fromSeq, limit),
        },
        ...userAdmin,
      };
      const adminPredicate = createAdminBypassPredicate(adminConfig.security ?? {});
      setAdminBypassPredicate(adminPredicate);
      setImpersonationPredicate(adminPredicate);
      if (adminConfig.userManager) {
        const userManager = adminConfig.userManager;
        setImpersonationUserResolver(async (userId) => {
          const u = await userManager.getUser(userId);
          if (!u) return null;
          return {
            id: String(u.id),
            email: u.email ?? null,
            name: u.name ?? null,
            image: u.image ?? null,
            emailVerified: u.emailVerified ?? null,
            sessionId: "impersonation",
            sessionExpiresAt: new Date(0),
            metadata: u.metadata ?? undefined,
          } satisfies UserContext;
        });
      }
      if (options.impersonation !== false) {
        this.use(
          "*",
          createImpersonationMiddleware(
            typeof options.impersonation === "object" ? options.impersonation : {}
          )
        );
      }
      this.route("/__covara", createAdminUI(adminConfig));
    }

    if (options.openapi !== false) {
      this.route(
        "/__covara",
        createCovaraRouter(
          options.openapi === true || options.openapi === undefined
            ? {}
            : options.openapi
        )
      );
    }

    // SSE multiplexing endpoint. Mounted after the auth middleware so the shared
    // stream and its control POSTs see the authenticated user. Fixed, basePath-
    // independent location so the client can find it without knowing basePath.
    if (options.multiplex !== false) {
      this.route(
        "/__covara/stream",
        createMultiplexRouter(
          options.multiplex === true || options.multiplex === undefined
            ? {}
            : options.multiplex
        )
      );
    }

    if (options.serveLocalStorage !== false) {
      this.mountLocalStorageServing();
    }
  }

  // Auto-mount static serving for a local-disk storage adapter that exposes a
  // public `baseUrl`, so apps don't configure serveStatic by hand. Registered
  // during construction (before user routes) so a greedy SPA catch-all can't
  // shadow it. serveStatic is Node-only and lazily imported on first request;
  // the route is only mounted when a local adapter with a baseUrl is present
  // (detected structurally to keep this file free of Node-only imports).
  private mountLocalStorageServing(): void {
    if (!hasGlobalStorage()) return;
    const storage = getGlobalStorage() as {
      getStaticServeConfig?: () => { basePath: string; baseUrl: string } | null;
    };
    const cfg = storage.getStaticServeConfig?.();
    if (!cfg) return;

    const prefix = new RegExp(`^${cfg.baseUrl}`);
    let middleware: MiddlewareHandler | null = null;
    let loading: Promise<MiddlewareHandler> | null = null;
    const load = (): Promise<MiddlewareHandler> => {
      if (!loading) {
        loading = import("@hono/node-server/serve-static").then(({ serveStatic }) => {
          middleware = serveStatic({
            root: cfg.basePath,
            rewriteRequestPath: (p: string) => p.replace(prefix, ""),
          }) as MiddlewareHandler;
          return middleware;
        });
      }
      return loading;
    };

    const activeExtension = /\.(html?|xht(ml)?|svgz?|xml|xslt?|m?js|cjs)$/i;
    this.use(`${cfg.baseUrl}/*`, async (c, next) => {
      let relative = c.req.path.replace(prefix, "");
      try {
        relative = decodeURIComponent(relative);
      } catch {
        return c.notFound();
      }
      if (relative.endsWith(".meta.json") || relative.split("/").includes(".covara-uploads")) {
        return c.notFound();
      }
      const mw = middleware ?? (await load());
      const res = await mw(c, next);
      if (!(res instanceof Response)) return res;
      res.headers.set("X-Content-Type-Options", "nosniff");
      if (activeExtension.test(relative) || isActiveContentType(res.headers.get("content-type"))) {
        res.headers.set("Content-Type", "application/octet-stream");
        res.headers.set("Content-Disposition", attachmentDisposition(relative.split("/").pop() ?? "download"));
      }
      return res;
    });
  }

  resource<TConfig extends TableConfig>(
    schema: Table<TConfig>,
    config: ResourceConfigInput<TConfig, Table<TConfig>>
  ): this;
  resource<TConfig extends TableConfig>(
    path: string,
    schema: Table<TConfig>,
    config: ResourceConfigInput<TConfig, Table<TConfig>>
  ): this;
  resource<TConfig extends TableConfig>(
    pathOrSchema: string | Table<TConfig>,
    schemaOrConfig: Table<TConfig> | ResourceConfigInput<TConfig, Table<TConfig>>,
    maybeConfig?: ResourceConfigInput<TConfig, Table<TConfig>>
  ): this {
    let path: string;
    let schema: Table<TConfig>;
    let config: ResourceConfigInput<TConfig, Table<TConfig>>;

    if (typeof pathOrSchema === "string") {
      path = pathOrSchema.startsWith("/") ? pathOrSchema : `/${pathOrSchema}`;
      schema = schemaOrConfig as Table<TConfig>;
      config = maybeConfig!;
    } else {
      schema = pathOrSchema;
      path = `/${getTableName(schema)}`;
      config = schemaOrConfig as ResourceConfigInput<TConfig, Table<TConfig>>;
    }

    const mountPath = `${this.resourceBasePath}${path}`;
    this.route(mountPath, useResource(schema, config));
    // Register the mount path eagerly so OpenAPI and the admin API explorer
    // show the real path before the resource receives its first request
    // (useResource alone only captures it lazily).
    setResourceMountPath(getTableName(schema), mountPath);
    // Make this resource reachable from htmx <Live> pages.
    this.live.registerResource(getTableName(schema), {
      mountPath,
      idField: (config.id as unknown as { name: string }).name,
    });
    return this;
  }

  fileResource<TConfig extends TableConfig>(
    table: Table<TConfig> & FileTableSchema,
    config: FileResourceConfig<TConfig>
  ): this;
  fileResource<TConfig extends TableConfig>(
    path: string,
    table: Table<TConfig> & FileTableSchema,
    config: FileResourceConfig<TConfig>
  ): this;
  fileResource<TConfig extends TableConfig>(
    pathOrTable: string | (Table<TConfig> & FileTableSchema),
    tableOrConfig: (Table<TConfig> & FileTableSchema) | FileResourceConfig<TConfig>,
    maybeConfig?: FileResourceConfig<TConfig>
  ): this {
    let path: string;
    let table: Table<TConfig> & FileTableSchema;
    let config: FileResourceConfig<TConfig>;

    if (typeof pathOrTable === "string") {
      path = pathOrTable.startsWith("/") ? pathOrTable : `/${pathOrTable}`;
      table = tableOrConfig as Table<TConfig> & FileTableSchema;
      config = maybeConfig!;
    } else {
      table = pathOrTable;
      path = `/${getTableName(table)}`;
      config = tableOrConfig as FileResourceConfig<TConfig>;
    }

    const mountPath = `${this.resourceBasePath}${path}`;
    this.route(mountPath, useFileResource(table, config));
    setResourceMountPath(getTableName(table), mountPath);
    return this;
  }

  // Register a server-rendered htmx page. The single JSX component is the spec:
  // its <Live> regions drive full SSR plus auto-generated list/create/update/
  // delete/subscribe endpoints under /__covara/live. See covara/htmx.
  page(path: string, component: PageComponent): this {
    this.live.registerPage(path.startsWith("/") ? path : `/${path}`, component);
    return this;
  }
}

const normalizeBasePath = (path: string): string => {
  if (path === "/" || path === "") return "";
  const withSlash = path.startsWith("/") ? path : `/${path}`;
  return withSlash.endsWith("/") ? withSlash.slice(0, -1) : withSlash;
};

export const createCovara = (options: CovaraOptions = {}): CovaraApp =>
  new CovaraApp(options);
