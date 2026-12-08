import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import { createR2Adapter, type R2Bucket } from "@/storage/r2";
import { createMemoryStorage } from "@/storage/memory";
import { createByteLimitStream, streamBodyCapped } from "@/storage/http";
import type { StorageAdapter } from "@/storage/types";
import { clearSchemaRegistry } from "@/ui/schema-registry";
import { setupFilesDb, mountFiles, type FilesDb } from "./helpers";

const streamOf = (...parts: string[]): ReadableStream<Uint8Array> =>
  new ReadableStream({
    start(controller) {
      for (const p of parts) controller.enqueue(new TextEncoder().encode(p));
      controller.close();
    },
  });

const readAll = async (stream: ReadableStream<Uint8Array>): Promise<string> =>
  new TextDecoder().decode(new Uint8Array(await new Response(stream).arrayBuffer()));

// An R2 binding stand-in that records what put() was handed.
const fakeBucket = () => {
  const objects = new Map<string, { data: Uint8Array; contentType?: string }>();
  const puts: { key: string; wasStream: boolean }[] = [];
  const bucket: R2Bucket = {
    async put(key, value, options) {
      const wasStream = value instanceof ReadableStream;
      const data = wasStream
        ? new Uint8Array(await new Response(value as ReadableStream).arrayBuffer())
        : value instanceof Uint8Array
          ? value
          : new Uint8Array(value as ArrayBuffer);
      puts.push({ key, wasStream });
      const contentType = (options as { httpMetadata?: { contentType?: string } })?.httpMetadata?.contentType;
      objects.set(key, { data, contentType });
      return { key, size: data.byteLength, etag: "e" };
    },
    async get(key) {
      const o = objects.get(key);
      if (!o) return null;
      return {
        key,
        size: o.data.byteLength,
        arrayBuffer: async () => o.data.slice().buffer,
        httpMetadata: { contentType: o.contentType },
      };
    },
    async head(key) {
      const o = objects.get(key);
      return o ? { key, size: o.data.byteLength, arrayBuffer: async () => o.data.slice().buffer } : null;
    },
    async delete(keys) {
      for (const k of Array.isArray(keys) ? keys : [keys]) objects.delete(k);
    },
  };
  return { bucket, objects, puts };
};

describe("createByteLimitStream", () => {
  it("passes bytes under the cap and errors past it", async () => {
    expect(await readAll(streamOf("ab", "cd").pipeThrough(createByteLimitStream(4)))).toBe("abcd");
    await expect(readAll(streamOf("ab", "cde").pipeThrough(createByteLimitStream(4)))).rejects.toMatchObject({
      status: 413,
    });
  });
});

describe("streamBodyCapped", () => {
  const capture = (maxBytes: number, peekBytes = 0) => {
    const app = new Hono();
    app.onError((err, c) => c.json({ error: err.message }, ((err as { status?: number }).status ?? 500) as 413));
    app.post("/", async (c) => {
      const body = await streamBodyCapped(c, maxBytes, { peekBytes });
      const head = new TextDecoder().decode(body.head);
      const all = await readAll(body.stream);
      return c.json({ head, all, complete: body.complete, length: body.contentLength ?? null });
    });
    return app;
  };

  it("peeks the head and replays it in the stream", async () => {
    const res = await capture(100, 3).request("/", {
      method: "POST",
      body: "hello world",
      headers: { "content-length": "11" },
    });
    expect(await res.json()).toEqual({ head: "hel", all: "hello world", complete: false, length: 11 });
  });

  it("marks a body shorter than the peek as complete", async () => {
    const res = await capture(100, 64).request("/", { method: "POST", body: "hi" });
    expect(await res.json()).toMatchObject({ head: "hi", all: "hi", complete: true });
  });

  it("rejects a declared Content-Length over the cap before reading", async () => {
    const res = await capture(4).request("/", { method: "POST", body: "hello", headers: { "content-length": "5" } });
    expect(res.status).toBe(413);
  });

  it("errors the stream when an undeclared body crosses the cap", async () => {
    const res = await capture(4).request(
      new Request("http://x/", { method: "POST", body: streamOf("he", "llo"), duplex: "half" } as RequestInit)
    );
    expect(res.status).toBe(413);
  });
});

