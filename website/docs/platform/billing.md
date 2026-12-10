---
id: billing
title: Billing
sidebar_label: Billing
description: One provider-agnostic billing layer over Stripe, Lemon Squeezy, Paddle, and Polar — plans, checkout, subscriptions, usage, a durable credits ledger, signature-verified idempotent webhooks, provider reconciliation, a router, and React hooks.
---

# Billing

A single, provider-agnostic billing layer over **Stripe**, **Lemon Squeezy**, **Paddle**, and **Polar.sh**. One `BillingAdapter` interface covers customers, checkout (subscriptions + one-time + usage), subscription management, usage reporting, a hosted portal, and signature-verified webhooks. On top of it, `createBilling()` adds plan definitions, a **credits ledger** (durable Drizzle-backed, or KV for back-compat), idempotent webhook handling with automatic credit granting, **reconciliation** against the provider for missed webhooks, a mountable **router**, and a typed **client** with React hooks.

All adapters are `fetch`-based with **no SDK dependencies** and run on Node and Cloudflare Workers. Import from `covara` or `covara/billing`.

## Choose an adapter

```typescript
import {
  createStripeAdapter, createLemonSqueezyAdapter, createPaddleAdapter, createPolarAdapter,
} from "covara/billing";

const adapter = createStripeAdapter({ apiKey: env.STRIPE_SECRET_KEY });
// createLemonSqueezyAdapter({ apiKey, storeId })
// createPaddleAdapter({ apiKey, sandbox: true })
// createPolarAdapter({ accessToken, server: "sandbox" })
```

What `items[].priceId` means per provider, and the verified webhook header:

| Provider | `priceId` is | Webhook header |
|----------|--------------|----------------|
| Stripe | Price id (`price_…`) | `stripe-signature` (HMAC-SHA256 of `t.payload`) |
| Lemon Squeezy | Variant id | `x-signature` (HMAC-SHA256 hex of body) |
| Paddle | Price id (`pri_…`) | `paddle-signature` (`ts:payload`) |
| Polar | Product/price id | Standard Webhooks (`webhook-signature`) |

### Keys from your database

When an admin pastes the keys into a settings page (stored encrypted, with a test/live switch), build the adapter and `billing` per request: both are plain objects with no I/O at construction, and stores (subscriptions, dedupe, credits) are passed in, so nothing is lost between requests.

```typescript
const billingFor = async (mode: "test" | "live") => {
  const keys = await loadStripeKeys(db, mode); // your decrypt
  return createBilling({
    adapter: createStripeAdapter({
      apiKey: keys.secretKey,
      apiVersion: STRIPE_RECOMMENDED_API_VERSION,
      metadata: { platform: "gsbs" }, // stamped on everything it creates
    }),
    webhookSecret: keys.webhookSecret,
    plans: () => loadPlans(db, mode),
    subscriptions: createDrizzleSubscriptionStore({ db }),
    dedupe: createDrizzleEventDedupeStore({ db }),
  });
};

app.post("/api/billing/webhook/:mode", async (c) =>
  (await billingFor(c.req.param("mode") as "test" | "live")).webhookHandler()(c)
);
```

Give each mode its own webhook URL, so the signature is checked with that mode's secret. `catalog.createWebhookEndpoint({ url, events })` returns the signing secret to store. For a settings page's connection check, `adapter.getAccount?.()` returns the account (`id`, `name`, `country`, `chargesEnabled`, …, and `livemode` from the key) and rejects with a 401 `BillingError` for a wrong key. `metadata` on the Stripe adapter is merged into every object it creates, so several products can share one Stripe account and still tell their objects apart (per-call metadata wins on the same key).

### Stripe API versions

Pin the Stripe API version on the adapter and on the webhook endpoint, so a new account's default version can't change response shapes under you:

