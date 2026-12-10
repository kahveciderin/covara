export type BillingProviderName = "stripe" | "lemonsqueezy" | "paddle" | "polar";

export type SubscriptionStatus =
  | "active"
  | "trialing"
  | "past_due"
  | "canceled"
  | "paused"
  | "incomplete"
  | "expired"
  | "unpaid";

export interface BillingCustomer {
  id: string;
  email?: string;
  name?: string;
  metadata?: Record<string, unknown>;
  provider: BillingProviderName;
}

export interface BillingSubscription {
  id: string;
  customerId: string;
  status: SubscriptionStatus;
  // The provider price/variant id the subscription is on.
  priceId?: string;
  productId?: string;
  quantity?: number;
  currentPeriodStart?: Date;
  currentPeriodEnd?: Date;
  cancelAtPeriodEnd?: boolean;
  trialEndsAt?: Date;
  metadata?: Record<string, unknown>;
  // Whether the provider object is live (true) or test/sandbox (false), where
  // the provider reports it (Stripe's `livemode`).
  livemode?: boolean;
  provider: BillingProviderName;
}

export interface CheckoutSession {
  id: string;
  url: string;
  provider: BillingProviderName;
}

export interface PortalSession {
  url: string;
}

export type CheckoutMode = "subscription" | "payment";

export interface CheckoutItem {
  // Provider price / variant / product id (see each adapter's docs).
  priceId: string;
  quantity?: number;
}

export interface CreateCheckoutInput {
  mode: CheckoutMode;
  items: CheckoutItem[];
  customerId?: string;
  customerEmail?: string;
  successUrl: string;
  cancelUrl?: string;
  // Free-form metadata persisted on the resulting subscription/order so
  // webhooks can correlate back to your user/account.
  metadata?: Record<string, unknown>;
  // Quantity-less usage-based subscriptions, free trials, etc.
  trialDays?: number;
  // "if_required" lets a subscription (typically a free trial) start without a
  // payment method. Stripe: `payment_method_collection`.
  paymentMethodCollection?: "always" | "if_required";
  // What happens when a trial ends and no payment method was collected
  // (pair with paymentMethodCollection: "if_required"): cancel the
  // subscription, pause it, or invoice anyway (Stripe:
  // `subscription_data.trial_settings.end_behavior.missing_payment_method`).
  trialEndBehavior?: "cancel" | "pause" | "create_invoice";
  // Show the promotion code field on the hosted checkout page.
  allowPromotionCodes?: boolean;
  // Hosted checkout language, e.g. "auto", "en", "tr".
  locale?: string;
  // Your own reference for the session (Stripe: `client_reference_id`).
  clientReferenceId?: string;
  // Apply a promotion code up front (Stripe: `discounts[0][promotion_code]`).
  // Can't be combined with allowPromotionCodes.
  promotionCodeId?: string;
}

export interface PortalSessionOptions {
  // A provider portal configuration id (Stripe: `bpc_…`, from
  // `catalog.configurePortal`). Omit to use the account default.
  configurationId?: string;
}

export interface CreateCustomerInput {
  email: string;
  name?: string;
  metadata?: Record<string, unknown>;
}

export interface ReportUsageInput {
  // Provider-specific usage handle (subscription item id, meter id, etc.).
  // Required unless the adapter reports to a meter (`eventName`).
  subscriptionItemId?: string;
  quantity: number;
  timestamp?: Date;
  action?: "increment" | "set";
  // Meter-based usage (Stripe Billing Meters, the only usage API on Stripe
  // API versions from 2025-03-31.basil): the meter's event name and the
  // provider customer the usage belongs to.
  eventName?: string;
  customerId?: string;
  // Idempotency key for the usage event (Stripe: meter event `identifier`).
  identifier?: string;
}

export type BillingEventType =
  | "checkout.completed"
  | "subscription.created"
  | "subscription.updated"
  | "subscription.canceled"
  | "payment.succeeded"
  | "payment.failed"
  | "unknown";

