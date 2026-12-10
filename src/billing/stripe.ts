import { createHmac, timingSafeEqual } from "node:crypto";
import {
  BillingAdapter,
  BillingCatalog,
  BillingInterval,
  BillingPrice,
  BillingProduct,
  ConfigurePortalInput,
  CreatePriceInput,
  CreateProductInput,
  CreateWebhookEndpointInput,
  PortalSessionOptions,
  BillingInvoice,
  BillingPayment,
  BillingRefund,
  PageOptions,
  RefundInput,
  BillingAccountInfo,
  CatalogListOptions,
  BillingWebhookEndpoint,
  EnsureWebhookEndpointInput,
  EnsureWebhookEndpointResult,
  UpdateWebhookEndpointInput,
  BillingCoupon,
  BillingPromotionCode,
  CreateCouponInput,
  CreatePromotionCodeInput,
  UpdateProductInput,
  BillingCustomer,
  BillingError,
  BillingEvent,
  BillingEventType,
  BillingSubscription,
  CheckoutSession,
  CreateCheckoutInput,
  CreateCustomerInput,
  PortalSession,
  ReportUsageInput,
  SubscriptionStatus,
  ListSubscriptionsPageOptions,
  SubscriptionPage,
} from "./types";
import { clampPageSize, collectAllPages } from "./pagination";
import { ensureWebhookEndpoint } from "./webhook-endpoints";

export interface StripeAdapterConfig {
  apiKey: string;
  // Sent as `Stripe-Version`. Unset means the account's default version. Pin
  // it (e.g. STRIPE_RECOMMENDED_API_VERSION) so a new account's default can't
  // change response shapes under you; pin the webhook endpoint to the same.
  apiVersion?: string;
  // API base, e.g. "http://localhost:12111/v1" for stripe-mock. Default
  // "https://api.stripe.com/v1".
  baseUrl?: string;
  // Merged into the metadata of everything the adapter creates or updates
  // (customers, checkouts and their subscriptions, products, prices, coupons,
  // promotion codes, refunds, portal configurations, webhook endpoints), e.g.
  // { platform: "gsbs" } when several products share one Stripe account.
  // Per-call metadata wins on the same key.
  metadata?: Record<string, string>;
}

export interface StripeAccountInfo extends BillingAccountInfo {
  // Stripe extras.
  detailsSubmitted?: boolean;
}

// The Stripe API versions the adapter's parsing is tested against. Responses
// and webhook payloads in either shape (pre-basil fields on the subscription
// and invoice, or basil's on subscription items and `invoice.parent`) map to
// the same BillingSubscription/BillingEvent.
export const STRIPE_TESTED_API_VERSIONS = ["2025-02-24.acacia", "2025-03-31.basil"] as const;
export const STRIPE_RECOMMENDED_API_VERSION = "2025-03-31.basil";

const STRIPE_API_BASE = "https://api.stripe.com/v1";
const MAX_SIGNATURE_AGE_SECONDS = 5 * 60;

type FormValue = string | number | boolean | null | undefined | FormObject | FormArray;
interface FormObject {
  [key: string]: FormValue;
}
type FormArray = FormValue[];

const encodeForm = (data: FormObject): string => {
  const params: string[] = [];
  const walk = (prefix: string, value: FormValue): void => {
    if (value === null || value === undefined) return;
    if (Array.isArray(value)) {
      value.forEach((item, index) => walk(`${prefix}[${index}]`, item));
      return;
    }
    if (typeof value === "object") {
      for (const [key, child] of Object.entries(value)) {
        walk(`${prefix}[${key}]`, child as FormValue);
      }
      return;
    }
    params.push(`${encodeURIComponent(prefix)}=${encodeURIComponent(String(value))}`);
  };
  for (const [key, value] of Object.entries(data)) {
    walk(key, value);
  }
  return params.join("&");
};

const metadataToForm = (metadata?: Record<string, unknown>): FormObject | undefined => {
  if (!metadata) return undefined;
  const out: FormObject = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (value === undefined || value === null) continue;
    out[key] = typeof value === "object" ? JSON.stringify(value) : (value as FormValue);
  }
  return out;
};

interface StripeCustomer {
  id: string;
  email?: string | null;
  name?: string | null;
  metadata?: Record<string, string>;
}

interface StripeSubscription {
  id: string;
  customer: string;
  status: string;
  livemode?: boolean;
  cancel_at_period_end?: boolean;
  // Removed from the subscription in 2025-03-31.basil (moved to items).
  current_period_start?: number;
  current_period_end?: number;
  trial_end?: number | null;
  metadata?: Record<string, string>;
  items?: {
    data?: Array<{
      id?: string;
      quantity?: number;
      current_period_start?: number;
      current_period_end?: number;
      price?: { id?: string; product?: string };
    }>;
  };
}

interface StripeProduct {
  id: string;
  name: string;
  description?: string | null;
  active: boolean;
  metadata?: Record<string, string>;
  livemode?: boolean;
}

interface StripePrice {
  id: string;
  product: string | { id: string };
  active: boolean;
  currency: string;
  unit_amount?: number | null;
  recurring?: { interval?: string; interval_count?: number } | null;
  lookup_key?: string | null;
  metadata?: Record<string, string>;
  livemode?: boolean;
}

interface StripeList<T> {
  data?: T[];
  has_more?: boolean;
}

