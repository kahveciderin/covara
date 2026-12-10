import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import { drizzle as drizzleBetterSqlite } from "drizzle-orm/better-sqlite3";
import { sqliteTable, text, integer } from "drizzle-orm/sqlite-core";
import { PGlite } from "@electric-sql/pglite";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { migrateInternal } from "@/db/migrate";
import { defineInternalSchema } from "@/db/internal-schema";
import {
  createBilling,
  createDrizzleEventDedupeStore,
  createStripeAdapter,
  STRIPE_RECOMMENDED_API_VERSION,
  STRIPE_TESTED_API_VERSIONS,
  type BillingAdapter,
  type BillingEvent,
  type BillingEventDedupeStore,
  type BillingPlan,
} from "@/billing";

interface FetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
}

const calls: FetchCall[] = [];
let nextResponses: Array<{ status: number; body: unknown }> = [];

const mockFetch = vi.fn(async (url: string, init: RequestInit) => {
  calls.push({
    url,
    method: (init.method ?? "GET").toUpperCase(),
    headers: (init.headers as Record<string, string>) ?? {},
    body: init.body as string | undefined,
  });
  const next = nextResponses.shift() ?? { status: 200, body: {} };
  return {
    ok: next.status >= 200 && next.status < 300,
    status: next.status,
    text: async () => JSON.stringify(next.body),
  } as Response;
});

const queue = (body: unknown, status = 200): void => {
  nextResponses.push({ status, body });
};

const form = (body: string | undefined): Record<string, string> => {
  const out: Record<string, string> = {};
  if (!body) return out;
  for (const pair of body.split("&")) {
    const [k, v] = pair.split("=");
    out[decodeURIComponent(k)] = decodeURIComponent(v ?? "");
  }
  return out;
};

const adapter = createStripeAdapter({ apiKey: "sk_test_123" });

beforeEach(() => {
  calls.length = 0;
  nextResponses = [];
  vi.stubGlobal("fetch", mockFetch);
});
afterEach(() => {
  vi.unstubAllGlobals();
  mockFetch.mockClear();
});

