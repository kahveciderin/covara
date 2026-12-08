import { ScopeConfig, ScopeFunction, CompiledScope, UserContext } from "@/resource/types";
import { allScope } from "./rsql";
import { UnauthorizedError, ForbiddenError } from "@/resource/error";
import { DENY_ALL_FILTER } from "@/resource/filter";
import { readEnv } from "@/server/env";
import { getRequestContext } from "@/server/request-context";

export type Operation = "read" | "create" | "update" | "delete" | "subscribe";

export class ScopeResolver {
  constructor(
    private config: ScopeConfig,
    private resourceName: string
  ) {}

  isPublic(operation: Operation): boolean {
    if (!this.config.public) return false;

    // Boolean form stays read/subscribe-only (writes require auth) for safety and
    // back-compat. The object form opts each operation in explicitly, including
    // create/update/delete for fully-public resources.
    if (typeof this.config.public === "boolean") {
      return this.config.public && (operation === "read" || operation === "subscribe");
    }

    return this.config.public[operation] === true;
  }

  unscopedOperations(): Operation[] {
    return OPERATIONS.filter(
      (operation) => !this.isPublic(operation) && !this.getScopeFunction(operation)
    );
  }

  private getScopeFunction(operation: Operation): ScopeFunction | undefined {
    switch (operation) {
      case "read":
        return this.config.read ?? this.config.scope;
      case "create":
        return this.config.create ?? this.config.scope;
      case "update":
        return this.config.update ?? this.config.scope;
      case "delete":
        return this.config.delete ?? this.config.scope;
      case "subscribe":
        return this.config.subscribe ?? this.config.read ?? this.config.scope;
    }
  }

  async resolve(operation: Operation, user: UserContext | null): Promise<CompiledScope> {
    if (this.isPublic(operation)) {
      return allScope();
    }

    if (!user) {
      throw new UnauthorizedError(
        `Authentication required for ${operation} on ${this.resourceName}`
      );
    }

    const scopeFn = this.getScopeFunction(operation);
    if (!scopeFn) {
      return allScope();
    }

    const context = getRequestContext();
    const scope = await scopeFn(user, { app: context?.get("app") ?? null, context });
    return scope;
  }

  async canPerform(operation: Operation, user: UserContext | null): Promise<boolean> {
    try {
      const scope = await this.resolve(operation, user);
      return !scope.isEmpty();
    } catch {
      return false;
    }
  }

  async requirePermission(operation: Operation, user: UserContext | null): Promise<CompiledScope> {
    const scope = await this.resolve(operation, user);

    if (scope.isEmpty()) {
      throw new ForbiddenError(
        `Not authorized to ${operation} on ${this.resourceName}`
      );
    }

    return scope;
  }
}

const OPERATIONS: Operation[] = ["read", "create", "update", "delete", "subscribe"];

const warnedUnscopedResources = new Set<string>();

export const warnUnscopedOperations = (resolver: ScopeResolver, resourceName: string): void => {
  if (readEnv("NODE_ENV") === "test" || warnedUnscopedResources.has(resourceName)) return;
  const unscoped = resolver.unscopedOperations();
  if (unscoped.length === 0) return;
  warnedUnscopedResources.add(resourceName);
  console.warn(
    `[covara] Resource "${resourceName}" has no auth scope for: ${unscoped.join(", ")}. ` +
      `Any signed-in user can perform these operations on every row. ` +
      `Declare a scope (e.g. ownerOnly()), mark the operation public, or use allScope() to make unrestricted access explicit.`
  );
};

export const resetUnscopedWarnings = (): void => {
  warnedUnscopedResources.clear();
};

export const createScopeResolver = (
  config: ScopeConfig | undefined,
  resourceName: string
): ScopeResolver => {
  return new ScopeResolver(config ?? {}, resourceName);
};

export const combineScopes = (
  userScope: CompiledScope,
  additionalFilter?: string
): string => {
  // An empty scope is an explicit deny. It must fail closed on every path,
  // including reads: returning "" here would drop the WHERE clause (every row),
  // and returning the caller's `additionalFilter` would run the user's filter
  // with no scope at all. Emit the deny sentinel so the filterer produces
  // `1 = 0` / an in-memory `false` and no rows leak. Writes already reject an
  // empty scope earlier via `ScopeResolver.requirePermission`.
  if (userScope.isEmpty()) {
    return DENY_ALL_FILTER;
  }

  if (!additionalFilter || additionalFilter.trim() === "") {
    return userScope.toString();
  }

  const scopeStr = userScope.toString();
  if (scopeStr === "*") {
    return additionalFilter;
  }

  return `(${scopeStr});(${additionalFilter})`;
};

// The scope string stored on a subscription for live in-memory matching.
// Mirrors `combineScopes`' fail-closed contract: an empty scope becomes the deny
// sentinel (match nothing), a `*` scope becomes undefined (no restriction), and
// any concrete scope is stored verbatim.
export const scopeToStoredFilter = (
  scope: CompiledScope
): string | undefined => {
  if (scope.isEmpty()) {
    return DENY_ALL_FILTER;
  }
  const str = scope.toString();
  return str === "*" ? undefined : str;
};

export const checkObjectAccess = async (
  resolver: ScopeResolver,
  operation: Operation,
  user: UserContext | null,
  object: Record<string, unknown>,
  filterCompile: (expr: string) => { execute: (obj: unknown) => boolean }
): Promise<boolean> => {
  try {
    const scope = await resolver.resolve(operation, user);

    if (scope.toString() === "*") {
      return true;
    }

    if (scope.isEmpty()) {
      return false;
    }

    const compiled = filterCompile(scope.toString());
    return compiled.execute(object);
  } catch {
    return false;
  }
};

export const scopePatterns = {
  ownerOnly: (ownerField = "userId"): ScopeConfig => ({
    scope: async (user) => {
      const { eq } = await import("./rsql");
      return eq(ownerField, user.id);
    },
  }),

  publicReadOwnerWrite: (ownerField = "userId"): ScopeConfig => ({
    public: { read: true, subscribe: true },
    create: async (user) => {
      const { eq } = await import("./rsql");
      return eq(ownerField, user.id);
    },
    update: async (user) => {
      const { eq } = await import("./rsql");
      return eq(ownerField, user.id);
    },
    delete: async (user) => {
      const { eq } = await import("./rsql");
      return eq(ownerField, user.id);
    },
  }),

  ownerOrAdmin: (
    ownerField = "userId",
    isAdmin: (user: UserContext) => boolean
  ): ScopeConfig => ({
    scope: async (user) => {
      const { eq, allScope } = await import("./rsql");
      if (isAdmin(user)) {
        return allScope();
      }
      return eq(ownerField, user.id);
    },
  }),

  orgBased: (orgField = "organizationId"): ScopeConfig => ({
    scope: async (user) => {
      const { eq } = await import("./rsql");
      const orgId = user.metadata?.organizationId;
      if (!orgId) {
        const { emptyScope } = await import("./rsql");
        return emptyScope();
      }
      return eq(orgField, orgId);
    },
  }),

  authenticatedFullAccess: (): ScopeConfig => ({
    scope: async () => {
      const { allScope } = await import("./rsql");
      return allScope();
    },
  }),

  // Every operation public, including unauthenticated writes. Intended for
  // starters/demos — lock down before production.
  fullyPublic: (): ScopeConfig => ({
    public: {
      read: true,
      subscribe: true,
      create: true,
      update: true,
      delete: true,
    },
  }),
};