interface StripeInvoice {
  id?: string;
  customer?: string;
  amount_paid?: number;
  amount_due?: number;
  total?: number;
  currency?: string;
  livemode?: boolean;
  // Removed in 2025-03-31.basil: see parent.subscription_details.
  subscription?: string | { id?: string } | null;
  // Pre-basil location of the subscription's metadata snapshot.
  subscription_details?: { metadata?: Record<string, string> | null } | null;
  parent?: {
    subscription_details?: { subscription?: string | { id?: string } | null; metadata?: Record<string, string> | null } | null;
  } | null;
  metadata?: Record<string, string>;
  lines?: {
    data?: Array<{
      // Pre-basil.
      price?: { id?: string; product?: string } | null;
      // basil+.
      pricing?: { price_details?: { price?: string | { id?: string }; product?: string } | null } | null;
      parent?: { subscription_item_details?: { subscription?: string | null } | null } | null;
    }>;
  };
}

interface StripeCheckoutSessionObject {
  id?: string;
  customer?: string;
  subscription?: string | StripeSubscription | null;
  metadata?: Record<string, string>;
  amount_total?: number;
  currency?: string;
  livemode?: boolean;
}

interface StripeCharge {
  id: string;
  customer?: string | { id?: string } | null;
  amount: number;
  amount_refunded?: number;
  currency: string;
  status: string;
  refunded?: boolean;
  created: number;
  description?: string | null;
  payment_intent?: string | { id?: string } | null;
  receipt_url?: string | null;
  metadata?: Record<string, string>;
  livemode?: boolean;
}

interface StripeInvoiceListItem {
  id: string;
  customer?: string | { id?: string } | null;
  number?: string | null;
  status?: string | null;
  amount_due?: number;
  amount_paid?: number;
  currency: string;
  created: number;
  subscription?: string | { id?: string } | null;
  parent?: { subscription_details?: { subscription?: string | { id?: string } | null } | null } | null;
  hosted_invoice_url?: string | null;
  invoice_pdf?: string | null;
  livemode?: boolean;
}

const idOf = (value: string | { id?: string } | null | undefined): string | undefined =>
  typeof value === "string" ? value : (value?.id ?? undefined);

// Stripe's list endpoints can't filter by metadata (only the eventually
// consistent Search API can), so filter the listed page set here.
const matchesMetadata = (
  metadata: Record<string, string> | undefined,
  wanted: Record<string, string> | undefined
): boolean => !wanted || Object.entries(wanted).every(([k, v]) => metadata?.[k] === v);

interface StripeCoupon {
  id: string;
  name?: string | null;
  percent_off?: number | null;
  amount_off?: number | null;
  currency?: string | null;
  duration: "once" | "repeating" | "forever";
  duration_in_months?: number | null;
  max_redemptions?: number | null;
  times_redeemed?: number;
  redeem_by?: number | null;
  valid?: boolean;
  metadata?: Record<string, string>;
}

interface StripePromotionCode {
  id: string;
  code: string;
  // Up to 2025-08-27: the coupon. From 2025-09-30.clover: `promotion.coupon`.
  coupon?: string | StripeCoupon | null;
  promotion?: { type?: string; coupon?: string | StripeCoupon | null } | null;
  active: boolean;
  max_redemptions?: number | null;
  times_redeemed?: number;
  expires_at?: number | null;
  metadata?: Record<string, string>;
}

interface StripeWebhookEndpoint {
  id: string;
  url: string;
  enabled_events?: string[];
  status?: string;
  api_version?: string | null;
  description?: string | null;
  metadata?: Record<string, string>;
  secret?: string;
  deleted?: boolean;
}

const mapWebhookEndpoint = (endpoint: StripeWebhookEndpoint): BillingWebhookEndpoint => {
  const out: BillingWebhookEndpoint = {
    id: endpoint.id,
    url: endpoint.url,
    events: endpoint.enabled_events ?? [],
    status: endpoint.status === "disabled" ? "disabled" : "enabled",
    metadata: endpoint.metadata ?? {},
  };
  if (endpoint.api_version) out.apiVersion = endpoint.api_version;
  if (endpoint.description) out.description = endpoint.description;
  return out;
};

const mapCoupon = (coupon: StripeCoupon): BillingCoupon => {
  const out: BillingCoupon = {
    id: coupon.id,
    duration: coupon.duration,
    timesRedeemed: coupon.times_redeemed ?? 0,
    valid: coupon.valid ?? true,
  };
  if (coupon.name) out.name = coupon.name;
  if (coupon.percent_off != null) out.percentOff = coupon.percent_off;
  if (coupon.amount_off != null) out.amountOff = coupon.amount_off;
  if (coupon.currency) out.currency = coupon.currency;
  if (coupon.duration_in_months != null) out.durationInMonths = coupon.duration_in_months;
  if (coupon.max_redemptions != null) out.maxRedemptions = coupon.max_redemptions;
  if (coupon.redeem_by != null) out.redeemBy = new Date(coupon.redeem_by * 1000);
  if (coupon.metadata) out.metadata = coupon.metadata;
  return out;
};

const mapPromotionCode = (promo: StripePromotionCode): BillingPromotionCode => {
  const out: BillingPromotionCode = {
    id: promo.id,
    code: promo.code,
    couponId: idOf(promo.coupon ?? promo.promotion?.coupon) ?? "",
    active: promo.active,
    timesRedeemed: promo.times_redeemed ?? 0,
  };
  if (promo.max_redemptions != null) out.maxRedemptions = promo.max_redemptions;
  if (promo.expires_at != null) out.expiresAt = new Date(promo.expires_at * 1000);
  if (promo.metadata) out.metadata = promo.metadata;
  return out;
};

const mapCharge = (charge: StripeCharge): BillingPayment => {
  const status = charge.status === "succeeded" || charge.status === "failed" ? charge.status : "pending";
  const out: BillingPayment = {
    id: charge.id,
    customerId: idOf(charge.customer),
    amount: charge.amount,
    amountRefunded: charge.amount_refunded ?? 0,
    currency: charge.currency,
    status,
    refunded: charge.refunded ?? false,
    createdAt: new Date(charge.created * 1000),
  };
  if (charge.description) out.description = charge.description;
  const pi = idOf(charge.payment_intent);
  if (pi) out.paymentIntentId = pi;
  if (charge.receipt_url) out.receiptUrl = charge.receipt_url;
  if (charge.metadata) out.metadata = charge.metadata;
  if (typeof charge.livemode === "boolean") out.livemode = charge.livemode;
  return out;
};