describe("Stripe catalog (G1)", () => {
  it("creates and updates a product", async () => {
    queue({ id: "prod_1", name: "Pro", description: null, active: true, metadata: { plan: "pro" }, livemode: false });
    const product = await adapter.catalog!.createProduct({ name: "Pro", metadata: { plan: "pro" } });
    expect(product).toEqual({ id: "prod_1", name: "Pro", description: undefined, active: true, metadata: { plan: "pro" }, livemode: false });
    expect(calls[0].url).toBe("https://api.stripe.com/v1/products");
    expect(form(calls[0].body)).toEqual({ name: "Pro", "metadata[plan]": "pro" });

    queue({ id: "prod_1", name: "Pro+", active: false });
    await adapter.catalog!.updateProduct("prod_1", { name: "Pro+", active: false, description: "" });
    expect(calls[1].url).toBe("https://api.stripe.com/v1/products/prod_1");
    expect(form(calls[1].body)).toEqual({ name: "Pro+", description: "", active: "false" });
  });

  it("creates recurring and one-time prices, archives, and lists across pages", async () => {
    queue({ id: "price_m", product: "prod_1", active: true, currency: "usd", unit_amount: 1900, recurring: { interval: "month", interval_count: 1 }, lookup_key: "pro_m" });
    const price = await adapter.catalog!.createPrice({
      productId: "prod_1",
      currency: "USD",
      unitAmount: 1900,
      interval: "month",
      lookupKey: "pro_m",
      transferLookupKey: true,
      metadata: { tier: 2 },
    });
    expect(price).toMatchObject({ id: "price_m", productId: "prod_1", unitAmount: 1900, currency: "usd", interval: "month", intervalCount: 1, lookupKey: "pro_m" });
    expect(form(calls[0].body)).toEqual({
      product: "prod_1",
      currency: "usd",
      unit_amount: "1900",
      "recurring[interval]": "month",
      lookup_key: "pro_m",
      transfer_lookup_key: "true",
      "metadata[tier]": "2",
    });

    queue({ id: "price_once", product: { id: "prod_1" }, active: true, currency: "usd", unit_amount: 500, recurring: null });
    const once = await adapter.catalog!.createPrice({ productId: "prod_1", currency: "usd", unitAmount: 500 });
    expect(once.interval).toBeUndefined();
    expect(once.productId).toBe("prod_1");
    expect(form(calls[1].body)["recurring[interval]"]).toBeUndefined();

    queue({ id: "price_m", active: false });
    await adapter.catalog!.archivePrice("price_m");
    expect(calls[2].url).toBe("https://api.stripe.com/v1/prices/price_m");
    expect(form(calls[2].body)).toEqual({ active: "false" });

    queue({ data: [{ id: "price_a", product: "prod_1", active: true, currency: "usd", unit_amount: 1 }], has_more: true });
    queue({ data: [{ id: "price_b", product: "prod_1", active: true, currency: "usd", unit_amount: 2 }], has_more: false });
    const prices = await adapter.catalog!.listPrices!("prod_1", { active: true });
    expect(prices.map((p) => p.id)).toEqual(["price_a", "price_b"]);
    expect(calls[3].url).toBe("https://api.stripe.com/v1/prices?product=prod_1&active=true&limit=100");
    expect(calls[4].url).toBe("https://api.stripe.com/v1/prices?product=prod_1&active=true&limit=100&starting_after=price_a");

    queue({ data: [{ id: "prod_1", name: "Pro", active: true }], has_more: false });
    const products = await adapter.catalog!.listProducts!();
    expect(products[0].name).toBe("Pro");
    expect(calls[5].url).toBe("https://api.stripe.com/v1/products?limit=100");
  });

  it("configures the portal with switchable products and passes the configuration to a session", async () => {
    queue({ id: "bpc_1" });
    const config = await adapter.catalog!.configurePortal!({
      products: [{ productId: "prod_1", priceIds: ["price_m", "price_y"] }],
      prorationBehavior: "create_prorations",
      returnUrl: "https://app.test/billing",
      headline: "Acme",
    });
    expect(config).toEqual({ id: "bpc_1" });
    expect(calls[0].url).toBe("https://api.stripe.com/v1/billing_portal/configurations");
    expect(form(calls[0].body)).toEqual({
      "features[invoice_history][enabled]": "true",
      "features[payment_method_update][enabled]": "true",
      "features[subscription_cancel][enabled]": "true",
      "features[subscription_cancel][mode]": "at_period_end",
      "features[subscription_update][enabled]": "true",
      "features[subscription_update][default_allowed_updates][0]": "price",
      "features[subscription_update][default_allowed_updates][1]": "quantity",
      "features[subscription_update][products][0][product]": "prod_1",
      "features[subscription_update][products][0][prices][0]": "price_m",
      "features[subscription_update][products][0][prices][1]": "price_y",
      "features[subscription_update][proration_behavior]": "create_prorations",
      "business_profile[headline]": "Acme",
      default_return_url: "https://app.test/billing",
    });

    queue({ id: "bpc_1" });
    await adapter.catalog!.configurePortal!({ id: "bpc_1", allowCancel: false });
    expect(calls[1].url).toBe("https://api.stripe.com/v1/billing_portal/configurations/bpc_1");
    expect(form(calls[1].body)["features[subscription_update][enabled]"]).toBe("false");
    expect(form(calls[1].body)["features[subscription_cancel][mode]"]).toBeUndefined();

    queue({ url: "https://billing.stripe.com/s" });
    await adapter.createPortalSession!("cus_1", "https://app.test", { configurationId: "bpc_1" });
    expect(form(calls[2].body)).toEqual({ customer: "cus_1", return_url: "https://app.test", configuration: "bpc_1" });
  });

  it("creates a webhook endpoint and returns its secret", async () => {
    queue({ id: "we_1", secret: "whsec_abc" });
    const endpoint = await adapter.catalog!.createWebhookEndpoint!({
      url: "https://app.test/api/billing/webhook",
      events: ["checkout.session.completed", "customer.subscription.updated"],
      apiVersion: STRIPE_RECOMMENDED_API_VERSION,
    });
    expect(endpoint).toMatchObject({ id: "we_1", secret: "whsec_abc" });
    expect(form(calls[0].body)).toEqual({
      url: "https://app.test/api/billing/webhook",
      "enabled_events[0]": "checkout.session.completed",
      "enabled_events[1]": "customer.subscription.updated",
      api_version: "2025-03-31.basil",
    });
  });

  it("honours baseUrl (stripe-mock) and the pinned apiVersion", async () => {
    const local = createStripeAdapter({ apiKey: "sk_test_x", baseUrl: "http://localhost:12111/v1/", apiVersion: "2025-02-24.acacia" });
    queue({ id: "prod_9", name: "X", active: true });
    await local.catalog!.createProduct({ name: "X" });
    expect(calls[0].url).toBe("http://localhost:12111/v1/products");
    expect(calls[0].headers["Stripe-Version"]).toBe("2025-02-24.acacia");
    expect(STRIPE_TESTED_API_VERSIONS).toContain("2025-02-24.acacia");
    expect(STRIPE_TESTED_API_VERSIONS).toContain(STRIPE_RECOMMENDED_API_VERSION);
  });
});

