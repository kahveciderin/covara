import {
  BillingCatalog,
  BillingError,
  BillingWebhookEndpoint,
  EnsureWebhookEndpointInput,
  EnsureWebhookEndpointResult,
  UpdateWebhookEndpointInput,
} from "./types";

// The Stripe events the adapter turns into BillingEvents. Subscribe to exactly
// these. invoice.payment_succeeded is deliberately absent: it and invoice.paid
// both become payment.succeeded with different event ids, so subscribing to
// both would grant plan credits twice.
export const STRIPE_WEBHOOK_EVENTS = [
  "checkout.session.completed",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "invoice.paid",
  "invoice.payment_failed",
] as const;

type EndpointCatalog = Required<
  Pick<
    BillingCatalog,
    | "createWebhookEndpoint"
    | "getWebhookEndpoint"
    | "listWebhookEndpoints"
    | "updateWebhookEndpoint"
    | "deleteWebhookEndpoint"
  >
>;

const sameSet = (a: readonly string[], b: readonly string[]): boolean => {
  const left = new Set(a);
  const right = new Set(b);
  return left.size === right.size && [...left].every((x) => right.has(x));
};

const hasMetadata = (endpoint: BillingWebhookEndpoint, wanted: Record<string, string>): boolean =>
  Object.entries(wanted).every(([k, v]) => endpoint.metadata[k] === v);

// Makes the account's webhook endpoint match `input`, idempotently:
// - the stored endpoint (`knownId`), else one with the same url and every key
//   of `metadata`, is the candidate;
// - a candidate whose secret we hold is updated in place when url, events,
//   enabled state, description or metadata drift ("updated"), else left alone
//   ("unchanged");
// - a candidate whose secret we don't hold, or whose api version differs
//   (Stripe can't change it), is deleted and a new endpoint created
//   ("created", with the secret and `replacedId`);
// - with no candidate, one is created.
// Delete happens before create, so a retry never leaves two endpoints.
export const ensureWebhookEndpoint = async (
  catalog: BillingCatalog,
  input: EnsureWebhookEndpointInput
): Promise<EnsureWebhookEndpointResult> => {
  const missing = (
    [
      "createWebhookEndpoint",
      "getWebhookEndpoint",
      "listWebhookEndpoints",
      "updateWebhookEndpoint",
      "deleteWebhookEndpoint",
    ] as const
  ).filter((m) => typeof catalog[m] !== "function");
  if (missing.length > 0) {
    throw new BillingError(`ensureWebhookEndpoint needs catalog.${missing.join(", catalog.")}`);
  }
  const api = catalog as EndpointCatalog;
  const wantedMeta = input.metadata ?? {};

  let candidate = input.knownId ? await api.getWebhookEndpoint(input.knownId) : null;
  // A secret we hold belongs to the stored endpoint only.
  let trusted = candidate !== null && input.haveSecret;
  if (!candidate) {
    const listed = await api.listWebhookEndpoints(
      Object.keys(wantedMeta).length > 0 ? { metadata: wantedMeta } : undefined
    );
    candidate = listed.find((e) => e.url === input.url && hasMetadata(e, wantedMeta)) ?? null;
    trusted = candidate !== null && !input.knownId && input.haveSecret;
  }

  const apiVersionDrift =
    candidate !== null && input.apiVersion !== undefined && candidate.apiVersion !== input.apiVersion;

  if (candidate && trusted && !apiVersionDrift) {
    const update: UpdateWebhookEndpointInput = {};
    if (candidate.url !== input.url) update.url = input.url;
    if (!sameSet(candidate.events, input.events)) update.events = [...input.events];
    if (candidate.status === "disabled") update.disabled = false;
    if (input.description !== undefined && candidate.description !== input.description) {
      update.description = input.description;
    }
    if (!hasMetadata(candidate, wantedMeta)) update.metadata = wantedMeta;
    if (Object.keys(update).length === 0) {
      return { action: "unchanged", id: candidate.id, endpoint: candidate };
    }
    const endpoint = await api.updateWebhookEndpoint(candidate.id, update);
    return { action: "updated", id: endpoint.id, endpoint };
  }

  let replacedId: string | undefined;
  if (candidate) {
    await api.deleteWebhookEndpoint(candidate.id);
    replacedId = candidate.id;
  }
  const created = await api.createWebhookEndpoint({
    url: input.url,
    events: [...input.events],
    apiVersion: input.apiVersion,
    description: input.description,
    metadata: wantedMeta,
  });
  const endpoint: BillingWebhookEndpoint = created.endpoint ?? {
    id: created.id,
    url: input.url,
    events: [...input.events],
    status: "enabled",
    apiVersion: input.apiVersion,
    description: input.description,
    metadata: { ...wantedMeta },
  };
  const result: EnsureWebhookEndpointResult = {
    action: "created",
    id: created.id,
    secret: created.secret,
    endpoint,
  };
  if (replacedId) result.replacedId = replacedId;
  return result;
};
