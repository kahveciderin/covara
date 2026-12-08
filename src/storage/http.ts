import type { Context } from "hono";
import { ResourceError } from "@/resource/error";
import { isActiveContentType } from "./sniff";

export const DOWNLOAD_CSP = "default-src 'none'; sandbox";

export const attachmentDisposition = (filename: string): string => {
  const fallback = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_") || "download";
  const encoded = encodeURIComponent(filename).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
};

export const safeResponseContentType = (mimeType: string | null | undefined): string => {
  const type = mimeType?.trim() || "application/octet-stream";
  return isActiveContentType(type) ? "application/octet-stream" : type;
};

export const payloadTooLarge = (message: string, details?: unknown): ResourceError =>
  new ResourceError(message, 413, "PAYLOAD_TOO_LARGE", details);

export const readBodyCapped = async (c: Context, maxBytes: number): Promise<Buffer> => {
  const declared = Number(c.req.header("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw payloadTooLarge(`Request body exceeds ${maxBytes} bytes`, { maxBytes, received: declared });
  }
  const body = c.req.raw.body;
  if (!body) return Buffer.alloc(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw payloadTooLarge(`Request body exceeds ${maxBytes} bytes`, { maxBytes });
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
};

// A pass-through stream that errors once more than `maxBytes` have flowed
// through it, so an upload can be capped without buffering it. `onExceed`
// builds the error (default: a 413 ResourceError).
export const createByteLimitStream = (
  maxBytes: number,
  onExceed: (received: number) => unknown = () =>
    payloadTooLarge(`Request body exceeds ${maxBytes} bytes`, { maxBytes })
): TransformStream<Uint8Array, Uint8Array> & { readonly bytes: number } => {
  let bytes = 0;
  const stream = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      if (bytes > maxBytes) {
        controller.error(onExceed(bytes));
        return;
      }
      controller.enqueue(chunk);
    },
  });
  return Object.defineProperty(stream, "bytes", { get: () => bytes }) as TransformStream<
    Uint8Array,
    Uint8Array
  > & { readonly bytes: number };
};

export interface StreamedBody {
  // The (capped) body, including the peeked head bytes.
  stream: ReadableStream<Uint8Array>;
  // The first bytes of the body (up to `peekBytes`), for content sniffing.
  head: Uint8Array;
  // True when `head` is the whole body.
  complete: boolean;
  // The declared Content-Length, when the client sent one.
  contentLength?: number;
  // Bytes that have flowed through the cap so far.
  bytesRead(): number;
}

const concatBytes = (chunks: Uint8Array[], total: number): Uint8Array => {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};

// The streaming counterpart of readBodyCapped: rejects up front when the
// declared Content-Length is over the cap, then returns the body as a stream
// that errors if it carries more than `maxBytes` (a lying or absent
// Content-Length). The first `peekBytes` are read ahead for sniffing and
// replayed at the start of the returned stream.
export const streamBodyCapped = async (
  c: Context,
  maxBytes: number,
  options: { peekBytes?: number; onExceed?: (received: number) => unknown } = {}
): Promise<StreamedBody> => {
  const header = c.req.header("content-length");
  const declared = header !== undefined && header !== "" ? Number(header) : NaN;
  const contentLength = Number.isFinite(declared) && declared >= 0 ? declared : undefined;
  const onExceed =
    options.onExceed ??
    ((received: number) =>
      payloadTooLarge(`Request body exceeds ${maxBytes} bytes`, { maxBytes, received }));
  if (contentLength !== undefined && contentLength > maxBytes) {
    throw onExceed(contentLength);
  }

  const limiter = createByteLimitStream(maxBytes, onExceed);
  const source = c.req.raw.body ?? new ReadableStream<Uint8Array>({ start: (ctl) => ctl.close() });
  const reader = source.pipeThrough(limiter).getReader();

  const peekBytes = options.peekBytes ?? 0;
  const headChunks: Uint8Array[] = [];
  let headSize = 0;
  let done = false;
  while (headSize < peekBytes) {
    const next = await reader.read();
    if (next.done) {
      done = true;
      break;
    }
    headChunks.push(next.value);
    headSize += next.value.byteLength;
  }
  const buffered = concatBytes(headChunks, headSize);

  let replayed = false;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!replayed) {
        replayed = true;
        if (buffered.byteLength > 0) {
          controller.enqueue(buffered);
          return;
        }
      }
      if (done) {
        controller.close();
        return;
      }
      const next = await reader.read();
      if (next.done) {
        controller.close();
        return;
      }
      controller.enqueue(next.value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });

  return {
    stream,
    head: buffered.subarray(0, Math.min(peekBytes, buffered.byteLength)),
    complete: done,
    ...(contentLength !== undefined && { contentLength }),
    bytesRead: () => limiter.bytes,
  };
};