```typescript
import { createStripeAdapter, STRIPE_RECOMMENDED_API_VERSION } from "covara/billing";

const adapter = createStripeAdapter({
  apiKey: env.STRIPE_SECRET_KEY,
  apiVersion: STRIPE_RECOMMENDED_API_VERSION, // "2025-03-31.basil"
});
```

Without `apiVersion` the adapter sends no `Stripe-Version` header and gets the account's default. The parser reads both shapes, and is tested against every version in `STRIPE_TESTED_API_VERSIONS` (`2025-02-24.acacia`, `2025-03-31.basil`): the subscription period from the subscription or (basil) its first item, the invoice's subscription from `invoice.subscription` or (basil) `invoice.parent.subscription_details`, and the line's price from `line.price` or (basil) `line.pricing.price_details`. When a pre-basil field is present it wins. `baseUrl` points the adapter elsewhere, e.g. `http://localhost:12111/v1` for [stripe-mock](https://github.com/stripe/stripe-mock).

## `createBilling`

```typescript
import { createBilling } from "covara/billing";

const billing = createBilling({
  adapter,
  webhookSecret: env.STRIPE_WEBHOOK_SECRET,
  plans: [
    { key: "pro_monthly", priceId: "price_123", type: "subscription", interval: "month", credits: 10_000 },
    { key: "credits_pack", priceId: "price_456", type: "one_time", credits: 5_000 },
    { key: "metered_api", priceId: "price_789", type: "usage" },
  ],
});
```