export interface BillingEvent {
  id: string;
  type: BillingEventType;
  provider: BillingProviderName;
  customerId?: string;
  subscription?: BillingSubscription;
  // The provider subscription id the event refers to, when known, even if the
  // payload doesn't carry the full subscription (e.g. a checkout session or an
  // invoice).
  subscriptionId?: string;
  // Live (true) or test/sandbox (false) event, where the provider reports it.
  livemode?: boolean;
  // Friendly plan key resolved from configured plans (set by the facade), when
  // the event references a known price id.
  planKey?: string;
  // Credits to grant for this event, resolved from plan config by the facade.
  creditsToGrant?: number;
  metadata?: Record<string, unknown>;
  amount?: number;
  currency?: string;
  // "reconcile" for events synthesized by billing.reconcile() from provider
  // state; webhook deliveries leave it unset or "webhook".
  source?: "webhook" | "reconcile";
  raw: unknown;
}

export interface SubscriptionPage {
  subscriptions: BillingSubscription[];
  // Opaque provider cursor for the next page; absent on the last page.
  nextCursor?: string;
}

export interface ListSubscriptionsPageOptions {
  cursor?: string;
  limit?: number;
}

export type BillingInterval = "day" | "week" | "month" | "year";

export interface BillingProduct {
  id: string;
  name: string;
  description?: string;
  active: boolean;
  metadata?: Record<string, unknown>;
  livemode?: boolean;
}

export interface BillingPrice {
  id: string;
  productId: string;
  active: boolean;
  currency: string;
  // Minor units (cents).
  unitAmount: number;
  // Absent for one-time prices.
  interval?: BillingInterval;
  intervalCount?: number;
  lookupKey?: string;
  metadata?: Record<string, unknown>;
  livemode?: boolean;
}

export interface CreateProductInput {
  name: string;
  description?: string;
  metadata?: Record<string, unknown>;
}

export interface UpdateProductInput {
  name?: string;
  description?: string;
  active?: boolean;
  metadata?: Record<string, unknown>;
}

export interface CreatePriceInput {
  productId: string;
  currency: string;
  // Minor units (cents).
  unitAmount: number;
  // Recurring interval; omit for a one-time price.
  interval?: BillingInterval;
  intervalCount?: number;
  metadata?: Record<string, unknown>;
  lookupKey?: string;
  // Move `lookupKey` from the price that has it to this one (Stripe:
  // `transfer_lookup_key`).
  transferLookupKey?: boolean;
  nickname?: string;
}

export interface ConfigurePortalInput {
  // Update this configuration instead of creating a new one.
  id?: string;
  // Products and prices a customer may switch between.
  products?: Array<{ productId: string; priceIds: string[] }>;
  // Default true.
  allowCancel?: boolean;
  // Cancel now or at period end. Default "at_period_end".
  cancelMode?: "immediately" | "at_period_end";
  // Default true when `products` is non-empty.
  allowSwitch?: boolean;
  // Default true.
  allowQuantityUpdate?: boolean;
  prorationBehavior?: "create_prorations" | "none" | "always_invoice";
  // Default true.
  invoiceHistory?: boolean;
  // Default true.
  paymentMethodUpdate?: boolean;
  returnUrl?: string;
  headline?: string;
  privacyPolicyUrl?: string;
  termsOfServiceUrl?: string;
  metadata?: Record<string, unknown>;
}

export interface CreateWebhookEndpointInput {
  url: string;
  events: string[];
  // Pin the payload version (Stripe: `api_version`).
  apiVersion?: string;
  description?: string;
  metadata?: Record<string, unknown>;
}

export interface BillingCoupon {
  id: string;
  name?: string;
  percentOff?: number;
  // Minor units, with `currency`.
  amountOff?: number;
  currency?: string;
  duration: "once" | "repeating" | "forever";
  durationInMonths?: number;
  maxRedemptions?: number;
  timesRedeemed: number;
  redeemBy?: Date;
  // Still redeemable.
  valid: boolean;
  metadata?: Record<string, unknown>;
}

export interface CreateCouponInput {
  name?: string;
  // Exactly one of percentOff, or amountOff + currency.
  percentOff?: number;
  amountOff?: number;
  currency?: string;
  // Default "once".
  duration?: "once" | "repeating" | "forever";
  durationInMonths?: number;
  maxRedemptions?: number;
  redeemBy?: Date;
  // Only these products are discounted.
  productIds?: string[];
  metadata?: Record<string, unknown>;
}

