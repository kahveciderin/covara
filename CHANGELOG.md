# Changelog

Every release of the `covara` package. **Security** marks fixes for vulnerabilities; **Breaking** marks changes that can need action when you upgrade. Versions before 0.17.0 are only in the git history.

## 0.26.0

**Added**
- Stripe webhook endpoint management on the catalog: `getWebhookEndpoint` (null when gone), `listWebhookEndpoints({ metadata })`, `updateWebhookEndpoint`, `deleteWebhookEndpoint`. `createWebhookEndpoint` also returns the `endpoint`.
- `catalog.ensureWebhookEndpoint({ url, events, apiVersion?, description?, metadata?, knownId?, haveSecret })` (also exported as `ensureWebhookEndpoint(catalog, input)`): an idempotent setup that returns `{ action: "created" | "updated" | "unchanged", id, secret?, replacedId?, endpoint }`. It updates drift in place. When the secret isn't held, or the api version differs, it deletes and re-creates the endpoint, since Stripe shows a secret only on create.
- `STRIPE_WEBHOOK_EVENTS`: the events the Stripe adapter handles. `invoice.payment_succeeded` is deliberately left out, because with `invoice.paid` it would grant plan credits twice.

## 0.25.0

**Added**
- Stripe checkout `trialEndBehavior: "cancel" | "pause" | "create_invoice"` (`subscription_data.trial_settings.end_behavior.missing_payment_method`). With `paymentMethodCollection: "if_required"` it gives card-less trials that end cleanly when no card was added.

## 0.24.1

**Added**
- `createWorkersScheduledHandler(options)`: the same handler as `createScheduledHandler`, typed to return `Promise<void>`, so it's assignable to `ExportedHandler<Env>["scheduled"]` from @cloudflare/workers-types. `createScheduledHandler` still resolves to the per-job outcomes.
- Scheduled jobs get `cron: string` in their context: the expression that fired, or `""` when called by hand.

## 0.24.0

**Added: several apps on one Worker**
- `resolveApp({ apps, fallback, unknownHost, trustForwardedHost })` resolves an app from the Host header into the typed `app` context variable. Also `getApp(c?)`, `requireApp`, `getRequestHost`, `normalizeHost` and `isTrustedProxyRequest`. X-Forwarded-Host is read only from a proxy `trustProxy` trusts.
- Request context: `createCovara` runs each request in an AsyncLocalStorage context (`getRequestContext`, `runWithRequestContext`). Scopes get an optional second argument `{ app, context }`, so scopes written as `(user) => …` keep working.
- Read-only impersonation: `createImpersonationMiddleware({ mode: "read-only" | "read-write" | fn, predicate, resolveUser, audit })` refuses every write with 403 while impersonating, and logs an `impersonation.start` admin audit entry (who, whom, when, mode, app, ip). `createCovara({ impersonation })` mounts it without the admin UI. With `adminUI` it's still on by default; `impersonation: false` turns it off.
- `requireAnyRole(...roles)`: 401 when signed out, 403 when the role is missing. Roles are read from `metadata.role`, `metadata.roles` and `user.roles`. Also `getUserRoles` and `hasAnyRole`. `requireRole` is unchanged.
- Docs: "Several apps on one Worker".

**Added: Workers runtime**
- `createScheduledHandler(...)` for Workers cron: the recurring tick, search outbox, blob deletions and custom jobs, run under `ctx.waitUntil`.
- Cloudflare Queues: a timeout now aborts `ctx.signal` (`TaskTimeoutError`) and retries. `createCloudflareQueueProducer(binding, { kv })` records tasks at enqueue, and task status moves pending → running → done.
- `mountTaskStatusRoutes(app, { authorize })` / `createTaskStatusHandler`: poll a task's status and progress. `authorize` is required, unauthorized and missing tasks both get 404, and the input is never echoed.
- Streaming uploads: `StorageAdapter.uploadStream`. The R2 binding adapter streams (FixedLengthStream when the length is known). A file resource `POST` accepts a raw body (`X-Filename` or `?filename=`), streamed with a size cap (413). Multipart is unchanged.
- A workerd smoke test (`pnpm test:workers`, Miniflare: D1, DO-KV sessions, R2, Queues, scheduled) runs in CI and before every publish.
- `defineTask` handlers get a typed `TaskContext` (`reportProgress`, `db`, `signal`).

