// Runs every Stripe adapter call against stripe-mock, which rejects parameters
// that aren't in Stripe's OpenAPI spec. Opt-in:
//   docker run --rm -p 12111:12111 stripe/stripe-mock
//   STRIPE_MOCK_URL=http://localhost:12111/v1 npx vitest run tests/billing/stripe-mock.test.ts
import { describe, it, expect } from "vitest";
import { createStripeAdapter, STRIPE_RECOMMENDED_API_VERSION } from "@/billing";

const baseUrl = process.env.STRIPE_MOCK_URL;

describe.skipIf(!baseUrl)("Stripe adapter against stripe-mock", () => {
  const stripe = createStripeAdapter({ apiKey: "sk_test_123", baseUrl, apiVersion: STRIPE_RECOMMENDED_API_VERSION });
  const catalog = stripe.catalog!;

  it("accepts every catalog call", async () => {
    const product = await catalog.createProduct({ name: "Pro", description: "d", metadata: { plan: "pro" } });
    expect(product.id).toMatch(/^prod_/);
    await catalog.updateProduct(product.id, { name: "Pro 2", active: true, metadata: { plan: "pro" } });
    const price = await catalog.createPrice({
      productId: product.id,
      currency: "usd",
      unitAmount: 1900,
      interval: "month",
      intervalCount: 1,
      lookupKey: "pro_m",
      transferLookupKey: true,
      nickname: "Pro monthly",
      metadata: { plan: "pro" },
    });
    expect(price.id).toMatch(/^price_/);
    await catalog.createPrice({ productId: product.id, currency: "usd", unitAmount: 500 });
    await catalog.archivePrice(price.id);
    expect(Array.isArray(await catalog.listPrices!(product.id, { active: true }))).toBe(true);
    expect(Array.isArray(await catalog.listProducts!({ active: true }))).toBe(true);
    const portal = await catalog.configurePortal!({
      products: [{ productId: product.id, priceIds: [price.id] }],
      prorationBehavior: "create_prorations",
      returnUrl: "https://app.test/billing",
      headline: "Acme",
      privacyPolicyUrl: "https://app.test/privacy",
      termsOfServiceUrl: "https://app.test/terms",
      metadata: { v: 1 },
    });
    expect(portal.id).toMatch(/^bpc_/);
    await catalog.configurePortal!({ id: portal.id, allowCancel: false, allowSwitch: false });
    const endpoint = await catalog.createWebhookEndpoint!({
      url: "https://app.test/api/billing/webhook",
      events: ["checkout.session.completed", "customer.subscription.updated"],
      apiVersion: STRIPE_RECOMMENDED_API_VERSION,
      description: "covara",
    });
    expect(endpoint.id).toMatch(/^we_/);
  });

  it("accepts checkout with every option, portal sessions with a configuration, and meter usage", async () => {
    const session = await stripe.createCheckout({
      mode: "subscription",
      items: [{ priceId: "price_123" }],
      successUrl: "https://app.test/ok",
      cancelUrl: "https://app.test/cancel",
      customerEmail: "a@b.c",
      metadata: { accountId: "org:1" },
      trialDays: 14,
      paymentMethodCollection: "if_required",
      trialEndBehavior: "cancel",
      allowPromotionCodes: true,
      locale: "auto",
      clientReferenceId: "org:1",
    });
    expect(session.id).toMatch(/^cs_/);
    await stripe.createCheckout({
      mode: "payment",
      items: [{ priceId: "price_123" }],
      successUrl: "https://app.test/ok",
      metadata: { accountId: "org:1" },
    });
    const portal = await stripe.createPortalSession!("cus_123", "https://app.test", { configurationId: "bpc_123" });
    expect(portal.url).toBeTruthy();
    await stripe.reportUsage({ eventName: "events", customerId: "cus_123", quantity: 5, identifier: "u1", timestamp: new Date() });
  });

  it("accepts refunds, payment and invoice listing, coupons and promotion codes", async () => {
    await stripe.listPayments!("cus_123", { limit: 10 });
    await stripe.listInvoices!("cus_123", { limit: 10 });
    await stripe.refund!({ paymentId: "ch_123", amount: 100, reason: "requested_by_customer", metadata: { by: "admin" } });
    await stripe.refund!({ paymentId: "pi_123" });
    const coupon = await catalog.createCoupon!({ name: "Launch", percentOff: 20, duration: "repeating", durationInMonths: 3, maxRedemptions: 10, redeemBy: new Date(Date.now() + 86_400_000), productIds: ["prod_123"], metadata: { app: "stickers" } });
    await catalog.createCoupon!({ amountOff: 500, currency: "usd", duration: "once" });
    await catalog.listCoupons!({ metadata: { app: "stickers" } });
    await catalog.deleteCoupon!(coupon.id);
    // stripe-mock validates against Stripe's latest API, so create the code
    // without a pinned version (the adapter then sends the current shape).
    const latest = createStripeAdapter({ apiKey: "sk_test_123", baseUrl }).catalog!;
    const promo = await latest.createPromotionCode!({ couponId: "co_123", code: "LAUNCH20", maxRedemptions: 5, expiresAt: new Date(Date.now() + 86_400_000), firstTimeOnly: true, minimumAmount: 1000, minimumAmountCurrency: "usd", metadata: { app: "stickers" } });
    expect(promo.id).toBeTruthy();
    await catalog.listPromotionCodes!({ active: true, couponId: "co_123", code: "LAUNCH20" });
    await catalog.archivePromotionCode!(promo.id);
    await stripe.createCheckout({ mode: "subscription", items: [{ priceId: "price_123" }], successUrl: "https://app.test/ok", promotionCodeId: "promo_123" });
  });

  it("accepts the webhook endpoint primitives", async () => {
    const created = await catalog.createWebhookEndpoint!({ url: "https://app.test/hook", events: ["invoice.paid"], apiVersion: STRIPE_RECOMMENDED_API_VERSION, metadata: { platform: "vedulo" } });
    await catalog.getWebhookEndpoint!(created.id);
    await catalog.listWebhookEndpoints!({ metadata: { platform: "vedulo" } });
    await catalog.updateWebhookEndpoint!(created.id, { url: "https://app.test/hook2", events: ["invoice.paid", "invoice.payment_failed"], disabled: false, description: "d", metadata: { v: "2" } });
    await catalog.deleteWebhookEndpoint!(created.id);
  });
});