export interface BillingPromotionCode {
  id: string;
  // What customers type.
  code: string;
  couponId: string;
  active: boolean;
  maxRedemptions?: number;
  timesRedeemed: number;
  expiresAt?: Date;
  metadata?: Record<string, unknown>;
}

export interface CreatePromotionCodeInput {
  couponId: string;
  // Generated when omitted.
  code?: string;
  maxRedemptions?: number;
  expiresAt?: Date;
  firstTimeOnly?: boolean;
  // Minimum order, in minor units of `minimumAmountCurrency`.
  minimumAmount?: number;
  minimumAmountCurrency?: string;
  metadata?: Record<string, unknown>;
}

export interface BillingWebhookEndpoint {
  id: string;
  url: string;
  events: string[];
  status: "enabled" | "disabled";
  // Fixed at creation (Stripe can't change it later).
  apiVersion?: string;
  description?: string;
  metadata: Record<string, string>;
}

export interface UpdateWebhookEndpointInput {
  url?: string;
  events?: string[];
  disabled?: boolean;
  description?: string;
  metadata?: Record<string, unknown>;
}

export interface EnsureWebhookEndpointInput {
  url: string;
  events: string[];
  apiVersion?: string;
  description?: string;
  metadata?: Record<string, string>;
  // The endpoint id you stored last time.
  knownId?: string;
  // Whether you hold that endpoint's signing secret. Stripe only reveals it on
  // create, so without it the endpoint is deleted and created again.
  haveSecret: boolean;
}

export interface EnsureWebhookEndpointResult {
  action: "created" | "updated" | "unchanged";
  id: string;
  // Only on "created": store it as the webhook secret.
  secret?: string;
  // The endpoint deleted to make way for this one, if any.
  replacedId?: string;
  endpoint: BillingWebhookEndpoint;
}

export interface CatalogListOptions {
  active?: boolean;
  metadata?: Record<string, string>;
}

// Optional product/price management, so prices can be created and edited from
// an in-app admin instead of the provider dashboard. Prices are immutable at
// every provider: change one by creating a new price and archiving the old.
export interface BillingCatalog {
  createProduct(input: CreateProductInput): Promise<BillingProduct>;
  updateProduct(id: string, input: UpdateProductInput): Promise<BillingProduct>;
  // `metadata` keeps only objects whose metadata has every given key/value
  // (e.g. { app: "stickers" } when one account sells several apps).
  listProducts?(options?: CatalogListOptions): Promise<BillingProduct[]>;
  createPrice(input: CreatePriceInput): Promise<BillingPrice>;
  // Deactivate a price: existing subscriptions keep it, new checkouts can't use it.
  archivePrice(id: string): Promise<void>;
  listPrices?(productId: string, options?: CatalogListOptions): Promise<BillingPrice[]>;
  // Hosted portal configuration (plan switching, cancellation, …).
  configurePortal?(input: ConfigurePortalInput): Promise<{ id: string }>;
  // Discounts: a coupon says what is taken off; promotion codes are the codes
  // customers type at checkout (allowPromotionCodes) for a coupon.
  createCoupon?(input: CreateCouponInput): Promise<BillingCoupon>;
  // Existing redemptions keep their discount.
  deleteCoupon?(id: string): Promise<void>;
  listCoupons?(options?: { metadata?: Record<string, string> }): Promise<BillingCoupon[]>;
  createPromotionCode?(input: CreatePromotionCodeInput): Promise<BillingPromotionCode>;
  archivePromotionCode?(id: string): Promise<void>;
  listPromotionCodes?(options?: CatalogListOptions & { couponId?: string; code?: string }): Promise<BillingPromotionCode[]>;
  getWebhookEndpoint?(id: string): Promise<BillingWebhookEndpoint | null>;
  listWebhookEndpoints?(options?: { metadata?: Record<string, string> }): Promise<BillingWebhookEndpoint[]>;
  updateWebhookEndpoint?(id: string, input: UpdateWebhookEndpointInput): Promise<BillingWebhookEndpoint>;
  deleteWebhookEndpoint?(id: string): Promise<void>;
  // Create, fix or replace the endpoint so it matches `input`; idempotent.
  ensureWebhookEndpoint?(input: EnsureWebhookEndpointInput): Promise<EnsureWebhookEndpointResult>;
  // Create a webhook endpoint; returns its signing secret (shown only once).
  createWebhookEndpoint?(
    input: CreateWebhookEndpointInput
  ): Promise<{ id: string; secret: string; endpoint?: BillingWebhookEndpoint }>;
}