**Added: billing**
- Stripe `refund({ paymentId, amount?, reason? })` (a charge or PaymentIntent), `listPayments` and `listInvoices` (paged), on the adapter and on `billing`.
- Catalog coupons and promotion codes: `createCoupon`, `deleteCoupon`, `listCoupons`, `createPromotionCode`, `archivePromotionCode`, `listPromotionCodes`. The adapter sends the promotion-code shape of your pinned API version (2025-09-30.clover changed it), and tries both when unpinned.
- `listProducts` / `listPrices` / `listCoupons` / `listPromotionCodes` filter by `metadata` (e.g. `{ app }`).
- Checkout `promotionCodeId` applies a code up front.
- `createStripeAdapter({ metadata })` stamps default metadata (e.g. `{ platform }`) on everything the adapter creates. Per-call metadata wins.
- `BillingAdapter.getAccount?()` (Stripe: `GET /v1/account`) is a connection check: it returns the account, plus `livemode` from the key.
- Docs: build `billing` per request from keys stored in your database.

**Fixed**
- `cookieSession` logout didn't clear a cookie set with `cookieOptions.domain` (e.g. one login shared across subdomains). The session was deleted server-side, but the cookie stayed. It's now cleared with the same path and domain. The same fix applies to the auth-adapter bridge's logout.
- The CSRF token cookie takes `cookieOptions.domain`.

**Behavior changes**
- On Cloudflare Workers, `createCovara` needs the `nodejs_compat` (or `nodejs_als`) compatibility flag for the request context. Covara already needed `nodejs_compat` for `node:crypto`.

## 0.23.0

**Added**
- `createMailgateAdapter({ baseUrl, apiKey, fetch? })`: sends through mailgate, the shared Cloudflare Email Sending service with a Resend-compatible API. It uses the same payload, `Idempotency-Key` and error handling as the Resend adapter, and its errors name `mailgate`.
- `createResendAdapter({ apiKey, baseUrl?, fetch? })`: point it at another Resend-compatible service, or pass a `fetch` (e.g. a Worker service binding).

## 0.22.0

**Added**
- Billing catalog: `BillingAdapter.catalog` / `billing.catalog` with `createProduct`, `updateProduct`, `listProducts`, `createPrice`, `archivePrice`, `listPrices`, `configurePortal` (switchable products and prices, cancellation, proration) and `createWebhookEndpoint`, so products and prices can be managed from an in-app admin. Implemented for Stripe; on other adapters the calls reject with a `BillingError`.
- `billing.portal(customerId, returnUrl, { configurationId })`, and `getPortalConfigurationId` on `createBillingRouter`.
- `createBilling({ plans })` takes a function (sync or async), read on every checkout and webhook. New `billing.getPlan(key)`, `billing.listPlans()` and `billing.setPlans(source)`. `billing.plan(key)` throws for an async source.
- Stripe checkout: `paymentMethodCollection` (`"if_required"` starts a trial without a card), `allowPromotionCodes`, `locale`, `clientReferenceId`.
- Stripe API `2025-03-31.basil` and later: the subscription period is read from the subscription's items, the invoice's subscription from `invoice.parent`, and the line's price from `pricing.price_details`, when the pre-basil fields are missing. `STRIPE_TESTED_API_VERSIONS` and `STRIPE_RECOMMENDED_API_VERSION` are exported; `apiVersion` is still unset by default.
- Stripe Billing Meters: `reportUsage({ eventName, customerId, quantity, identifier? })`. `subscriptionItemId` is now optional in the type (the adapters that need it throw without it).
- `BillingSubscription.livemode`, `BillingEvent.livemode`, and `BillingEvent.subscriptionId` (also for `checkout.completed` with an unexpanded subscription, and invoices).
- Durable webhook dedupe without a KV: `createBilling({ dedupe: createDrizzleEventDedupeStore({ db }) })` on the new `covara_billing_events` internal table (`billingEventsSqlite` / `billingEventsPg`, overridable through `defineInternalSchema({ billingEvents })`). `dedupe: false` turns dedupe off.
- `createStripeAdapter({ baseUrl })`, e.g. for stripe-mock.

**Behavior changes**
- Stripe checkout copies `metadata` to the subscription (`subscription_data.metadata`), or to the payment intent in payment mode, as `CreateCheckoutInput.metadata` was documented to do. Subscriptions created from now on carry your `accountId`, so their `subscription.*` events resolve that account (and the subscription store records it) instead of falling back to the Stripe customer id.
- A Stripe invoice event with no metadata of its own takes the subscription's metadata (`subscription_details` / `parent.subscription_details`), so `payment.succeeded` resolves the same account as the subscription's events. Credits auto-granted for a new subscription go to its `accountId`; existing subscriptions without metadata still resolve to the customer id.
- `migrateInternal` creates one more table, `covara_billing_events`.

## 0.21.1