`BillingPlan`: `{ key, priceId, name?, type?: "subscription"|"one_time"|"usage", credits?, interval?, metadata? }`. `credits` is granted to the account automatically when a payment for that plan succeeds (see [Webhooks](#webhooks)).

### Plans from your database

When an admin edits plans in the app, pass a function instead of an array. It's read on every `checkoutPlan`, `getPlan`, `listPlans` and webhook, so a saved change applies to the next checkout without rebuilding `billing`:

```typescript
const billing = createBilling({
  adapter,
  plans: async () => {
    const rows = await db.select().from(billingPrices).where(eq(billingPrices.status, "active"));
    return rows.map((r) => ({ key: `${r.planKey}_${r.interval}`, priceId: r.stripePriceId, type: "subscription" }));
  },
});

await billing.getPlan("pro_month");
await billing.listPlans();
billing.setPlans(otherSource); // replace the source at runtime
```

The function runs on each call, so cache inside it if the query is expensive. `billing.plan(key)` stays synchronous: it works with an array or a synchronous function and throws for an async one (use `await billing.getPlan(key)`). Keep archived prices in the list while subscriptions still use them, so their webhooks still resolve a `planKey`.

## Checkout

```typescript
const session = await billing.checkoutPlan("pro_monthly", {
  customerEmail: "user@example.com",
  successUrl: "https://app.acme.com/welcome",
  cancelUrl: "https://app.acme.com/pricing",
  metadata: { accountId: user.id }, // correlate the webhook back to your user
});
// redirect the browser to session.url
```

Or build directly with `billing.checkout({ mode, items, successUrl, ... })` — `mode` is `"subscription"` or `"payment"`; `checkoutPlan` infers it from the plan's `type`.

On Stripe, `metadata` is set on the Checkout Session and copied to the subscription (`subscription_data.metadata`) or, in payment mode, to the payment intent, so `subscription.*` and invoice events resolve the same account as `checkout.completed`.

More options (Stripe):

| Option | Stripe parameter | |
|--------|------------------|---|
| `trialDays` | `subscription_data.trial_period_days` | Free trial length |
| `paymentMethodCollection: "if_required"` | `payment_method_collection` | Start a trial without a card. Pair it with a trial: Stripe asks for a card when the trial ends |
| `trialEndBehavior` | `subscription_data.trial_settings.end_behavior.missing_payment_method` | When a card-less trial ends with no card: `"cancel"` the subscription, `"pause"` it (status `paused`), or `"create_invoice"` anyway |
| `allowPromotionCodes` | `allow_promotion_codes` | Show the promo code field |
| `locale` | `locale` | `"auto"`, `"en"`, `"tr"`, … |
| `clientReferenceId` | `client_reference_id` | Your own reference |

## Catalog

Products, prices and the hosted portal can be managed from your app (an admin screen) instead of the provider dashboard. `billing.catalog` is the adapter's `BillingCatalog`; the Stripe adapter implements all of it. On adapters without a catalog its calls reject with a `BillingError`; check `billing.adapter.catalog` to tell.

```typescript
const product = await billing.catalog.createProduct({ name: "Pro", metadata: { plan: "pro" } });
await billing.catalog.updateProduct(product.id, { name: "Pro", description: "For teams" });

const monthly = await billing.catalog.createPrice({
  productId: product.id,
  currency: "usd",
  unitAmount: 1900,          // minor units
  interval: "month",         // omit for a one-time price
  lookupKey: "pro_month",
  transferLookupKey: true,   // move the lookup key from the price that had it
});

await billing.catalog.archivePrice(oldPriceId);              // existing subscriptions keep it
await billing.catalog.listPrices?.(product.id, { active: true });
await billing.catalog.listProducts?.({ active: true });
```

Prices are immutable at every provider: to change an amount, create a new price and archive the old one. Subscriptions on the old price keep it until you move them (`billing.adapter.updateSubscription(id, { priceId })`).

**Portal.** Stripe's portal only offers plan switching for the products and prices in its configuration. Create one from the same catalog, then pass its id to portal sessions:

```typescript
const { id } = await billing.catalog.configurePortal!({
  products: [{ productId: product.id, priceIds: [monthly.id, yearly.id] }],
  prorationBehavior: "create_prorations",
  returnUrl: "https://app.acme.com/billing",
});
// update it later: configurePortal({ id, products: [...] })

await billing.portal(customerId, returnUrl, { configurationId: id });
// or createBillingRouter(billing, { getPortalConfigurationId: () => id })
```

`ConfigurePortalInput`: `products`, `allowSwitch` (default: true when `products` is non-empty), `allowQuantityUpdate` (default true), `prorationBehavior`, `allowCancel` (default true), `cancelMode` (`"at_period_end"` by default), `invoiceHistory` and `paymentMethodUpdate` (default true), `returnUrl`, `headline`, `privacyPolicyUrl`, `termsOfServiceUrl`, `metadata`. A configuration made through the API is never the account default, so pass its id.

**Several apps on one account.** Tag products, prices, coupons and promotion codes with metadata (e.g. `{ app: "stickers" }`) and filter by it: `listProducts({ metadata: { app } })`, `listPrices(productId, { metadata })`, `listCoupons({ metadata })`, `listPromotionCodes({ metadata })`. Stripe's list endpoints can't filter by metadata, so the adapter lists everything and filters (that's fine for a catalog's size).

**Discounts.** A coupon says what's taken off; promotion codes are what customers type at checkout (`allowPromotionCodes: true`) for it:

```typescript
const coupon = await billing.catalog.createCoupon!({
  name: "Launch", percentOff: 20, duration: "repeating", durationInMonths: 3,
  productIds: [product.id], metadata: { app: "stickers" },
});
const promo = await billing.catalog.createPromotionCode!({
  couponId: coupon.id, code: "LAUNCH20", maxRedemptions: 100, firstTimeOnly: true,
});
await billing.catalog.archivePromotionCode!(promo.id); // stop accepting it
await billing.catalog.deleteCoupon!(coupon.id);        // existing redemptions keep their discount
```

`createCoupon` takes exactly one of `percentOff` or `amountOff` + `currency`. To apply a code up front instead of letting customers type it, pass `promotionCodeId` to `checkout`/`checkoutPlan` (not together with `allowPromotionCodes`). Stripe `2025-09-30.clover` changed how a promotion code names its coupon; the adapter sends the shape of your pinned `apiVersion`, and tries both when none is pinned.

**Webhook endpoint.** Set it up from the app, e.g. when an admin pastes the Stripe key:

```typescript
import { STRIPE_WEBHOOK_EVENTS, STRIPE_RECOMMENDED_API_VERSION } from "covara/billing";

const result = await billing.catalog.ensureWebhookEndpoint!({
  url: "https://app.acme.com/api/billing/webhook/test",
  events: [...STRIPE_WEBHOOK_EVENTS],
  apiVersion: STRIPE_RECOMMENDED_API_VERSION,
  metadata: { platform: "acme", mode: "test" },
  knownId: settings.webhookEndpointId,      // what you stored last time
  haveSecret: Boolean(settings.webhookSecret),
});
if (result.secret) await saveWebhook({ id: result.id, secret: result.secret }); // only on "created"
```

It's idempotent: `action` is `"unchanged"`, `"updated"` (url, events, a disabled endpoint, description or metadata fixed in place) or `"created"`. It finds the stored endpoint by `knownId`, else one with the same `url` and every key of `metadata`. Stripe reveals the signing secret only when an endpoint is created, so an endpoint whose secret you don't hold, or whose `apiVersion` differs (Stripe can't change it), is deleted and created again (`replacedId` names the old one; delete runs before create, so a retry never leaves two). Endpoints of other apps on the same account (another url or metadata) aren't touched. It's also exported as `ensureWebhookEndpoint(catalog, input)` for any catalog with the primitives: `getWebhookEndpoint` (null when gone), `listWebhookEndpoints({ metadata })`, `updateWebhookEndpoint(id, { url, events, disabled, description, metadata })`, `deleteWebhookEndpoint` and `createWebhookEndpoint` (returns `{ id, secret, endpoint }`).

`STRIPE_WEBHOOK_EVENTS` lists the events the adapter handles: `checkout.session.completed`, `customer.subscription.created|updated|deleted`, `invoice.paid` and `invoice.payment_failed`. Don't also subscribe to `invoice.payment_succeeded`: it and `invoice.paid` both become `payment.succeeded`, with different event ids, so plan credits would be granted twice.

## Subscriptions & usage

```typescript
const sub = await billing.getSubscription("sub_123");
await billing.cancelSubscription("sub_123", { atPeriodEnd: true });
await billing.adapter.updateSubscription("sub_123", { priceId: "price_higher_tier" });
await billing.reportUsage({ subscriptionItemId: "si_123", quantity: 42, action: "increment" });
```

`BillingSubscription` is normalized: `{ id, customerId, status, priceId?, productId?, quantity?, currentPeriodStart?, currentPeriodEnd?, cancelAtPeriodEnd?, trialEndsAt?, metadata?, livemode?, provider }`, with `status ∈ active|trialing|past_due|canceled|paused|incomplete|expired|unpaid`. `livemode` is set where the provider reports it (Stripe), so one webhook route can refuse events from the wrong mode.

**Payments, invoices and refunds** (Stripe), for an admin's user view:

```typescript
const { payments, nextCursor } = await billing.listPayments(customerId, { limit: 20 }); // newest first
const { invoices } = await billing.listInvoices(customerId, { cursor });
await billing.refund({ paymentId: payments[0].id, amount: 500, reason: "requested_by_customer" });
```

A payment is a Stripe charge (`ch_…`, with `amountRefunded`, `paymentIntentId`, `receiptUrl`); `refund` also takes a PaymentIntent id (`pi_…`), and refunds what's left when `amount` is omitted. On adapters without them, these reject with a `BillingError`.

**Stripe Billing Meters.** Stripe removed usage records in `2025-03-31.basil`; report to a meter instead:

```typescript
await billing.reportUsage({ eventName: "api_calls", customerId: "cus_123", quantity: 42, identifier: requestId });
```

`identifier` makes the meter event idempotent. Without `eventName`, `reportUsage` uses `subscriptionItemId` and the legacy usage records API, as before. On Polar, `eventName` (or `subscriptionItemId`) is the ingested event's name.

:::note Paddle
`reportUsage` and the hosted portal are managed differently on Paddle and throw a clear `BillingError` / are unavailable; usage is driven by Paddle prices.
:::

## Credits ledger

Credits are money-like, so the ledger should live in your database. `createDrizzleCreditsLedger` is the **recommended** ledger: an append-only `billing_credit_entries` journal plus a `billing_credit_balances` row per account, written together in one transaction (an atomic batch on D1). It runs on SQLite (libsql, better-sqlite3, D1) and PostgreSQL (postgres-js, PGlite, Neon).

```typescript
import { createBilling, createDrizzleCreditsLedger } from "covara/billing";
import { migrateInternal } from "covara";

await migrateInternal(db); // creates the billing_* internal tables

const billing = createBilling({
  adapter,
  credits: createDrizzleCreditsLedger({ db }),
});

await billing.credits.grant(accountId, 1000, { reason: "signup-bonus", idempotencyKey: `signup:${accountId}` });
const { ok, balance } = await billing.credits.consume(accountId, 50, {
  reason: "api-call",
  idempotencyKey: requestId,
});
await billing.credits.balance(accountId);
await billing.credits.history(accountId, 50); // newest first
const page = await billing.credits.historyPage(accountId, { limit: 100, cursor }); // full history
```

- **No overdraw.** `consume` returns `{ ok: false, balance }` instead of going below zero, even with many concurrent consumers. Pass `{ allowNegative: true }` to permit it.
- **Idempotency keys.** `grant`, `consume` and `set` accept an `idempotencyKey`, unique per account. Repeating a key with the same operation and amount applies once and returns the original result (`consume` adds `duplicate: true`). Reusing a key for a different operation or amount throws `CreditsIdempotencyConflictError`. A `consume` refused for insufficient balance does not use up its key.
- **Integer amounts.** Amounts must be non-negative safe integers. Store fractional units (cents, milli-credits) as integers.
- **Full history.** Every entry is kept. Page through it with `historyPage(account, { limit, cursor })` (the cursor is opaque).
- **Custom tables.** For your own table names or columns, pass `schema: defineInternalSchema({ creditEntries, creditBalances })`. See [Internal tables](../auth/internal-tables.md#billing_credit_entries).

:::caution The KV ledger is not durable
`createCreditsLedger(kv?)` is the default when you pass no `credits`, kept for back-compat. KV, especially Redis with an eviction policy, is **not a system of record**: balances can be evicted, history is capped at the 1000 most recent entries, and idempotency keys expire after 30 days (`idempotencyTtlMs`). It has the same API and idempotency keys, and its `consume` is atomic (debit, then refund if the balance went negative), but a refused consume can briefly report a lower balance while other consumers are in flight. Use it for development or non-critical quotas only.
:::

## Webhooks

```typescript
const event = await billing.handleWebhook(rawBody, headers);
```

`handleWebhook` verifies the provider signature (when `webhookSecret` is set), **de-duplicates** retried deliveries by event id (via [KV](./kv.md), or the `dedupe` store below), resolves the matched `planKey`/`creditsToGrant`, and on `payment.succeeded` **auto-grants** the plan's credits to the resolved account (from `metadata.accountId`/`userId`, else the customer id). It then calls your `onEvent` and finally records `subscription.*` state in the local [subscription store](#reconciliation). Normalized `BillingEvent.type`: `checkout.completed | subscription.created | subscription.updated | subscription.canceled | payment.succeeded | payment.failed | unknown`. `event.subscriptionId` is set whenever the payload names a subscription, including a checkout session whose `subscription` isn't expanded and an invoice; `event.livemode` comes from the provider (Stripe).

Failure handling:

- An event is marked as seen **only after every side effect succeeded**. If the credit grant, `onEvent`, or the state write throws, the claim is released and `webhookHandler()` answers **500**, so the provider retries and the retry is processed.
- While a delivery is being processed, a concurrent duplicate gets **409** (`handleWebhook` throws `BillingWebhookInFlightError`), so the provider retries later instead of hooks running twice. A crashed handler's claim lapses after `webhookLeaseMs` (default 5 minutes).
- A bad signature gets **400** (`BillingWebhookSignatureError`).
- Auto-grants pass `billing:<provider>:<event id>` as the ledger idempotency key, so a redelivery never double-grants, even after the 24h dedupe window or if the KV lost the dedupe record.

**Dedupe without a KV.** With no global KV, deliveries aren't de-duplicated by default. Pass a durable store on the `covara_billing_events` [internal table](../auth/internal-tables.md#covara_billing_events):

```typescript
import { createBilling, createDrizzleEventDedupeStore } from "covara/billing";

const billing = createBilling({ adapter, dedupe: createDrizzleEventDedupeStore({ db }) });
```

It keeps processed event ids for 7 days (`webhookDedupeTtlMs`; Stripe retries for up to 3) and deletes lapsed rows at most once an hour. `dedupe` takes any `BillingEventDedupeStore` (`claim`, `complete`, `release`), or `false` to turn dedupe off even with a KV.

A retry after a partial failure can run `onEvent` again, so make `onEvent` idempotent (key side effects on `event.id`).

Disable auto-granting with `autoGrantCredits: false`, or customize account resolution with `resolveAccount: (event) => string`.

## Reconciliation

Webhooks can be missed or fail for good. Reconciliation fetches subscription state from the provider, compares it with the locally stored state, and sends any difference through **the same pipeline a webhook uses**. Your `onEvent` receives an ordinary `subscription.created | subscription.updated | subscription.canceled` event with `source: "reconcile"`.

```typescript
import { createBilling, createDrizzleCreditsLedger, createDrizzleSubscriptionStore } from "covara/billing";

const billing = createBilling({
  adapter,
  credits: createDrizzleCreditsLedger({ db }),
  subscriptions: createDrizzleSubscriptionStore({ db }), // default: KV-backed when a global KV exists
  onEvent: async (event) => { /* provision / deprovision */ },
});

const report = await billing.reconcile({ customerId: "cus_123" });
const all = await billing.reconcileAll({ concurrency: 2 });
// { dryRun, customersChecked, subscriptionsChecked, drift: [...], fixed, errors: [...], aborted? }
```

Each `drift` entry has a `kind`, the `changes` (field names), the `eventType` it was applied as, the `local`/`remote` snapshots, and an `outcome` (`applied`, `already_applied`, `skipped_concurrent_update`, `failed`, or `dry_run`):

| Drift | Applied as |
|---|---|
| `missing_locally`: the provider has it, it was never stored | `subscription.created` (or `.canceled` if it is already terminal) |
| `changed`: status, price, product, quantity, period, trial, cancel flag, or customer differ | `subscription.updated` (or `.canceled` when it became canceled/expired) |
| `missing_at_provider`: stored locally, the provider returns 404 | `subscription.canceled` with `status: "canceled"` |

Rules:

- **The provider wins.** When local state is "ahead" (for example, canceled locally but still active at the provider), the provider's state is applied.
- **Errors are never deletions.** A list or get call that still fails after retries is reported in `errors`, and that customer or subscription is left untouched. Only a 404 from `getSubscription` counts as deleted.
- **Rate limits.** 429 and 5xx responses are retried with exponential backoff (`retry: { attempts, baseDelayMs, maxDelayMs }`, default 4 attempts starting at 1s). `concurrency` defaults to 1.
- **Pagination.** All four adapters follow provider pagination in `listSubscriptions(customerId)` and implement `listAllSubscriptions({ cursor })`. `reconcileAll` walks that full listing and also re-checks every customer known locally. If the full listing fails, it falls back to listing customer by customer.
- **Idempotent.** A synthesized event gets a deterministic id from the local and remote state, so concurrent reconcile runs fire each hook once. If a drift's hook throws, the drift is reported as `failed` and its state is not written, so the next run retries it.
- **Webhooks mid-run.** If a webhook updates a subscription after reconcile read it, the drift is reported as `skipped_concurrent_update` and left for the next run. An older provider snapshot never overwrites newer webhook state.
- `dryRun: true` reports drift without firing hooks or writing state. Pass a `signal` to stop between customers.

### Scheduling reconciliation

```typescript
import { createBillingReconcileTask } from "covara/billing";

const reconcileTask = createBillingReconcileTask({ billing, cron: "*/15 * * * *" }); // or { interval: 900_000 }
registry.register(reconcileTask.task);
await reconcileTask.schedule(scheduler); // scheduler.scheduleRecurring(task, {}, recurring)
```

The task is named `covara:billing:reconcile` and runs with `maxConcurrency: 1` and no retries. It calls `reconcileAll` with the worker's abort signal and returns a JSON summary (`customersChecked`, `driftFound`, `fixed`, `errors`, …). See [Background tasks](./tasks.md).

## Server router

```typescript
import { createBillingRouter } from "covara/billing";
import { getUser } from "covara";

app.route("/api/billing", createBillingRouter(billing, {
  getAccount: (c) => getUser(c)?.id,
  getCustomerId: (c) => getUser(c)?.billingCustomerId,
  getCustomerEmail: (c) => getUser(c)?.email,
  authorizeReconcile: (c) => getUser(c)?.role === "admin", // optional: mounts POST /reconcile
}));
```

Endpoints (non-webhook routes require an authenticated user):

- `POST /checkout` → `{ id, url }`
- `GET /subscription` → `{ subscriptions }`
- `POST /portal` → `{ url }`
- `GET /credits` → `{ balance }`
- `POST /webhook` → signature-verified, idempotent (200 ok / 400 bad signature / 409 already in flight / 500 handler failed)
- `POST /reconcile` → `{ customerId?, dryRun? }` → reconcile report. Only mounted when `authorizeReconcile` is set; 403 when it denies the caller

## Client & React

```typescript
import { getOrCreateClient } from "covara/client";
import { useCredits, useSubscription, useCheckout } from "covara/client/react";

const client = getOrCreateClient({ baseUrl: location.origin, billing: { basePath: "/api/billing" } });
await client.billing.redirectToCheckout({ plan: "pro_monthly", successUrl: location.origin + "/welcome" });
```

```tsx
const { balance, refresh } = useCredits();
const { activeSubscription } = useSubscription();
const { redirectToCheckout, loading } = useCheckout();
```

See [Client billing hooks](../client/billing.md).

## End-to-end flow

1. Define `plans` (with `credits`) and `createBilling`.
2. Mount `createBillingRouter`; point the provider's webhook at `/api/billing/webhook`.
3. Client calls `redirectToCheckout({ plan })` → hosted checkout.
4. Provider fires `payment.succeeded` → router verifies + dedupes + grants `plan.credits` (idempotently, keyed on the event id).
5. App consumes credits via `billing.credits.consume(accountId, n, { idempotencyKey })`.
6. A scheduled `createBillingReconcileTask` repairs any subscription state a missed webhook left wrong.

Webhook de-duplication and the default KV ledger/subscription store require a configured global [KV](./kv.md); with `createDrizzleCreditsLedger` + `createDrizzleSubscriptionStore`, credits and subscription state live in your database. For side effects beyond credit granting (emails, provisioning), handle them in `onEvent` and offload to a [background task](./tasks.md).

## Related

- [Client billing hooks](../client/billing.md) · [KV store](./kv.md) · [Background tasks](./tasks.md) · [Internal tables](../auth/internal-tables.md)
- [Billing contract](../contracts/billing.md)