const mapInvoice = (invoice: StripeInvoiceListItem): BillingInvoice => {
  const out: BillingInvoice = {
    id: invoice.id,
    customerId: idOf(invoice.customer),
    amountDue: invoice.amount_due ?? 0,
    amountPaid: invoice.amount_paid ?? 0,
    currency: invoice.currency,
    createdAt: new Date(invoice.created * 1000),
  };
  if (invoice.number) out.number = invoice.number;
  if (invoice.status) out.status = invoice.status;
  const sub = idOf(invoice.subscription) ?? idOf(invoice.parent?.subscription_details?.subscription);
  if (sub) out.subscriptionId = sub;
  if (invoice.hosted_invoice_url) out.hostedUrl = invoice.hosted_invoice_url;
  if (invoice.invoice_pdf) out.pdfUrl = invoice.invoice_pdf;
  if (typeof invoice.livemode === "boolean") out.livemode = invoice.livemode;
  return out;
};

const mapProduct = (product: StripeProduct): BillingProduct => ({
  id: product.id,
  name: product.name,
  description: product.description ?? undefined,
  active: product.active,
  metadata: product.metadata,
  livemode: product.livemode,
});

const mapPrice = (price: StripePrice): BillingPrice => {
  const out: BillingPrice = {
    id: price.id,
    productId: typeof price.product === "string" ? price.product : price.product.id,
    active: price.active,
    currency: price.currency,
    unitAmount: price.unit_amount ?? 0,
    metadata: price.metadata,
    livemode: price.livemode,
  };
  if (price.recurring?.interval) out.interval = price.recurring.interval as BillingInterval;
  if (price.recurring?.interval_count) out.intervalCount = price.recurring.interval_count;
  if (price.lookup_key) out.lookupKey = price.lookup_key;
  return out;
};

const mapStatus = (status: string): SubscriptionStatus => {
  if (status === "incomplete_expired") return "expired";
  const known: SubscriptionStatus[] = [
    "active",
    "trialing",
    "past_due",
    "canceled",
    "paused",
    "incomplete",
    "expired",
    "unpaid",
  ];
  return known.includes(status as SubscriptionStatus) ? (status as SubscriptionStatus) : "incomplete";
};

const toDate = (seconds?: number | null): Date | undefined =>
  typeof seconds === "number" ? new Date(seconds * 1000) : undefined;

const mapSubscription = (sub: StripeSubscription): BillingSubscription => {
  const firstItem = sub.items?.data?.[0];
  const out: BillingSubscription = {
    id: sub.id,
    customerId: sub.customer,
    status: mapStatus(sub.status),
    priceId: firstItem?.price?.id,
    productId: idOf(firstItem?.price?.product),
    quantity: firstItem?.quantity,
    // Pre-basil versions carry the period on the subscription; basil+ only on
    // its items.
    currentPeriodStart: toDate(sub.current_period_start ?? firstItem?.current_period_start),
    currentPeriodEnd: toDate(sub.current_period_end ?? firstItem?.current_period_end),
    cancelAtPeriodEnd: sub.cancel_at_period_end,
    trialEndsAt: toDate(sub.trial_end),
    metadata: sub.metadata,
    provider: "stripe",
  };
  if (typeof sub.livemode === "boolean") out.livemode = sub.livemode;
  return out;
};

const mapCustomer = (customer: StripeCustomer): BillingCustomer => ({
  id: customer.id,
  email: customer.email ?? undefined,
  name: customer.name ?? undefined,
  metadata: customer.metadata,
  provider: "stripe",
});

const mapEventType = (type: string): BillingEventType => {
  switch (type) {
    case "checkout.session.completed":
      return "checkout.completed";
    case "customer.subscription.created":
      return "subscription.created";
    case "customer.subscription.updated":
      return "subscription.updated";
    case "customer.subscription.deleted":
      return "subscription.canceled";
    case "invoice.payment_succeeded":
    case "invoice.paid":
      return "payment.succeeded";
    case "invoice.payment_failed":
      return "payment.failed";
    default:
      return "unknown";
  }
};

export class StripeBillingAdapter implements BillingAdapter {
  readonly provider = "stripe" as const;
  readonly catalog: BillingCatalog;
  private apiKey: string;
  private apiVersion?: string;
  private baseUrl: string;
  private defaultMetadata?: Record<string, string>;

  constructor(config: StripeAdapterConfig) {
    this.defaultMetadata = config.metadata;
    this.apiKey = config.apiKey;
    this.apiVersion = config.apiVersion;
    this.baseUrl = (config.baseUrl ?? STRIPE_API_BASE).replace(/\/$/, "");
    this.catalog = {
      createProduct: (input) => this.createProduct(input),
      updateProduct: (id, input) => this.updateProduct(id, input),
      listProducts: (options) => this.listProducts(options),
      createPrice: (input) => this.createPrice(input),
      archivePrice: (id) => this.archivePrice(id),
      listPrices: (productId, options) => this.listPrices(productId, options),
      configurePortal: (input) => this.configurePortal(input),
      createWebhookEndpoint: (input) => this.createWebhookEndpoint(input),
      getWebhookEndpoint: (id) => this.getWebhookEndpoint(id),
      listWebhookEndpoints: (options) => this.listWebhookEndpoints(options),
      updateWebhookEndpoint: (id, input) => this.updateWebhookEndpoint(id, input),
      deleteWebhookEndpoint: (id) => this.deleteWebhookEndpoint(id),
      ensureWebhookEndpoint: (input) => this.ensureWebhookEndpoint(input),
      createCoupon: (input) => this.createCoupon(input),
      deleteCoupon: (id) => this.deleteCoupon(id),
      listCoupons: (options) => this.listCoupons(options),
      createPromotionCode: (input) => this.createPromotionCode(input),
      archivePromotionCode: (id) => this.archivePromotionCode(id),
      listPromotionCodes: (options) => this.listPromotionCodes(options),
    };
  }