**Fixed**
- `covara push` (and `covara dev`) compared the database against your schema including Covara's internal tables (`auth_passkeys`, `billing_credit_*`, …) when the schema didn't export them. Adding a table made drizzle-kit ask whether it renamed one of them, which stopped a non-interactive deploy without a result. With no new table, an empty internal table was dropped (and recreated by `autoMigrate` at the next start). Internal tables the schema doesn't export are now left out of the diff, including ones renamed through an exported `defineInternalSchema` bundle.

## 0.21.0

**Added**
- `resource.rpc(name, input, { timeoutMs, signal })`, and the same options on `create`, `update`, `replace` and `delete`: `timeoutMs` replaces the client-wide `timeout` for that call, `signal` cancels it. A slow procedure no longer fails in the UI at the client timeout while the server finishes.
- `useMutation(..., { timeoutMs, signal })` (and `createMutation`) applies them to every write and `rpc` the mutation makes through `ctx.resource`.

## 0.20.0

**Added**
- `createCovara({ sse: { maxSubscriptionsPerIP, maxSubscriptionsPerUser } })` sets the live-subscription caps for every resource that doesn't set its own.
- Narrowed pushes: `setPushAudience(resource, fn)`, `audience` on a `trackMutations` registration, or `{ subscribers }` on `pushInsertsToSubscriptions` / `pushUpdatesToSubscriptions` / `pushDeletesToSubscriptions` (now all exported). Only the returned subscriptions are read (one `HGET` each) instead of the whole resource.
- `invalidateSubscriptions(resource, { subscriptionIds?, reason? })`: a refetch signal, optionally to some subscriptions only, that writes no changelog entry.

**Behavior changes**
- A signed-in subscriber counts only against `maxSubscriptionsPerUser`, no longer against `maxSubscriptionsPerIP`: many users behind one address (a campus NAT) are no longer capped together. Anonymous subscribers count against their IP only; before, they all also shared one "anonymous" user slot pool, so a resource took at most 10 anonymous live subscriptions per process.

**Performance**
- A subscription record stores the user only when it has an `include`, which is the only thing that reads it (records were ~2.7 KB larger with a typical session user).
- Cross-process events carry their target stream, so each receiving stream no longer reads the subscription record to find out whether an event is its own. On Workers (one socket per stream), every event cost one record read per open stream.
- `recordExternalMutation` and other resource-wide invalidates read each record once instead of twice.

## 0.19.0

**Added**
- `createEnv(schema, { emptyAsUnset: true })` reads an empty value (`FOO=`) as unset, so `.default()` and `.optional()` apply. Off by default.
- `createEnv(schema, { check: (env, { production }) => problems })` for cross-field and production-only rules; its problems are thrown with the schema's, in one `EnvValidationError`.

**Fixed**
- While the KV was unreachable, the task worker's reclaim loop logged a stack trace on every run (every 5 s per worker). It now logs one warning per outage through the logger, backs off up to 60 s, and logs once when it works again.

## 0.18.2

**Security**
- `createEnv` and `envVariable` errors could contain the variable's value: a Zod 3 enum or literal message, a refinement message that quotes the input, or a transform that throws (e.g. `JSON.parse`). Messages now name the key and the rule only; the value is replaced by `[redacted]`.

**Fixed**
- `createEnv` reported only the first bad variable. It now checks all of them and throws one `EnvValidationError` listing each `KEY: message` (`error.issues`). A missing variable reads `required (not set)`.

## 0.18.1

**Docs**
- The `trustProxy` type and the `createCovara`/`configureClientIp` options now document, in the editor hint, that `"cloudflare"` is safe only when the origin can't be reached except through Cloudflare.

## 0.18.0

**Breaking**
- **The client IP no longer trusts forwarding headers by default.** On Node, `getClientIP` (and so every per-IP limit: rate limits, the login throttle, the abuse budget, admin and OIDC limits, SSE subscription caps) uses the socket address; `X-Forwarded-For`, `X-Real-IP` and `CF-Connecting-IP` are ignored, with one warning. On Cloudflare Workers it uses `CF-Connecting-IP`. **Behind a proxy or load balancer, set `createCovara({ trustProxy })`**, or every client shares the proxy's address: `["loopback"]` for nginx/Caddy on the same host, a list of addresses/CIDR ranges, a hop count, or `"cloudflare"`. See [Behind a proxy](https://kahveciderin.github.io/covara/deployment/node#behind-a-proxy-the-client-ip).

**Security**
- A client could evade every per-IP limit by sending a different `X-Forwarded-For` on each request, since the first entry was trusted. With `trustProxy`, `X-Forwarded-For` is read from the right and only through trusted hops.

