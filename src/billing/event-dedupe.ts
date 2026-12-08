import { and, eq, lt } from "drizzle-orm";
import { getGlobalKV, hasGlobalKV, type KVAdapter } from "@/kv";
import type { DrizzleDatabase } from "@/resource/types";
import {
  defineInternalSchema,
  type BillingEventKey,
  type InternalSchemaBundle,
  type TableResolver,
} from "@/db/internal-schema";
import { detectDialect } from "@/db/migrate";

export type EventClaimResult =
  | { state: "claimed"; token: string }
  | { state: "done" }
  | { state: "in_flight" };

// Webhook delivery dedupe. A delivery claims its event id with a lease, runs,
// then marks it done; a failed run releases the claim so the provider's retry
// runs again. Duplicates arriving while a claim is held see "in_flight" (the
// webhook answers 409, so the provider retries later); after completion they
// see "done".
export interface BillingEventDedupeStore {
  claim(eventId: string, leaseMs: number): Promise<EventClaimResult>;
  // Mark done. `ttlMs` is how long the done marker must be kept.
  complete(eventId: string, token: string, ttlMs: number): Promise<void>;
  // Drop the claim if `token` still holds it.
  release(eventId: string, token: string): Promise<void>;
}

const DEDUP_PREFIX = "covara:billing:evt:";
const PROCESSING_PREFIX = "processing:";

export const createKVEventDedupeStore = (kv?: KVAdapter): BillingEventDedupeStore => {
  const resolveKv = (): KVAdapter => {
    if (kv) return kv;
    if (!hasGlobalKV()) {
      throw new Error("KV event dedupe store requires a KV store. Configure a global KV or pass one in.");
    }
    return getGlobalKV();
  };

  const claim = async (eventId: string, leaseMs: number, attempt = 0): Promise<EventClaimResult> => {
    const store = resolveKv();
    const key = `${DEDUP_PREFIX}${eventId}`;
    const token = `${PROCESSING_PREFIX}${crypto.randomUUID()}`;
    await store.set(key, token, { nx: true, px: leaseMs });
    const current = await store.get(key);
    if (current === token) return { state: "claimed", token };
    if (current === null) {
      return attempt < 3 ? claim(eventId, leaseMs, attempt + 1) : { state: "in_flight" };
    }
    return current.startsWith(PROCESSING_PREFIX) ? { state: "in_flight" } : { state: "done" };
  };

  return {
    claim: (eventId, leaseMs) => claim(eventId, leaseMs),
    async complete(eventId, _token, ttlMs) {
      await resolveKv().set(`${DEDUP_PREFIX}${eventId}`, "done", { px: ttlMs });
    },
    async release(eventId, token) {
      const store = resolveKv();
      const key = `${DEDUP_PREFIX}${eventId}`;
      if ((await store.get(key)) === token) await store.del(key);
    },
  };
};

export interface DrizzleEventDedupeStoreOptions {
  db: DrizzleDatabase;
  // Pass your bundle when the table is renamed or remapped
  // (defineInternalSchema({ billingEvents: { table } })).
  schema?: InternalSchemaBundle;
  // Lapsed rows are deleted at most this often per process. Default 1 hour;
  // 0 disables pruning.
  pruneIntervalMs?: number;
}

type Row = Record<string, unknown>;

interface DedupeExecutor {
  select(): {
    from(table: unknown): { where(cond: unknown): { limit(n: number): PromiseLike<Row[]> } };
  };
  insert(table: unknown): {
    values(v: Row): { onConflictDoNothing(config?: { target: unknown }): PromiseLike<unknown> };
  };
  update(table: unknown): { set(v: Row): { where(cond: unknown): PromiseLike<unknown> } };
  delete(table: unknown): { where(cond: unknown): PromiseLike<unknown> };
}

// Durable dedupe on the `covara_billing_events` internal table, for apps with
// no global KV. Works on SQLite and Postgres.
export const createDrizzleEventDedupeStore = (
  options: DrizzleEventDedupeStoreOptions
): BillingEventDedupeStore & { prune(): Promise<void> } => {
  const db = options.db as unknown as DedupeExecutor;
  const schema = options.schema ?? defineInternalSchema({ dialect: detectDialect(options.db) });
  const r: TableResolver<BillingEventKey> = schema.billingEvents;
  const col = (key: BillingEventKey) => r.col(key) as never;
  const pruneInterval = options.pruneIntervalMs ?? 60 * 60 * 1000;
  let lastPrune = 0;

  const row = (values: Partial<Record<BillingEventKey, unknown>>): Row => {
    const out: Row = {};
    for (const [key, value] of Object.entries(values)) {
      const k = key as BillingEventKey;
      if (r.has(k)) out[r.prop(k)] = value;
    }
    return out;
  };

  const readState = async (eventId: string): Promise<{ state: string; expiresAt: number } | null> => {
    const rows = await db.select().from(r.table).where(eq(col("id"), eventId)).limit(1);
    const found = rows[0];
    if (!found) return null;
    const expires = found[r.prop("expiresAt")];
    return {
      state: String(found[r.prop("state")]),
      expiresAt: expires instanceof Date ? expires.getTime() : Number(expires),
    };
  };

  const prune = async (): Promise<void> => {
    lastPrune = Date.now();
    await db.delete(r.table).where(lt(col("expiresAt"), new Date()));
  };

  const claim = async (eventId: string, leaseMs: number): Promise<EventClaimResult> => {
    const now = Date.now();
    if (pruneInterval > 0 && now - lastPrune > pruneInterval) {
      await prune().catch(() => undefined);
    }
    const token = `${PROCESSING_PREFIX}${crypto.randomUUID()}`;
    const expiresAt = new Date(now + leaseMs);
    await db
      .insert(r.table)
      .values(row({ id: eventId, state: token, expiresAt, updatedAt: new Date(now) }))
      .onConflictDoNothing({ target: col("id") });
    let current = await readState(eventId);
    if (current && current.state !== token && current.expiresAt <= now) {
      // A lapsed lease (crashed handler) or an expired done marker: take over.
      // The update is conditional on the row still being lapsed, so of two
      // racing deliveries only one wins; both re-read below.
      await db
        .update(r.table)
        .set(row({ state: token, expiresAt, updatedAt: new Date(now) }))
        .where(and(eq(col("id"), eventId), lt(col("expiresAt"), new Date(now + 1))));
      current = await readState(eventId);
    }
    if (!current) return { state: "in_flight" };
    if (current.state === token) return { state: "claimed", token };
    return current.state.startsWith(PROCESSING_PREFIX) ? { state: "in_flight" } : { state: "done" };
  };

  return {
    claim,
    async complete(eventId, token, ttlMs) {
      await db
        .update(r.table)
        .set(row({ state: "done", expiresAt: new Date(Date.now() + ttlMs), updatedAt: new Date() }))
        .where(and(eq(col("id"), eventId), eq(col("state"), token)));
    },
    async release(eventId, token) {
      await db.delete(r.table).where(and(eq(col("id"), eventId), eq(col("state"), token)));
    },
    prune,
  };
};
