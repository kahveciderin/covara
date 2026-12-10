import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  createStripeAdapter,
  ensureWebhookEndpoint,
  STRIPE_WEBHOOK_EVENTS,
  STRIPE_RECOMMENDED_API_VERSION,
  type BillingCatalog,
} from "@/billing";

// A small stateful fake of Stripe's /v1/webhook_endpoints.
interface FakeEndpoint {
  id: string;
  object: "webhook_endpoint";
  url: string;
  enabled_events: string[];
  status: "enabled" | "disabled";
  api_version: string | null;
  description: string | null;
  metadata: Record<string, string>;
}

let endpoints: Map<string, FakeEndpoint>;
let seq: number;
const log: string[] = [];

const parseForm = (body: string | undefined): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const pair of (body ?? "").split("&").filter(Boolean)) {
    const [k, v] = pair.split("=");
    out[decodeURIComponent(k)] = decodeURIComponent(v ?? "");
  }
  return out;
};

const formArray = (form: Record<string, string>, key: string): string[] | undefined => {
  const items = Object.entries(form)
    .filter(([k]) => k.startsWith(`${key}[`))
    .map(([k, v]) => [Number(k.slice(key.length + 1, -1)), v] as const)
    .sort((a, b) => a[0] - b[0])
    .map(([, v]) => v);
  return items.length > 0 ? items : undefined;
};

const formMetadata = (form: Record<string, string>): Record<string, string> | undefined => {
  const entries = Object.entries(form).filter(([k]) => k.startsWith("metadata["));
  return entries.length > 0 ? Object.fromEntries(entries.map(([k, v]) => [k.slice(9, -1), v])) : undefined;
};

const json = (status: number, body: unknown): Response =>
  ({ ok: status < 300, status, text: async () => JSON.stringify(body) }) as Response;

const fakeStripe = vi.fn(async (url: string, init: RequestInit) => {
  const method = (init.method ?? "GET").toUpperCase();
  const path = new URL(url).pathname.replace(/^\/v1/, "");
  const form = parseForm(init.body as string | undefined);
  const match = path.match(/^\/webhook_endpoints\/([^/]+)$/);
  log.push(`${method} ${path}`);
  if (method === "GET" && path === "/webhook_endpoints") {
    return json(200, { object: "list", data: [...endpoints.values()], has_more: false });
  }
  if (method === "POST" && path === "/webhook_endpoints") {
    const id = `we_${++seq}`;
    const endpoint: FakeEndpoint = {
      id,
      object: "webhook_endpoint",
      url: form.url,
      enabled_events: formArray(form, "enabled_events") ?? [],
      status: "enabled",
      api_version: form.api_version ?? null,
      description: form.description ?? null,
      metadata: formMetadata(form) ?? {},
    };
    endpoints.set(id, endpoint);
    return json(200, { ...endpoint, secret: `whsec_${id}` });
  }
  if (match) {
    const existing = endpoints.get(match[1]);
    if (!existing) return json(404, { error: { message: "No such webhook endpoint" } });
    if (method === "GET") return json(200, existing);
    if (method === "DELETE") {
      endpoints.delete(existing.id);
      return json(200, { id: existing.id, deleted: true });
    }
    if (method === "POST") {
      if (form.url) existing.url = form.url;
      const events = formArray(form, "enabled_events");
      if (events) existing.enabled_events = events;
      if (form.disabled) existing.status = form.disabled === "true" ? "disabled" : "enabled";
      if (form.description !== undefined) existing.description = form.description;
      const metadata = formMetadata(form);
      if (metadata) existing.metadata = { ...existing.metadata, ...metadata };
      return json(200, existing);
    }
  }
  return json(400, { error: { message: `unexpected ${method} ${path}` } });
});

const stripe = createStripeAdapter({ apiKey: "sk_test_fake" });
const catalog = stripe.catalog as Required<BillingCatalog>;
const URL_A = "https://app.test/api/billing/webhook/test";
const META = { platform: "vedulo", mode: "test" };
const base = { url: URL_A, events: [...STRIPE_WEBHOOK_EVENTS], metadata: META };