// A charge on the customer (Stripe: a Charge).
export interface BillingPayment {
  id: string;
  customerId?: string;
  // Minor units.
  amount: number;
  amountRefunded: number;
  currency: string;
  status: "succeeded" | "pending" | "failed";
  refunded: boolean;
  createdAt: Date;
  description?: string;
  // Stripe: the PaymentIntent the charge belongs to.
  paymentIntentId?: string;
  receiptUrl?: string;
  metadata?: Record<string, unknown>;
  livemode?: boolean;
}

export interface BillingInvoice {
  id: string;
  customerId?: string;
  number?: string;
  status?: string;
  // Minor units.
  amountDue: number;
  amountPaid: number;
  currency: string;
  createdAt: Date;
  subscriptionId?: string;
  hostedUrl?: string;
  pdfUrl?: string;
  livemode?: boolean;
}

export interface BillingRefund {
  id: string;
  paymentId?: string;
  amount: number;
  currency: string;
  status: string;
}

export interface RefundInput {
  // A payment id from listPayments (Stripe: `ch_…`), or a Stripe PaymentIntent (`pi_…`).
  paymentId: string;
  // Minor units; omit to refund what's left of the payment.
  amount?: number;
  reason?: "duplicate" | "fraudulent" | "requested_by_customer";
  metadata?: Record<string, unknown>;
}

export interface PageOptions {
  cursor?: string;
  limit?: number;
}

// The provider account the key belongs to: a "connection status" check.
export interface BillingAccountInfo {
  id: string;
  // Live or test key.
  livemode: boolean;
  name?: string;
  email?: string;
  country?: string;
  defaultCurrency?: string;
  chargesEnabled?: boolean;
  payoutsEnabled?: boolean;
}

export interface BillingAdapter {
  readonly provider: BillingProviderName;

  // The account the credentials belong to; rejects when they're wrong.
  getAccount?(): Promise<BillingAccountInfo>;

  // Product/price management, where the adapter supports it.
  readonly catalog?: BillingCatalog;

  createCustomer(input: CreateCustomerInput): Promise<BillingCustomer>;
  getCustomer(id: string): Promise<BillingCustomer | null>;

  createCheckout(input: CreateCheckoutInput): Promise<CheckoutSession>;

  getSubscription(id: string): Promise<BillingSubscription | null>;
  // Every subscription for the customer, following provider pagination.
  listSubscriptions(customerId: string): Promise<BillingSubscription[]>;
  // One page of every subscription on the account (used by reconcileAll).
  listAllSubscriptions?(options?: ListSubscriptionsPageOptions): Promise<SubscriptionPage>;
  cancelSubscription(
    id: string,
    options?: { atPeriodEnd?: boolean }
  ): Promise<BillingSubscription>;
  updateSubscription(
    id: string,
    update: { priceId?: string; quantity?: number; cancelAtPeriodEnd?: boolean }
  ): Promise<BillingSubscription>;

  // Usage-based billing; adapters that don't support it throw a clear error.
  reportUsage(input: ReportUsageInput): Promise<void>;

  // A customer's payments and invoices, newest first, one page at a time.
  listPayments?(customerId: string, options?: PageOptions): Promise<{ payments: BillingPayment[]; nextCursor?: string }>;
  listInvoices?(customerId: string, options?: PageOptions): Promise<{ invoices: BillingInvoice[]; nextCursor?: string }>;
  // Refund a payment fully or partly.
  refund?(input: RefundInput): Promise<BillingRefund>;

  // Hosted billing portal (where the provider offers one).
  createPortalSession?(
    customerId: string,
    returnUrl: string,
    options?: PortalSessionOptions
  ): Promise<PortalSession>;

  // Webhooks
  verifyWebhook(payload: string, headers: Record<string, string>, secret: string): boolean;
  parseWebhookEvent(payload: string, headers: Record<string, string>): BillingEvent | null;
}

export class BillingError extends Error {
  constructor(
    message: string,
    public readonly provider?: BillingProviderName,
    public readonly status?: number
  ) {
    super(message);
    this.name = "BillingError";
  }
}