describe("Stripe checkout (G3, G5)", () => {
  it("copies metadata to the subscription and sends the new options", async () => {
    queue({ id: "cs_1", url: "https://checkout.stripe.com/c" });
    await adapter.createCheckout({
      mode: "subscription",
      items: [{ priceId: "price_m" }],
      successUrl: "https://app.test/ok",
      metadata: { accountId: "org:1" },
      trialDays: 14,
      paymentMethodCollection: "if_required",
      allowPromotionCodes: true,
      locale: "auto",
      clientReferenceId: "org:1",
    });
    const body = form(calls[0].body);
    expect(body["metadata[accountId]"]).toBe("org:1");
    expect(body["subscription_data[metadata][accountId]"]).toBe("org:1");
    expect(body["subscription_data[trial_period_days]"]).toBe("14");
    expect(body.payment_method_collection).toBe("if_required");
    expect(body.allow_promotion_codes).toBe("true");
    expect(body.locale).toBe("auto");
    expect(body.client_reference_id).toBe("org:1");
  });

  it("copies metadata to the payment intent in payment mode and sends nothing extra by default", async () => {
    queue({ id: "cs_2", url: "u" });
    await adapter.createCheckout({ mode: "payment", items: [{ priceId: "p" }], successUrl: "s", metadata: { accountId: "a" } });
    const body = form(calls[0].body);
    expect(body["payment_intent_data[metadata][accountId]"]).toBe("a");
    expect(Object.keys(body).some((k) => k.startsWith("subscription_data"))).toBe(false);

    queue({ id: "cs_3", url: "u" });
    await adapter.createCheckout({ mode: "subscription", items: [{ priceId: "p" }], successUrl: "s" });
    expect(Object.keys(form(calls[1].body)).sort()).toEqual(["line_items[0][price]", "line_items[0][quantity]", "mode", "success_url"]);
  });
});

const acaciaSubscription = {
  id: "sub_1",
  object: "subscription",
  customer: "cus_1",
  status: "active",
  livemode: false,
  current_period_start: 1_700_000_000,
  current_period_end: 1_702_592_000,
  metadata: { accountId: "org:1" },
  items: { data: [{ id: "si_1", quantity: 1, price: { id: "price_m", product: "prod_1" } }] },
};

const basilSubscription = {
  id: "sub_1",
  object: "subscription",
  customer: "cus_1",
  status: "trialing",
  livemode: true,
  metadata: { accountId: "org:1" },
  items: {
    data: [
      {
        id: "si_1",
        quantity: 1,
        current_period_start: 1_700_000_000,
        current_period_end: 1_702_592_000,
        price: { id: "price_m", product: "prod_1" },
      },
    ],
  },
};

const parse = (event: unknown): BillingEvent => adapter.parseWebhookEvent(JSON.stringify(event), {})!;