beforeEach(() => {
  endpoints = new Map();
  seq = 0;
  log.length = 0;
  vi.stubGlobal("fetch", fakeStripe);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("webhook endpoint primitives", () => {
  it("creates, gets, lists by metadata, updates and deletes", async () => {
    const created = await catalog.createWebhookEndpoint({ url: URL_A, events: ["invoice.paid"], apiVersion: "2025-03-31.basil", description: "d", metadata: META });
    expect(created).toMatchObject({ id: "we_1", secret: "whsec_we_1" });
    expect(created.endpoint).toEqual({ id: "we_1", url: URL_A, events: ["invoice.paid"], status: "enabled", apiVersion: "2025-03-31.basil", description: "d", metadata: META });
    await catalog.createWebhookEndpoint({ url: "https://other.test/hook", events: ["invoice.paid"], metadata: { platform: "gsbs" } });

    expect(await catalog.getWebhookEndpoint("we_1")).toMatchObject({ id: "we_1", status: "enabled", metadata: META });
    expect(await catalog.getWebhookEndpoint("we_404")).toBeNull();
    expect((await catalog.listWebhookEndpoints({ metadata: { platform: "vedulo" } })).map((e) => e.id)).toEqual(["we_1"]);
    expect(await catalog.listWebhookEndpoints()).toHaveLength(2);

    const updated = await catalog.updateWebhookEndpoint("we_1", { url: "https://app.test/new", events: ["invoice.paid", "invoice.payment_failed"], disabled: true });
    expect(updated).toMatchObject({ url: "https://app.test/new", events: ["invoice.paid", "invoice.payment_failed"], status: "disabled" });

    await catalog.deleteWebhookEndpoint("we_1");
    expect(await catalog.getWebhookEndpoint("we_1")).toBeNull();
    await expect(catalog.deleteWebhookEndpoint("we_1")).resolves.toBeUndefined();
  });

  it("STRIPE_WEBHOOK_EVENTS covers what the adapter maps, without invoice.payment_succeeded", () => {
    expect([...STRIPE_WEBHOOK_EVENTS]).toEqual([
      "checkout.session.completed",
      "customer.subscription.created",
      "customer.subscription.updated",
      "customer.subscription.deleted",
      "invoice.paid",
      "invoice.payment_failed",
    ]);
    for (const type of STRIPE_WEBHOOK_EVENTS) {
      const event = stripe.parseWebhookEvent(JSON.stringify({ id: "evt", type, data: { object: {} } }), {});
      expect(event?.type, type).not.toBe("unknown");
    }
  });
});

describe("ensureWebhookEndpoint", () => {
  it("creates when nothing exists, then is unchanged on the next run", async () => {
    const first = await catalog.ensureWebhookEndpoint({ ...base, haveSecret: false });
    expect(first).toMatchObject({ action: "created", id: "we_1", secret: "whsec_we_1" });
    expect(first.replacedId).toBeUndefined();

    const again = await catalog.ensureWebhookEndpoint({ ...base, knownId: first.id, haveSecret: true });
    expect(again).toEqual({ action: "unchanged", id: "we_1", endpoint: expect.objectContaining({ id: "we_1" }) });
    expect(again.secret).toBeUndefined();
    expect(endpoints.size).toBe(1);
  });

  it("treats the event list as a set", async () => {
    const first = await catalog.ensureWebhookEndpoint({ ...base, haveSecret: false });
    const shuffled = [...STRIPE_WEBHOOK_EVENTS].reverse();
    expect((await catalog.ensureWebhookEndpoint({ ...base, events: shuffled, knownId: first.id, haveSecret: true })).action).toBe("unchanged");
  });

  it("updates url, events, a disabled endpoint, description and metadata in place when it holds the secret", async () => {
    const first = await catalog.ensureWebhookEndpoint({ ...base, haveSecret: false });
    endpoints.get(first.id)!.status = "disabled";
    const result = await catalog.ensureWebhookEndpoint({
      url: "https://app.test/moved",
      events: ["invoice.paid"],
      description: "vedulo test",
      metadata: { ...META, v: "2" },
      knownId: first.id,
      haveSecret: true,
    });
    expect(result.action).toBe("updated");
    expect(result.secret).toBeUndefined();
    expect(result.endpoint).toMatchObject({ id: first.id, url: "https://app.test/moved", events: ["invoice.paid"], status: "enabled", description: "vedulo test", metadata: { ...META, v: "2" } });
    expect(endpoints.size).toBe(1);
  });

  it("deletes and re-creates when the secret isn't held", async () => {
    const first = await catalog.ensureWebhookEndpoint({ ...base, haveSecret: false });
    log.length = 0;
    const result = await catalog.ensureWebhookEndpoint({ ...base, knownId: first.id, haveSecret: false });
    expect(result).toMatchObject({ action: "created", id: "we_2", secret: "whsec_we_2", replacedId: "we_1" });
    expect([...endpoints.keys()]).toEqual(["we_2"]);
    // Delete before create, so a crash between them never leaves two.
    expect(log.indexOf("DELETE /webhook_endpoints/we_1")).toBeLessThan(log.indexOf("POST /webhook_endpoints"));
  });

  it("re-creates on an api version drift even with the secret, since Stripe can't change it", async () => {
    const first = await catalog.ensureWebhookEndpoint({ ...base, apiVersion: "2025-02-24.acacia", haveSecret: false });
    const result = await catalog.ensureWebhookEndpoint({ ...base, apiVersion: STRIPE_RECOMMENDED_API_VERSION, knownId: first.id, haveSecret: true });
    expect(result).toMatchObject({ action: "created", replacedId: first.id, secret: expect.stringMatching(/^whsec_/) });
    expect(result.endpoint.apiVersion).toBe(STRIPE_RECOMMENDED_API_VERSION);
    expect(endpoints.size).toBe(1);
    // Without apiVersion in the input there's no drift to act on.
    expect((await catalog.ensureWebhookEndpoint({ ...base, knownId: result.id, haveSecret: true })).action).toBe("unchanged");
  });

  it("on a re-paste (no knownId) adopts a matching endpoint whose secret it holds, and replaces one whose secret it doesn't", async () => {
    await catalog.ensureWebhookEndpoint({ ...base, haveSecret: false });
    expect((await catalog.ensureWebhookEndpoint({ ...base, haveSecret: true })).action).toBe("unchanged");
    const replaced = await catalog.ensureWebhookEndpoint({ ...base, haveSecret: false });
    expect(replaced).toMatchObject({ action: "created", replacedId: "we_1", id: "we_2" });
    expect(endpoints.size).toBe(1);
  });

  it("when knownId is gone, a same url + metadata endpoint is replaced even with haveSecret (the held secret was the gone one's)", async () => {
    await catalog.ensureWebhookEndpoint({ ...base, haveSecret: false }); // we_1
    const result = await catalog.ensureWebhookEndpoint({ ...base, knownId: "we_deleted", haveSecret: true });
    expect(result).toMatchObject({ action: "created", replacedId: "we_1", id: "we_2", secret: "whsec_we_2" });
    expect(endpoints.size).toBe(1);
  });

  it("leaves other apps' endpoints on the same account alone", async () => {
    await catalog.createWebhookEndpoint({ url: URL_A, events: ["invoice.paid"], metadata: { platform: "gsbs" } });
    await catalog.createWebhookEndpoint({ url: "https://elsewhere.test", events: ["invoice.paid"], metadata: META });
    const result = await catalog.ensureWebhookEndpoint({ ...base, haveSecret: false });
    expect(result.action).toBe("created");
    expect(result.replacedId).toBeUndefined();
    expect(endpoints.size).toBe(3);
  });

  it("works as a standalone function and names the missing primitives", async () => {
    const result = await ensureWebhookEndpoint(catalog, { ...base, haveSecret: false });
    expect(result.action).toBe("created");
    await expect(
      ensureWebhookEndpoint({ createProduct: vi.fn(), updateProduct: vi.fn(), createPrice: vi.fn(), archivePrice: vi.fn() } as BillingCatalog, { ...base, haveSecret: false })
    ).rejects.toThrow(/catalog\.createWebhookEndpoint, catalog\.getWebhookEndpoint/);
  });
});