  private meta(metadata?: Record<string, unknown>): FormObject | undefined {
    if (!this.defaultMetadata) return metadataToForm(metadata);
    return metadataToForm({ ...this.defaultMetadata, ...metadata });
  }

  // A connection check for a settings page: fails with a BillingError (401)
  // when the key is wrong or revoked.
  async getAccount(): Promise<StripeAccountInfo> {
    const account = (await this.request<{
      id: string;
      email?: string | null;
      country?: string | null;
      default_currency?: string | null;
      charges_enabled?: boolean;
      payouts_enabled?: boolean;
      details_submitted?: boolean;
      business_profile?: { name?: string | null } | null;
      settings?: { dashboard?: { display_name?: string | null } | null } | null;
    }>("GET", "/account"))!;
    const out: StripeAccountInfo = {
      id: account.id,
      livemode: /^(sk|rk)_live_/.test(this.apiKey),
    };
    const name = account.business_profile?.name ?? account.settings?.dashboard?.display_name;
    if (name) out.name = name;
    if (account.email) out.email = account.email;
    if (account.country) out.country = account.country;
    if (account.default_currency) out.defaultCurrency = account.default_currency;
    if (account.charges_enabled !== undefined) out.chargesEnabled = account.charges_enabled;
    if (account.payouts_enabled !== undefined) out.payoutsEnabled = account.payouts_enabled;
    if (account.details_submitted !== undefined) out.detailsSubmitted = account.details_submitted;
    return out;
  }