**Added**
- `trustProxy` and `clientIp(c)` on `createCovara`; `configureClientIp` for apps that don't use it.
- Login throttle: `perIdentifier` and `perIp` limits (a number, or `false` to drop the key), and a `keys(identifier, ip, c)` hook.
- Abuse budget: `classify` and `keyGenerator` receive `{ operation, resource }`, so one client can have separate buckets per operation.
- Client proof of work: the solve runs in a Web Worker (`crypto.subtle`) when available, otherwise on the main thread in slices that yield; `pow.solver` replaces it, `pow.worker: false` skips the worker.
- This changelog, shipped in the package.

## 0.17.7

**Fixed**
- `autoMigrate` failed at startup when the app already had its own table named like an internal table (e.g. `billing_subscriptions`, added in 0.17.1): `no such column: customerId`. Such a table is now left alone, with a warning and `summary.conflicts`, and the other tables are still created.
- `defineInternalSchema` overrides and `DrizzlePasskeyStore` accept plain Drizzle `sqliteTable`/`pgTable` objects without a cast.

## 0.17.6

**Fixed**
- With Redis down, opening the first live subscription ended the process (unhandled rejection). The fan-out is retried while streams are open, and local subscribers are told to refetch once it is back.
- `onConflictDoNothing()` / `onConflictDoUpdate()` without `.returning()` were recorded as an anonymous `"*"`; they are now recorded per row, upserts as creates or as updates with the previous row.
- With Redis frozen, every command waited its full `commandTimeoutMs`. After a timeout, commands now fail at once for `failFastMs` (default 2000, `0` turns it off) until a probe succeeds.
- A KV outage logged one error per committed write and one stack trace per task worker poll; both now log once per outage, and the worker backs off.

## 0.17.5

**Fixed**
- A committed write no longer rejects when the changelog, subscription push or cache invalidation fails afterwards (e.g. Redis down); the failure is logged. The REST routes answer with the committed result.
- An insert without `.returning()` whose key comes from `$defaultFn` records the stored row.
- `startRecurringScheduler` logs failed ticks instead of an unhandled rejection, and never overlaps them.
- Completed and failed task records expire (`resultTtlMs`, default 24 h).
- Subscription records of a process that died are leased and removed about two minutes later.

**Behavior changes**
- Redis: commands time out after `commandTimeoutMs` (default 5000), and the client reconnects for as long as the process runs (`maxRetries` now bounds each command, not the connection). `offlineQueue` option added.

## 0.17.4

**Fixed**
- The process can exit after `worker.stop()`: task timeout and heartbeat timers are cleared.

## 0.17.3

**Fixed**
- Redis KV: no "already connecting" errors at boot; `maxRetries`/`retryDelay`/`tls` apply to URLs.
- `trackMutations` on postgres-js recorded nothing; entries are keyed by the real primary key, rows that can't be identified invalidate subscribers, and raw SQL invalidates them too.
- Task queue: concurrency slots and locks expire with a dead worker, lost tasks are reclaimed (spending an attempt), a poll error no longer ends the worker.

## 0.17.2

**Security**
- `capabilities` are enforced on every route (405), including file routes and multiplexed subscriptions.
- `fields.writable` applies to `PATCH /batch`; the primary key is stripped from updates unless it is writable.
- The `/:id` segment is bound as a value, not parsed as filter syntax.
- Includes never reach unregistered tables through `autoRelations`, honor the target's `defaultSelect`, `fields.readable` and scope, and reject relation paths in include filters.
- Batch upsert stays inside the caller's update scope.

**Fixed**
- ISO strings are accepted for date columns; live events are delivered under relation-path scopes; session activity writes settle on shutdown and logout.

**Breaking**
- Requests that relied on the holes above (an operation outside `capabilities`, writing the primary key, filter syntax in `/:id`) are now rejected.

## 0.17.1

**Security**
- Hidden columns (outside `fields.readable`) can no longer be filtered, sorted, aggregated or searched by clients, which let them be probed as an oracle (e.g. whether an email exists). `filterable`/`sortable`/`aggregatable` now default to the readable columns.

**Added**
- Passkeys (WebAuthn), resumable uploads, durable email delivery, a credits ledger, billing reconciliation.

**Breaking**
- Clients that filtered or sorted on a column that isn't readable get an error; list it in `fields.filterable` / `sortable` to allow it again.
- `autoMigrate` creates new internal tables: `auth_passkeys`, `billing_credit_entries`, `billing_credit_balances`, `billing_subscriptions`. Until 0.17.7, an app table with one of these names made startup fail.

## 0.17.0

**Added**
- The client sends the CSRF header automatically, and errors carry the server's problem details.

**Fixed**
- Multiplexed subscription streams on Cloudflare Workers.