describe("Stripe API versions (G4)", () => {
  it("reads the period from the subscription on acacia and from the items on basil", () => {
    for (const sub of [acaciaSubscription, basilSubscription]) {
      const event = parse({ id: "evt_1", type: "customer.subscription.updated", livemode: sub.livemode, data: { object: sub } });
      expect(event.subscription!.currentPeriodStart).toEqual(new Date(1_700_000_000 * 1000));
      expect(event.subscription!.currentPeriodEnd).toEqual(new Date(1_702_592_000 * 1000));
      expect(event.subscription!.livemode).toBe(sub.livemode);
      expect(event.livemode).toBe(sub.livemode);
      expect(event.subscriptionId).toBe("sub_1");
    }
  });

  it("prefers the subscription's own period when both are present (pinned acacia)", () => {
    const both = {
      ...acaciaSubscription,
      items: { data: [{ ...basilSubscription.items.data[0], current_period_end: 1 }] },
    };
    const event = parse({ id: "evt_1", type: "customer.subscription.updated", data: { object: both } });
    expect(event.subscription!.currentPeriodEnd).toEqual(new Date(1_702_592_000 * 1000));
  });

  it("finds the invoice's subscription and price on acacia and basil", () => {
    const acacia = parse({
      id: "evt_a",
      type: "invoice.paid",
      data: {
        object: {
          customer: "cus_1",
          amount_paid: 1900,
          currency: "usd",
          subscription: "sub_1",
          subscription_details: { metadata: { accountId: "org:1" } },
          metadata: {},
          lines: { data: [{ price: { id: "price_m" } }] },
        },
      },
    });
    const basil = parse({
      id: "evt_b",
      type: "invoice.paid",
      livemode: false,
      data: {
        object: {
          customer: "cus_1",
          amount_paid: 1900,
          currency: "usd",
          livemode: false,
          parent: { subscription_details: { subscription: "sub_1", metadata: { accountId: "org:1" } } },
          lines: {
            data: [
              {
                pricing: { price_details: { price: "price_m", product: "prod_1" } },
                parent: { subscription_item_details: { subscription: "sub_1" } },
              },
            ],
          },
        },
      },
    });
    for (const event of [acacia, basil]) {
      expect(event.type).toBe("payment.succeeded");
      expect(event.subscriptionId).toBe("sub_1");
      expect(event.subscription).toMatchObject({ id: "sub_1", priceId: "price_m", customerId: "cus_1" });
      expect(event.metadata).toEqual({ accountId: "org:1" });
    }
  });

  it("keeps an invoice's own metadata over the subscription's", () => {
    const event = parse({
      id: "evt_c",
      type: "invoice.paid",
      data: { object: { customer: "cus_1", subscription: "sub_1", metadata: { accountId: "own" }, subscription_details: { metadata: { accountId: "sub" } } } },
    });
    expect(event.metadata).toEqual({ accountId: "own" });
  });

  it("carries subscriptionId on checkout.session.completed when the subscription isn't expanded", () => {
    const event = parse({
      id: "evt_d",
      type: "checkout.session.completed",
      livemode: true,
      data: { object: { id: "cs_1", customer: "cus_1", subscription: "sub_9", metadata: { accountId: "org:1" } } },
    });
    expect(event.subscriptionId).toBe("sub_9");
    expect(event.subscription).toBeUndefined();
    expect(event.livemode).toBe(true);
  });

  it("reports usage to Billing Meters, and keeps usage_records for subscription items", async () => {
    await adapter.reportUsage({ eventName: "events", customerId: "cus_1", quantity: 42, identifier: "u-1", timestamp: new Date(1_700_000_000_000) });
    expect(calls[0].url).toBe("https://api.stripe.com/v1/billing/meter_events");
    expect(form(calls[0].body)).toEqual({
      event_name: "events",
      "payload[stripe_customer_id]": "cus_1",
      "payload[value]": "42",
      identifier: "u-1",
      timestamp: "1700000000",
    });

    await adapter.reportUsage({ subscriptionItemId: "si_1", quantity: 3 });
    expect(calls[1].url).toBe("https://api.stripe.com/v1/subscription_items/si_1/usage_records");

    await expect(adapter.reportUsage({ eventName: "events", quantity: 1 })).rejects.toThrow(/customerId/);
    await expect(adapter.reportUsage({ quantity: 1 })).rejects.toThrow(/eventName/);
  });
});

const stubAdapter = (events: BillingEvent[] = []): BillingAdapter & { checkouts: unknown[] } => {
  const checkouts: unknown[] = [];
  return {
    provider: "polar",
    checkouts,
    async createCustomer(input) {
      return { id: "c", email: input.email, provider: "polar" };
    },
    async getCustomer() {
      return null;
    },
    async createCheckout(input) {
      checkouts.push(input);
      return { id: "co", url: `https://pay/${input.items[0].priceId}`, provider: "polar" };
    },
    async getSubscription() {
      return null;
    },
    async listSubscriptions() {
      return [];
    },
    async cancelSubscription() {
      throw new Error("no");
    },
    async updateSubscription() {
      throw new Error("no");
    },
    async reportUsage() {},
    verifyWebhook: () => true,
    parseWebhookEvent: () => events.shift() ?? null,
  };
};