  private async request<T>(
    method: string,
    path: string,
    body?: FormObject,
    allowNotFound = false
  ): Promise<T | null> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
    };
    if (this.apiVersion) {
      headers["Stripe-Version"] = this.apiVersion;
    }
    let payload: string | undefined;
    if (body) {
      headers["Content-Type"] = "application/x-www-form-urlencoded";
      payload = encodeForm(body);
    }
    const response = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: payload,
    });
    if (response.status === 404 && allowNotFound) {
      return null;
    }
    const text = await response.text();
    const json = text ? JSON.parse(text) : {};
    if (!response.ok) {
      const message = json?.error?.message ?? `Stripe request failed (${response.status})`;
      throw new BillingError(message, "stripe", response.status);
    }
    return json as T;
  }

  async createCustomer(input: CreateCustomerInput): Promise<BillingCustomer> {
    const body: FormObject = { email: input.email };
    if (input.name) body.name = input.name;
    const metadata = this.meta(input.metadata);
    if (metadata) body.metadata = metadata;
    const customer = (await this.request<StripeCustomer>("POST", "/customers", body))!;
    return mapCustomer(customer);
  }

  async getCustomer(id: string): Promise<BillingCustomer | null> {
    const customer = await this.request<StripeCustomer & { deleted?: boolean }>(
      "GET",
      `/customers/${encodeURIComponent(id)}`,
      undefined,
      true
    );
    if (!customer || customer.deleted) return null;
    return mapCustomer(customer);
  }

  async createCheckout(input: CreateCheckoutInput): Promise<CheckoutSession> {
    const body: FormObject = {
      mode: input.mode,
      success_url: input.successUrl,
      line_items: input.items.map((item) => ({
        price: item.priceId,
        quantity: item.quantity ?? 1,
      })),
    };
    if (input.cancelUrl) body.cancel_url = input.cancelUrl;
    if (input.customerId) body.customer = input.customerId;
    else if (input.customerEmail) body.customer_email = input.customerEmail;
    const metadata = this.meta(input.metadata);
    if (metadata) body.metadata = metadata;
    if (input.mode === "subscription") {
      // Session metadata stays on the session; copy it to the subscription so
      // customer.subscription.* events can resolve the account too.
      const subscriptionData: FormObject = {};
      if (metadata) subscriptionData.metadata = metadata;
      if (input.trialDays !== undefined) subscriptionData.trial_period_days = input.trialDays;
      if (input.trialEndBehavior) {
        subscriptionData.trial_settings = {
          end_behavior: { missing_payment_method: input.trialEndBehavior },
        };
      }
      if (Object.keys(subscriptionData).length > 0) body.subscription_data = subscriptionData;
    } else if (metadata) {
      body.payment_intent_data = { metadata };
    }
    if (input.paymentMethodCollection) body.payment_method_collection = input.paymentMethodCollection;
    if (input.allowPromotionCodes !== undefined) body.allow_promotion_codes = input.allowPromotionCodes;
    if (input.locale) body.locale = input.locale;
    if (input.clientReferenceId) body.client_reference_id = input.clientReferenceId;
    if (input.promotionCodeId) body.discounts = [{ promotion_code: input.promotionCodeId }];
    const session = (await this.request<{ id: string; url: string }>(
      "POST",
      "/checkout/sessions",
      body
    ))!;
    return { id: session.id, url: session.url, provider: "stripe" };
  }

  async getSubscription(id: string): Promise<BillingSubscription | null> {
    const sub = await this.request<StripeSubscription>(
      "GET",
      `/subscriptions/${encodeURIComponent(id)}`,
      undefined,
      true
    );
    return sub ? mapSubscription(sub) : null;
  }

  private async subscriptionsPage(
    filter: string,
    options: ListSubscriptionsPageOptions = {}
  ): Promise<SubscriptionPage> {
    let path = `/subscriptions?${filter}status=all&limit=${clampPageSize(options.limit, 100)}`;
    if (options.cursor) path += `&starting_after=${encodeURIComponent(options.cursor)}`;
    const list = (await this.request<StripeList<StripeSubscription>>("GET", path))!;
    const data = list.data ?? [];
    const last = data[data.length - 1];
    return {
      subscriptions: data.map(mapSubscription),
      nextCursor: list.has_more && last ? last.id : undefined,
    };
  }

  async listSubscriptions(customerId: string): Promise<BillingSubscription[]> {
    return collectAllPages((cursor) =>
      this.subscriptionsPage(`customer=${encodeURIComponent(customerId)}&`, { cursor })
    );
  }

  async listAllSubscriptions(options?: ListSubscriptionsPageOptions): Promise<SubscriptionPage> {
    return this.subscriptionsPage("", options);
  }

  async cancelSubscription(
    id: string,
    options?: { atPeriodEnd?: boolean }
  ): Promise<BillingSubscription> {
    if (options?.atPeriodEnd) {
      const sub = (await this.request<StripeSubscription>(
        "POST",
        `/subscriptions/${encodeURIComponent(id)}`,
        { cancel_at_period_end: true }
      ))!;
      return mapSubscription(sub);
    }
    const sub = (await this.request<StripeSubscription>(
      "DELETE",
      `/subscriptions/${encodeURIComponent(id)}`
    ))!;
    return mapSubscription(sub);
  }

  async updateSubscription(
    id: string,
    update: { priceId?: string; quantity?: number; cancelAtPeriodEnd?: boolean }
  ): Promise<BillingSubscription> {
    const body: FormObject = {};
    if (update.priceId !== undefined || update.quantity !== undefined) {
      const item: FormObject = {};
      if (update.priceId !== undefined) item.price = update.priceId;
      if (update.quantity !== undefined) item.quantity = update.quantity;
      body.items = [item];
    }
    if (update.cancelAtPeriodEnd !== undefined) {
      body.cancel_at_period_end = update.cancelAtPeriodEnd;
    }
    const sub = (await this.request<StripeSubscription>(
      "POST",
      `/subscriptions/${encodeURIComponent(id)}`,
      body
    ))!;
    return mapSubscription(sub);
  }

  async reportUsage(input: ReportUsageInput): Promise<void> {
    if (input.eventName) {
      // Billing Meters: the only usage API from 2025-03-31.basil on.
      if (!input.customerId) {
        throw new BillingError("Stripe meter usage needs customerId", "stripe");
      }
      const body: FormObject = {
        event_name: input.eventName,
        payload: { stripe_customer_id: input.customerId, value: String(input.quantity) },
      };
      if (input.identifier) body.identifier = input.identifier;
      if (input.timestamp) body.timestamp = Math.floor(input.timestamp.getTime() / 1000);
      await this.request("POST", "/billing/meter_events", body);
      return;
    }
    if (!input.subscriptionItemId) {
      throw new BillingError("Stripe reportUsage needs eventName (meters) or subscriptionItemId", "stripe");
    }
    const body: FormObject = {
      quantity: input.quantity,
      action: input.action ?? "increment",
    };
    if (input.timestamp) {
      body.timestamp = Math.floor(input.timestamp.getTime() / 1000);
    }
    await this.request(
      "POST",
      `/subscription_items/${encodeURIComponent(input.subscriptionItemId)}/usage_records`,
      body
    );
  }

  async createPortalSession(
    customerId: string,
    returnUrl: string,
    options?: PortalSessionOptions
  ): Promise<PortalSession> {
    const body: FormObject = { customer: customerId, return_url: returnUrl };
    if (options?.configurationId) body.configuration = options.configurationId;
    const session = (await this.request<{ url: string }>("POST", "/billing_portal/sessions", body))!;
    return { url: session.url };
  }

  // ---- Payments, invoices, refunds ----

  private async page<T extends { id: string }>(
    path: string,
    options: PageOptions = {}
  ): Promise<{ data: T[]; nextCursor?: string }> {
    let url = `${path}&limit=${clampPageSize(options.limit, 100)}`;
    if (options.cursor) url += `&starting_after=${encodeURIComponent(options.cursor)}`;
    const list = (await this.request<StripeList<T>>("GET", url))!;
    const data = list.data ?? [];
    const last = data[data.length - 1];
    return { data, nextCursor: list.has_more && last ? last.id : undefined };
  }

  async listPayments(
    customerId: string,
    options?: PageOptions
  ): Promise<{ payments: BillingPayment[]; nextCursor?: string }> {
    const { data, nextCursor } = await this.page<StripeCharge>(
      `/charges?customer=${encodeURIComponent(customerId)}`,
      options
    );
    return { payments: data.map(mapCharge), nextCursor };
  }

  async listInvoices(
    customerId: string,
    options?: PageOptions
  ): Promise<{ invoices: BillingInvoice[]; nextCursor?: string }> {
    const { data, nextCursor } = await this.page<StripeInvoiceListItem>(
      `/invoices?customer=${encodeURIComponent(customerId)}`,
      options
    );
    return { invoices: data.map(mapInvoice), nextCursor };
  }

  async refund(input: RefundInput): Promise<BillingRefund> {
    const body: FormObject = input.paymentId.startsWith("pi_")
      ? { payment_intent: input.paymentId }
      : { charge: input.paymentId };
    if (input.amount !== undefined) body.amount = input.amount;
    if (input.reason) body.reason = input.reason;
    const metadata = this.meta(input.metadata);
    if (metadata) body.metadata = metadata;
    const refund = (await this.request<{
      id: string;
      charge?: string | { id?: string } | null;
      amount: number;
      currency: string;
      status: string;
    }>("POST", "/refunds", body))!;
    return {
      id: refund.id,
      paymentId: idOf(refund.charge),
      amount: refund.amount,
      currency: refund.currency,
      status: refund.status,
    };
  }

  // ---- Coupons and promotion codes ----

  private async createCoupon(input: CreateCouponInput): Promise<BillingCoupon> {
    const hasPercent = input.percentOff !== undefined;
    const hasAmount = input.amountOff !== undefined;
    if (hasPercent === hasAmount) {
      throw new BillingError("createCoupon needs exactly one of percentOff or amountOff", "stripe");
    }
    if (hasAmount && !input.currency) {
      throw new BillingError("createCoupon: amountOff needs a currency", "stripe");
    }
    const body: FormObject = { duration: input.duration ?? "once" };
    if (input.name) body.name = input.name;
    if (hasPercent) body.percent_off = input.percentOff;
    if (hasAmount) {
      body.amount_off = input.amountOff;
      body.currency = input.currency!.toLowerCase();
    }
    if (input.durationInMonths !== undefined) body.duration_in_months = input.durationInMonths;
    if (input.maxRedemptions !== undefined) body.max_redemptions = input.maxRedemptions;
    if (input.redeemBy) body.redeem_by = Math.floor(input.redeemBy.getTime() / 1000);
    if (input.productIds?.length) body.applies_to = { products: input.productIds };
    const metadata = this.meta(input.metadata);
    if (metadata) body.metadata = metadata;
    return mapCoupon((await this.request<StripeCoupon>("POST", "/coupons", body))!);
  }

  private async deleteCoupon(id: string): Promise<void> {
    await this.request("DELETE", `/coupons/${encodeURIComponent(id)}`);
  }

  private async listCoupons(options?: { metadata?: Record<string, string> }): Promise<BillingCoupon[]> {
    return (await this.listAll<StripeCoupon>("/coupons"))
      .filter((c) => matchesMetadata(c.metadata, options?.metadata))
      .map(mapCoupon);
  }

  private async createPromotionCode(input: CreatePromotionCodeInput): Promise<BillingPromotionCode> {
    const body: FormObject = {};
    if (input.code) body.code = input.code;
    if (input.maxRedemptions !== undefined) body.max_redemptions = input.maxRedemptions;
    if (input.expiresAt) body.expires_at = Math.floor(input.expiresAt.getTime() / 1000);
    const restrictions: FormObject = {};
    if (input.firstTimeOnly) restrictions.first_time_transaction = true;
    if (input.minimumAmount !== undefined) {
      restrictions.minimum_amount = input.minimumAmount;
      if (input.minimumAmountCurrency) restrictions.minimum_amount_currency = input.minimumAmountCurrency.toLowerCase();
    }
    if (Object.keys(restrictions).length > 0) body.restrictions = restrictions;
    const metadata = this.meta(input.metadata);
    if (metadata) body.metadata = metadata;
    // 2025-09-30.clover moved `coupon` to `promotion[type]=coupon` +
    // `promotion[coupon]`. Pinned: send the shape of that version. Unpinned
    // (account default): try the new shape, then the old one if Stripe
    // rejects the parameter.
    const modern = { ...body, promotion: { type: "coupon", coupon: input.couponId } };
    const legacy = { ...body, coupon: input.couponId };
    const create = (form: FormObject) => this.request<StripePromotionCode>("POST", "/promotion_codes", form);
    if (this.apiVersion) {
      const usesPromotion = this.apiVersion.slice(0, 10) >= "2025-09-30";
      return mapPromotionCode((await create(usesPromotion ? modern : legacy))!);
    }
    try {
      return mapPromotionCode((await create(modern))!);
    } catch (err) {
      if (err instanceof BillingError && err.status === 400 && /promotion|coupon/i.test(err.message)) {
        return mapPromotionCode((await create(legacy))!);
      }
      throw err;
    }
  }

  private async archivePromotionCode(id: string): Promise<void> {
    await this.request("POST", `/promotion_codes/${encodeURIComponent(id)}`, { active: false });
  }

  private async listPromotionCodes(
    options?: CatalogListOptions & { couponId?: string; code?: string }
  ): Promise<BillingPromotionCode[]> {
    const params: string[] = [];
    if (options?.active !== undefined) params.push(`active=${options.active}`);
    if (options?.couponId) params.push(`coupon=${encodeURIComponent(options.couponId)}`);
    if (options?.code) params.push(`code=${encodeURIComponent(options.code)}`);
    const path = `/promotion_codes${params.length ? `?${params.join("&")}` : ""}`;
    return (await this.listAll<StripePromotionCode>(path))
      .filter((p) => matchesMetadata(p.metadata, options?.metadata))
      .map(mapPromotionCode);
  }

  // ---- Catalog ----

  private async createProduct(input: CreateProductInput): Promise<BillingProduct> {
    const body: FormObject = { name: input.name };
    if (input.description !== undefined) body.description = input.description;
    const metadata = this.meta(input.metadata);
    if (metadata) body.metadata = metadata;
    return mapProduct((await this.request<StripeProduct>("POST", "/products", body))!);
  }

  private async updateProduct(id: string, input: UpdateProductInput): Promise<BillingProduct> {
    const body: FormObject = {};
    if (input.name !== undefined) body.name = input.name;
    if (input.description !== undefined) body.description = input.description;
    if (input.active !== undefined) body.active = input.active;
    const metadata = this.meta(input.metadata);
    if (metadata) body.metadata = metadata;
    return mapProduct(
      (await this.request<StripeProduct>("POST", `/products/${encodeURIComponent(id)}`, body))!
    );
  }

  private async listAll<T extends { id: string }>(basePath: string): Promise<T[]> {
    const out: T[] = [];
    let cursor: string | undefined;
    const sep = basePath.includes("?") ? "&" : "?";
    for (;;) {
      let path = `${basePath}${sep}limit=100`;
      if (cursor) path += `&starting_after=${encodeURIComponent(cursor)}`;
      const list = (await this.request<StripeList<T>>("GET", path))!;
      const data = list.data ?? [];
      out.push(...data);
      const last = data[data.length - 1];
      if (!list.has_more || !last) return out;
      cursor = last.id;
    }
  }

  private async listProducts(options?: CatalogListOptions): Promise<BillingProduct[]> {
    const filter = options?.active === undefined ? "" : `?active=${options.active}`;
    return (await this.listAll<StripeProduct>(`/products${filter}`))
      .filter((p) => matchesMetadata(p.metadata, options?.metadata))
      .map(mapProduct);
  }

  private async createPrice(input: CreatePriceInput): Promise<BillingPrice> {
    const body: FormObject = {
      product: input.productId,
      currency: input.currency.toLowerCase(),
      unit_amount: input.unitAmount,
    };
    if (input.interval) {
      const recurring: FormObject = { interval: input.interval };
      if (input.intervalCount !== undefined) recurring.interval_count = input.intervalCount;
      body.recurring = recurring;
    }
    if (input.lookupKey) body.lookup_key = input.lookupKey;
    if (input.transferLookupKey) body.transfer_lookup_key = true;
    if (input.nickname) body.nickname = input.nickname;
    const metadata = this.meta(input.metadata);
    if (metadata) body.metadata = metadata;
    return mapPrice((await this.request<StripePrice>("POST", "/prices", body))!);
  }

  private async archivePrice(id: string): Promise<void> {
    await this.request("POST", `/prices/${encodeURIComponent(id)}`, { active: false });
  }

  private async listPrices(productId: string, options?: CatalogListOptions): Promise<BillingPrice[]> {
    let path = `/prices?product=${encodeURIComponent(productId)}`;
    if (options?.active !== undefined) path += `&active=${options.active}`;
    return (await this.listAll<StripePrice>(path))
      .filter((p) => matchesMetadata(p.metadata, options?.metadata))
      .map(mapPrice);
  }

  private async configurePortal(input: ConfigurePortalInput): Promise<{ id: string }> {
    const products = input.products ?? [];
    const allowSwitch = input.allowSwitch ?? products.length > 0;
    const subscriptionUpdate: FormObject = { enabled: allowSwitch };
    if (allowSwitch) {
      subscriptionUpdate.default_allowed_updates =
        input.allowQuantityUpdate === false ? ["price"] : ["price", "quantity"];
      subscriptionUpdate.products = products.map((p) => ({ product: p.productId, prices: p.priceIds }));
      if (input.prorationBehavior) subscriptionUpdate.proration_behavior = input.prorationBehavior;
    }
    const allowCancel = input.allowCancel ?? true;
    const subscriptionCancel: FormObject = { enabled: allowCancel };
    if (allowCancel) subscriptionCancel.mode = input.cancelMode ?? "at_period_end";
    const body: FormObject = {
      features: {
        invoice_history: { enabled: input.invoiceHistory ?? true },
        payment_method_update: { enabled: input.paymentMethodUpdate ?? true },
        subscription_cancel: subscriptionCancel,
        subscription_update: subscriptionUpdate,
      },
    };
    const profile: FormObject = {};
    if (input.headline !== undefined) profile.headline = input.headline;
    if (input.privacyPolicyUrl !== undefined) profile.privacy_policy_url = input.privacyPolicyUrl;
    if (input.termsOfServiceUrl !== undefined) profile.terms_of_service_url = input.termsOfServiceUrl;
    if (Object.keys(profile).length > 0) body.business_profile = profile;
    if (input.returnUrl) body.default_return_url = input.returnUrl;
    const metadata = this.meta(input.metadata);
    if (metadata) body.metadata = metadata;
    const path = input.id
      ? `/billing_portal/configurations/${encodeURIComponent(input.id)}`
      : "/billing_portal/configurations";
    const config = (await this.request<{ id: string }>("POST", path, body))!;
    return { id: config.id };
  }

  private async createWebhookEndpoint(
    input: CreateWebhookEndpointInput
  ): Promise<{ id: string; secret: string; endpoint: BillingWebhookEndpoint }> {
    const body: FormObject = { url: input.url, enabled_events: input.events };
    if (input.apiVersion) body.api_version = input.apiVersion;
    if (input.description) body.description = input.description;
    const metadata = this.meta(input.metadata);
    if (metadata) body.metadata = metadata;
    const endpoint = (await this.request<StripeWebhookEndpoint & { secret: string }>(
      "POST",
      "/webhook_endpoints",
      body
    ))!;
    return { id: endpoint.id, secret: endpoint.secret, endpoint: mapWebhookEndpoint(endpoint) };
  }

  private async getWebhookEndpoint(id: string): Promise<BillingWebhookEndpoint | null> {
    const endpoint = await this.request<StripeWebhookEndpoint>(
      "GET",
      `/webhook_endpoints/${encodeURIComponent(id)}`,
      undefined,
      true
    );
    return endpoint && !endpoint.deleted ? mapWebhookEndpoint(endpoint) : null;
  }

  private async listWebhookEndpoints(options?: {
    metadata?: Record<string, string>;
  }): Promise<BillingWebhookEndpoint[]> {
    return (await this.listAll<StripeWebhookEndpoint>("/webhook_endpoints"))
      .filter((e) => matchesMetadata(e.metadata, options?.metadata))
      .map(mapWebhookEndpoint);
  }

  private async updateWebhookEndpoint(
    id: string,
    input: UpdateWebhookEndpointInput
  ): Promise<BillingWebhookEndpoint> {
    const body: FormObject = {};
    if (input.url !== undefined) body.url = input.url;
    if (input.events !== undefined) body.enabled_events = input.events;
    if (input.disabled !== undefined) body.disabled = input.disabled;
    if (input.description !== undefined) body.description = input.description;
    const metadata = this.meta(input.metadata);
    if (metadata) body.metadata = metadata;
    return mapWebhookEndpoint(
      (await this.request<StripeWebhookEndpoint>("POST", `/webhook_endpoints/${encodeURIComponent(id)}`, body))!
    );
  }

  private async deleteWebhookEndpoint(id: string): Promise<void> {
    // Already gone is fine: the goal is that it doesn't exist.
    await this.request("DELETE", `/webhook_endpoints/${encodeURIComponent(id)}`, undefined, true);
  }

  private ensureWebhookEndpoint(input: EnsureWebhookEndpointInput): Promise<EnsureWebhookEndpointResult> {
    return ensureWebhookEndpoint(this.catalog, input);
  }

  verifyWebhook(payload: string, headers: Record<string, string>, secret: string): boolean {
    const header = headers["stripe-signature"] ?? headers["Stripe-Signature"];
    if (!header) return false;

    let timestamp: string | undefined;
    const signatures: string[] = [];
    for (const part of header.split(",")) {
      const [key, value] = part.split("=");
      if (key === "t") timestamp = value;
      else if (key === "v1" && value) signatures.push(value);
    }
    if (!timestamp || signatures.length === 0) return false;

    const ts = Number(timestamp);
    if (!Number.isFinite(ts)) return false;
    const ageSeconds = Math.abs(Math.floor(Date.now() / 1000) - ts);
    if (ageSeconds > MAX_SIGNATURE_AGE_SECONDS) return false;

    const expected = createHmac("sha256", secret)
      .update(`${timestamp}.${payload}`)
      .digest("hex");
    const expectedBuf = Buffer.from(expected, "hex");

    return signatures.some((sig) => {
      let sigBuf: Buffer;
      try {
        sigBuf = Buffer.from(sig, "hex");
      } catch {
        return false;
      }
      return sigBuf.length === expectedBuf.length && timingSafeEqual(sigBuf, expectedBuf);
    });
  }

  parseWebhookEvent(payload: string, _headers: Record<string, string>): BillingEvent | null {
    let parsed: {
      id?: string;
      type?: string;
      livemode?: boolean;
      data?: { object?: unknown };
    };
    try {
      parsed = JSON.parse(payload);
    } catch {
      return null;
    }
    if (!parsed || typeof parsed.type !== "string") return null;

    const type = mapEventType(parsed.type);
    const object = parsed.data?.object as Record<string, unknown> | undefined;

    const event: BillingEvent = {
      id: parsed.id ?? "",
      type,
      provider: "stripe",
      raw: parsed,
    };
    if (typeof parsed.livemode === "boolean") event.livemode = parsed.livemode;

    if (!object) return event;

    if (parsed.type.startsWith("customer.subscription.")) {
      const sub = object as unknown as StripeSubscription;
      event.subscription = mapSubscription(sub);
      event.subscriptionId = sub.id;
      event.customerId = sub.customer;
      event.metadata = sub.metadata;
    } else if (parsed.type.startsWith("invoice.")) {
      const invoice = object as unknown as StripeInvoice;
      event.customerId = invoice.customer;
      event.amount = invoice.amount_paid ?? invoice.total ?? invoice.amount_due;
      event.currency = invoice.currency;
      event.metadata = invoice.metadata;
      const line = invoice.lines?.data?.[0];
      // Pre-basil: invoice.subscription and line.price; basil+:
      // invoice.parent.subscription_details and line.pricing.price_details.
      const subscriptionId =
        idOf(invoice.subscription) ??
        idOf(invoice.parent?.subscription_details?.subscription) ??
        line?.parent?.subscription_item_details?.subscription ??
        undefined;
      if (subscriptionId) event.subscriptionId = subscriptionId;
      // An invoice's own metadata is usually empty; fall back to the
      // subscription's metadata snapshot so the account resolves the same way
      // as for the subscription's own events.
      const subMetadata =
        invoice.parent?.subscription_details?.metadata ?? invoice.subscription_details?.metadata ?? undefined;
      const hasOwn = invoice.metadata && Object.keys(invoice.metadata).length > 0;
      if (!hasOwn && subMetadata && Object.keys(subMetadata).length > 0) {
        event.metadata = subMetadata;
      }
      const priceId = line?.price?.id ?? idOf(line?.pricing?.price_details?.price);
      if (priceId) {
        event.subscription = {
          id: subscriptionId ?? "",
          customerId: invoice.customer ?? "",
          status: "active",
          priceId,
          metadata: event.metadata,
          provider: "stripe",
        };
        if (typeof invoice.livemode === "boolean") event.subscription.livemode = invoice.livemode;
      }
    } else if (parsed.type === "checkout.session.completed") {
      const session = object as unknown as StripeCheckoutSessionObject;
      event.customerId = session.customer;
      event.amount = session.amount_total;
      event.currency = session.currency;
      event.metadata = session.metadata;
      const subscriptionId = idOf(session.subscription);
      if (subscriptionId) event.subscriptionId = subscriptionId;
      if (session.subscription && typeof session.subscription === "object") {
        event.subscription = mapSubscription(session.subscription);
      }
    } else {
      const meta = (object as { metadata?: Record<string, string> }).metadata;
      if (meta) event.metadata = meta;
    }

    return event;
  }
}

export const createStripeAdapter = (config: StripeAdapterConfig): BillingAdapter =>
  new StripeBillingAdapter(config);