describe("R2 binding uploadStream", () => {
  it("hands R2 the stream when the length is known", async () => {
    const { bucket, objects, puts } = fakeBucket();
    const adapter = createR2Adapter({ binding: bucket });
    const result = await adapter.uploadStream!("k", streamOf("abc"), { contentLength: 3, mimeType: "text/plain" });
    expect(result).toMatchObject({ key: "k", size: 3 });
    expect(puts).toEqual([{ key: "k", wasStream: true }]);
    expect(new TextDecoder().decode(objects.get("k")!.data)).toBe("abc");
    expect(objects.get("k")!.contentType).toBe("text/plain");
  });

  it("buffers when the length is unknown", async () => {
    const { bucket, puts } = fakeBucket();
    const result = await createR2Adapter({ binding: bucket }).uploadStream!("k", streamOf("ab", "c"));
    expect(result.size).toBe(3);
    expect(puts).toEqual([{ key: "k", wasStream: false }]);
  });
});

describe("file resource raw-body upload", () => {
  let client: Awaited<ReturnType<typeof setupFilesDb>>["client"];
  let db: FilesDb;

  beforeEach(async () => {
    clearSchemaRegistry();
    ({ client, db } = await setupFilesDb());
  });
  afterEach(() => {
    client.close();
    clearSchemaRegistry();
  });

  const post = (app: Hono, body: string, headers: Record<string, string> = {}) =>
    app.request("/files", {
      method: "POST",
      body,
      headers: {
        "content-type": "text/plain",
        "content-length": String(new TextEncoder().encode(body).byteLength),
        "x-filename": encodeURIComponent("notes ü.txt"),
        ...headers,
      },
    });

  it("streams into an adapter with uploadStream (R2 binding)", async () => {
    const { bucket, puts, objects } = fakeBucket();
    const storage = createR2Adapter({ binding: bucket });
    const app = mountFiles(db, storage, { id: "u1" }, { auth: { public: true } } as never);
    const res = await post(app, "hello streaming");
    expect(res.status).toBe(201);
    const record = await res.json();
    expect(record).toMatchObject({ filename: "notes ü.txt", size: 15, mimeType: "text/plain", status: "completed" });
    expect(puts[0].wasStream).toBe(true);
    expect(new TextDecoder().decode(objects.get(record.storagePath)!.data)).toBe("hello streaming");
  });

  it("buffers for adapters without uploadStream", async () => {
    const storage: StorageAdapter = createMemoryStorage();
    const app = mountFiles(db, storage, { id: "u1" }, { auth: { public: true } } as never);
    const res = await post(app, "buffered body");
    expect(res.status).toBe(201);
    const record = await res.json();
    expect((await storage.download(record.storagePath)).toString()).toBe("buffered body");
  });

  it("enforces maxFileSize with 413 on both paths", async () => {
    const { bucket, puts } = fakeBucket();
    for (const storage of [createR2Adapter({ binding: bucket }), createMemoryStorage()]) {
      clearSchemaRegistry();
      const app = mountFiles(db, storage, { id: "u1" }, { auth: { public: true }, maxFileSize: 4 } as never);
      expect((await post(app, "too long")).status).toBe(413);
    }
    expect(puts).toHaveLength(0);
  });

  it("still sniffs content on the streaming path", async () => {
    const { bucket } = fakeBucket();
    const app = mountFiles(db, createR2Adapter({ binding: bucket }), { id: "u1" }, {
      auth: { public: true },
      allowedMimeTypes: ["image/png"],
    } as never);
    const res = await post(app, "not a png", { "content-type": "image/png" });
    expect(res.status).toBe(400);
  });

  it("keeps the old error for a non-multipart body without a filename", async () => {
    const app = mountFiles(db, createMemoryStorage(), { id: "u1" }, { auth: { public: true } } as never);
    const res = await app.request("/files", { method: "POST", body: "x", headers: { "content-type": "text/plain" } });
    expect(res.status).toBe(400);
  });
});