describe("Plans from a source (G2)", () => {
  it("reads an async source on every checkout and webhook", async () => {
    let plans: BillingPlan[] = [{ key: "pro", priceId: "price_1" }];
    const source = vi.fn(async () => plans);
    const seen: BillingEvent[] = [];
    const events: BillingEvent[] = [
      { id: "e1", type: "subscription.updated", provider: "polar", subscription: { id: "s", customerId: "c", status: "active", priceId: "price_2", provider: "polar" }, raw: {} },
    ];
    const billing = createBilling({ adapter: stubAdapter(events), plans: source, subscriptions: false, dedupe: false, onEvent: (e) => void seen.push(e) });

    expect((await billing.checkoutPlan("pro", { successUrl: "s" })).url).toBe("https://pay/price_1");
    plans = [{ key: "pro", priceId: "price_2" }];
    expect((await billing.checkoutPlan("pro", { successUrl: "s" })).url).toBe("https://pay/price_2");
    expect(await billing.getPlan("pro")).toEqual({ key: "pro", priceId: "price_2" });
    expect(await billing.listPlans()).toHaveLength(1);
    await billing.handleWebhook("{}", {});
    expect(seen[0].planKey).toBe("pro");
    expect(() => billing.plan("pro")).toThrow(/getPlan/);
    await expect(billing.checkoutPlan("nope", { successUrl: "s" })).rejects.toThrow(/Unknown billing plan/);
  });

  it("keeps plan() sync for arrays and sync functions, and setPlans swaps the source", async () => {
    const billing = createBilling({ adapter: stubAdapter(), plans: [{ key: "a", priceId: "p_a" }], subscriptions: false });
    expect(billing.plan("a")?.priceId).toBe("p_a");
    billing.setPlans(() => [{ key: "b", priceId: "p_b" }]);
    expect(billing.plan("a")).toBeUndefined();
    expect(billing.plan("b")?.priceId).toBe("p_b");
  });

  it("exposes the adapter catalog, and rejects clearly when there is none", async () => {
    const stripeBilling = createBilling({ adapter, subscriptions: false });
    expect(stripeBilling.catalog).toBe(adapter.catalog);
    const polarBilling = createBilling({ adapter: stubAdapter(), subscriptions: false });
    await expect(polarBilling.catalog.createProduct({ name: "x" })).rejects.toThrow(/no catalog API/);
  });
});

describe("Durable webhook dedupe without a KV (G5)", () => {
  const backends: Array<{ name: string; make: () => Promise<{ store: BillingEventDedupeStore & { prune(): Promise<void> }; teardown(): Promise<void> }> }> = [
    {
      name: "sqlite",
      make: async () => {
        const db = drizzleBetterSqlite(new Database(":memory:"));
        await migrateInternal(db);
        return { store: createDrizzleEventDedupeStore({ db }), teardown: async () => {} };
      },
    },
    {
      name: "pglite",
      make: async () => {
        const pglite = new PGlite();
        const db = drizzlePglite(pglite);
        await migrateInternal(db);
        return { store: createDrizzleEventDedupeStore({ db }), teardown: () => pglite.close() };
      },
    },
  ];

  for (const backend of backends) {
    it(`claims once, blocks duplicates in flight, remembers done, and frees released or lapsed claims (${backend.name})`, async () => {
      const { store, teardown } = await backend.make();
      try {
        const first = await store.claim("evt_1", 60_000);
        expect(first.state).toBe("claimed");
        expect((await store.claim("evt_1", 60_000)).state).toBe("in_flight");
        await store.complete("evt_1", (first as { token: string }).token, 60_000);
        expect((await store.claim("evt_1", 60_000)).state).toBe("done");

        const second = await store.claim("evt_2", 60_000);
        await store.release("evt_2", (second as { token: string }).token);
        expect((await store.claim("evt_2", 60_000)).state).toBe("claimed");

        const lapsed = await store.claim("evt_3", 1);
        expect(lapsed.state).toBe("claimed");
        await new Promise((r) => setTimeout(r, 10));
        const retaken = await store.claim("evt_3", 60_000);
        expect(retaken.state).toBe("claimed");
        // The crashed holder's late completion must not mark the retry done.
        await store.complete("evt_3", (lapsed as { token: string }).token, 60_000);
        expect((await store.claim("evt_3", 60_000)).state).toBe("in_flight");

        await store.prune();
        expect((await store.claim("evt_1", 60_000)).state).toBe("done");
      } finally {
        await teardown();
      }
    });
  }

  it("dedupes webhook deliveries through the facade", async () => {
    const db = drizzleBetterSqlite(new Database(":memory:"));
    await migrateInternal(db);
    const event = (): BillingEvent => ({ id: "evt_dup", type: "payment.succeeded", provider: "polar", raw: {} });
    const onEvent = vi.fn();
    const billing = createBilling({
      adapter: stubAdapter([event(), event()]),
      subscriptions: false,
      dedupe: createDrizzleEventDedupeStore({ db }),
      onEvent,
    });
    await billing.handleWebhook("{}", {});
    await billing.handleWebhook("{}", {});
    expect(onEvent).toHaveBeenCalledTimes(1);
  });

  it("accepts a renamed table through defineInternalSchema({ billingEvents })", async () => {
    const mine = sqliteTable("app_billing_events", {
      eventId: text("event_id").primaryKey(),
      state: text("state").notNull(),
      expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    });
    const schema = defineInternalSchema({ billingEvents: { table: mine, fieldMap: { id: mine.eventId } } });
    const sqlite = new Database(":memory:");
    sqlite.exec("CREATE TABLE app_billing_events (event_id TEXT PRIMARY KEY, state TEXT NOT NULL, expires_at INTEGER NOT NULL)");
    const store = createDrizzleEventDedupeStore({ db: drizzleBetterSqlite(sqlite), schema });
    const claim = await store.claim("evt_x", 60_000);
    expect(claim.state).toBe("claimed");
    expect(sqlite.prepare("SELECT event_id FROM app_billing_events").all()).toEqual([{ event_id: "evt_x" }]);
  });
});

describe("Stripe payments, invoices and refunds", () => {
  it("lists a customer's charges and invoices one page at a time", async () => {
    queue({
      data: [
        { id: "ch_1", customer: "cus_1", amount: 1900, amount_refunded: 500, currency: "usd", status: "succeeded", refunded: false, created: 1_700_000_000, payment_intent: "pi_1", receipt_url: "https://r", livemode: false },
      ],
      has_more: true,
    });
    const page = await adapter.listPayments!("cus_1", { limit: 1 });
    expect(page.nextCursor).toBe("ch_1");
    expect(page.payments[0]).toMatchObject({ id: "ch_1", customerId: "cus_1", amount: 1900, amountRefunded: 500, status: "succeeded", paymentIntentId: "pi_1", receiptUrl: "https://r" });
    expect(page.payments[0].createdAt).toEqual(new Date(1_700_000_000_000));
    expect(calls[0].url).toBe("https://api.stripe.com/v1/charges?customer=cus_1&limit=1");

    queue({
      data: [
        { id: "in_1", customer: "cus_1", number: "A-1", status: "paid", amount_due: 1900, amount_paid: 1900, currency: "usd", created: 1_700_000_000, parent: { subscription_details: { subscription: "sub_1" } }, hosted_invoice_url: "https://h", invoice_pdf: "https://p" },
      ],
      has_more: false,
    });
    const invoices = await adapter.listInvoices!("cus_1", { cursor: "in_0" });
    expect(invoices.nextCursor).toBeUndefined();
    expect(invoices.invoices[0]).toMatchObject({ id: "in_1", number: "A-1", status: "paid", amountPaid: 1900, subscriptionId: "sub_1", hostedUrl: "https://h", pdfUrl: "https://p" });
    expect(calls[1].url).toBe("https://api.stripe.com/v1/invoices?customer=cus_1&limit=100&starting_after=in_0");
  });

  it("refunds a charge or a payment intent, fully or partly", async () => {
    queue({ id: "re_1", charge: "ch_1", amount: 500, currency: "usd", status: "succeeded" });
    const refund = await adapter.refund!({ paymentId: "ch_1", amount: 500, reason: "requested_by_customer", metadata: { by: "admin" } });
    expect(refund).toEqual({ id: "re_1", paymentId: "ch_1", amount: 500, currency: "usd", status: "succeeded" });
    expect(form(calls[0].body)).toEqual({ charge: "ch_1", amount: "500", reason: "requested_by_customer", "metadata[by]": "admin" });

    queue({ id: "re_2", charge: "ch_2", amount: 1900, currency: "usd", status: "pending" });
    await adapter.refund!({ paymentId: "pi_2" });
    expect(form(calls[1].body)).toEqual({ payment_intent: "pi_2" });
  });

  it("filters products and prices by app metadata", async () => {
    queue({ data: [{ id: "prod_a", name: "A", active: true, metadata: { app: "stickers" } }, { id: "prod_b", name: "B", active: true, metadata: { app: "menus" } }, { id: "prod_c", name: "C", active: true }], has_more: false });
    const products = await adapter.catalog!.listProducts!({ metadata: { app: "stickers" } });
    expect(products.map((p) => p.id)).toEqual(["prod_a"]);
    queue({ data: [{ id: "price_a", product: "prod_a", active: true, currency: "usd", unit_amount: 1, metadata: { app: "stickers", tier: "pro" } }, { id: "price_b", product: "prod_a", active: true, currency: "usd", unit_amount: 2, metadata: { app: "stickers" } }], has_more: false });
    const prices = await adapter.catalog!.listPrices!("prod_a", { metadata: { app: "stickers", tier: "pro" } });
    expect(prices.map((p) => p.id)).toEqual(["price_a"]);
  });

  it("the facade passes through and rejects clearly without support", async () => {
    queue({ id: "re_3", charge: "ch_3", amount: 1, currency: "usd", status: "succeeded" });
    const billing = createBilling({ adapter, subscriptions: false });
    expect((await billing.refund({ paymentId: "ch_3" })).id).toBe("re_3");
    const polar = createBilling({ adapter: stubAdapter(), subscriptions: false });
    await expect(polar.refund({ paymentId: "x" })).rejects.toThrow(/can't refund/);
    await expect(polar.listPayments("c")).rejects.toThrow(/can't list payments/);
    await expect(polar.listInvoices("c")).rejects.toThrow(/can't list invoices/);
  });
});

describe("Stripe coupons and promotion codes", () => {
  it("creates percent and amount coupons, validates the input, lists by metadata and deletes", async () => {
    queue({ id: "co_1", name: "Launch", percent_off: 20, duration: "repeating", duration_in_months: 3, times_redeemed: 0, valid: true, metadata: { app: "stickers" } });
    const coupon = await adapter.catalog!.createCoupon!({ name: "Launch", percentOff: 20, duration: "repeating", durationInMonths: 3, productIds: ["prod_a"], redeemBy: new Date(1_800_000_000_000), metadata: { app: "stickers" } });
    expect(coupon).toMatchObject({ id: "co_1", percentOff: 20, duration: "repeating", durationInMonths: 3, valid: true });
    expect(form(calls[0].body)).toEqual({
      duration: "repeating",
      name: "Launch",
      percent_off: "20",
      duration_in_months: "3",
      redeem_by: "1800000000",
      "applies_to[products][0]": "prod_a",
      "metadata[app]": "stickers",
    });

    queue({ id: "co_2", amount_off: 500, currency: "usd", duration: "once" });
    await adapter.catalog!.createCoupon!({ amountOff: 500, currency: "USD" });
    expect(form(calls[1].body)).toEqual({ duration: "once", amount_off: "500", currency: "usd" });

    await expect(adapter.catalog!.createCoupon!({ percentOff: 10, amountOff: 5, currency: "usd" })).rejects.toThrow(/exactly one/);
    await expect(adapter.catalog!.createCoupon!({ amountOff: 5 })).rejects.toThrow(/currency/);
    await expect(adapter.catalog!.createCoupon!({})).rejects.toThrow(/exactly one/);

    queue({ data: [{ id: "co_1", duration: "once", metadata: { app: "stickers" } }, { id: "co_3", duration: "once", metadata: { app: "menus" } }], has_more: false });
    expect((await adapter.catalog!.listCoupons!({ metadata: { app: "stickers" } })).map((c) => c.id)).toEqual(["co_1"]);

    queue({ id: "co_1", deleted: true });
    await adapter.catalog!.deleteCoupon!("co_1");
    expect(calls[3]).toMatchObject({ method: "DELETE", url: "https://api.stripe.com/v1/coupons/co_1" });
  });

  it("creates, lists and archives promotion codes, reading either API shape for the coupon", async () => {
    queue({ id: "promo_1", code: "LAUNCH20", coupon: { id: "co_1", duration: "once" }, active: true, max_redemptions: 100, times_redeemed: 0, expires_at: 1_800_000_000 });
    const promo = await adapter.catalog!.createPromotionCode!({
      couponId: "co_1",
      code: "LAUNCH20",
      maxRedemptions: 100,
      expiresAt: new Date(1_800_000_000_000),
      firstTimeOnly: true,
      minimumAmount: 1000,
      minimumAmountCurrency: "USD",
      metadata: { app: "stickers" },
    });
    expect(promo).toMatchObject({ id: "promo_1", code: "LAUNCH20", couponId: "co_1", active: true, maxRedemptions: 100 });
    expect(promo.expiresAt).toEqual(new Date(1_800_000_000_000));
    expect(form(calls[0].body)).toEqual({
      "promotion[type]": "coupon",
      "promotion[coupon]": "co_1",
      code: "LAUNCH20",
      max_redemptions: "100",
      expires_at: "1800000000",
      "restrictions[first_time_transaction]": "true",
      "restrictions[minimum_amount]": "1000",
      "restrictions[minimum_amount_currency]": "usd",
      "metadata[app]": "stickers",
    });

    queue({ data: [{ id: "promo_2", code: "X", promotion: { type: "coupon", coupon: "co_9" }, active: true, metadata: { app: "stickers" } }], has_more: false });
    const codes = await adapter.catalog!.listPromotionCodes!({ active: true, couponId: "co_9", metadata: { app: "stickers" } });
    expect(codes[0].couponId).toBe("co_9");
    expect(calls[1].url).toBe("https://api.stripe.com/v1/promotion_codes?active=true&coupon=co_9&limit=100");

    queue({ id: "promo_1", active: false });
    await adapter.catalog!.archivePromotionCode!("promo_1");
    expect(form(calls[2].body)).toEqual({ active: "false" });
  });

  it("sends the promotion code shape of the pinned API version, or falls back when unpinned", async () => {
    const pinned = (v: string) => createStripeAdapter({ apiKey: "k", apiVersion: v }).catalog!;
    queue({ id: "promo_a", code: "A", coupon: "co_1", active: true });
    await pinned("2025-03-31.basil").createPromotionCode!({ couponId: "co_1" });
    expect(form(calls[0].body)).toEqual({ coupon: "co_1" });
    queue({ id: "promo_b", code: "B", promotion: { type: "coupon", coupon: "co_1" }, active: true });
    await pinned("2025-09-30.clover").createPromotionCode!({ couponId: "co_1" });
    expect(form(calls[1].body)).toEqual({ "promotion[type]": "coupon", "promotion[coupon]": "co_1" });

    queue({ error: { message: "Received unknown parameter: promotion" } }, 400);
    queue({ id: "promo_c", code: "C", coupon: "co_1", active: true });
    const promo = await adapter.catalog!.createPromotionCode!({ couponId: "co_1" });
    expect(promo.couponId).toBe("co_1");
    expect(form(calls[3].body)).toEqual({ coupon: "co_1" });
  });

  it("sets the trial-end behaviour for card-less trials", async () => {
    queue({ id: "cs_t", url: "u" });
    await adapter.createCheckout({
      mode: "subscription",
      items: [{ priceId: "p" }],
      successUrl: "s",
      trialDays: 14,
      paymentMethodCollection: "if_required",
      trialEndBehavior: "cancel",
    });
    const body = form(calls[0].body);
    expect(body["subscription_data[trial_settings][end_behavior][missing_payment_method]"]).toBe("cancel");
    expect(body["subscription_data[trial_period_days]"]).toBe("14");
    expect(body.payment_method_collection).toBe("if_required");
  });

  it("applies a promotion code at checkout", async () => {
    queue({ id: "cs_9", url: "u" });
    await adapter.createCheckout({ mode: "subscription", items: [{ priceId: "p" }], successUrl: "s", promotionCodeId: "promo_1" });
    expect(form(calls[0].body)["discounts[0][promotion_code]"]).toBe("promo_1");
  });
});

describe("Stripe default metadata and account check", () => {
  it("stamps the adapter's metadata on what it creates, per-call metadata winning", async () => {
    const shared = createStripeAdapter({ apiKey: "sk_test_1", metadata: { platform: "gsbs", app: "default" } });
    queue({ id: "prod_1", name: "P", active: true });
    await shared.catalog!.createProduct({ name: "P", metadata: { app: "stickers" } });
    expect(form(calls[0].body)).toEqual({ name: "P", "metadata[platform]": "gsbs", "metadata[app]": "stickers" });

    queue({ id: "cs_1", url: "u" });
    await shared.createCheckout({ mode: "subscription", items: [{ priceId: "p" }], successUrl: "s" });
    const body = form(calls[1].body);
    expect(body["metadata[platform]"]).toBe("gsbs");
    expect(body["subscription_data[metadata][platform]"]).toBe("gsbs");

    queue({ id: "cus_1" });
    await shared.createCustomer({ email: "a@test.invalid" });
    expect(form(calls[2].body)["metadata[platform]"]).toBe("gsbs");
  });

  it("reads the account behind the key, with livemode from the key", async () => {
    queue({ id: "acct_1", email: "o@test.invalid", country: "TR", default_currency: "usd", charges_enabled: true, payouts_enabled: false, details_submitted: true, business_profile: { name: "Acme" } });
    const info = await adapter.getAccount!();
    expect(info).toEqual({ id: "acct_1", livemode: false, name: "Acme", email: "o@test.invalid", country: "TR", defaultCurrency: "usd", chargesEnabled: true, payoutsEnabled: false, detailsSubmitted: true });
    expect(calls[0]).toMatchObject({ method: "GET", url: "https://api.stripe.com/v1/account" });
    queue({ id: "acct_2" });
    expect((await createStripeAdapter({ apiKey: "rk_live_x" }).getAccount!()).livemode).toBe(true);
    queue({ error: { message: "Invalid API Key provided" } }, 401);
    await expect(adapter.getAccount!()).rejects.toMatchObject({ status: 401 });
  });
});
