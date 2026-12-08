import {
  EmailAdapter,
  EmailAttachment,
  EmailMessage,
  SendEmailOptions,
  SendEmailResult,
  formatAddress,
  normalizeRecipients,
} from "./types";
import { EmailDeliveryError, isPermanentStatus, parseRetryAfter } from "./errors";

export interface ResendAdapterConfig {
  apiKey: string;
  // API base for a Resend-compatible service. Default "https://api.resend.com".
  baseUrl?: string;
  // Replaces the global fetch, e.g. a Worker service binding:
  // `fetch: (input, init) => env.MAILGATE.fetch(input, init)`.
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
}

export interface MailgateAdapterConfig {
  // Your mailgate deployment, e.g. "https://mailgate.example.workers.dev".
  baseUrl: string;
  // The app's mailgate key; it may only send from the app's own domains.
  apiKey: string;
  // Replaces the global fetch. With a Worker service binding to mailgate:
  // `fetch: (input, init) => env.MAILGATE.fetch(input, init)` (the baseUrl host
  // is then only used to build the URL).
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
}

interface ResendAttachment {
  filename: string;
  content: string;
}

interface ResendPayload {
  from: string;
  to: string[];
  subject: string;
  html?: string;
  text?: string;
  cc?: string[];
  bcc?: string[];
  reply_to?: string;
  attachments?: ResendAttachment[];
  headers?: Record<string, string>;
  tags?: { name: string; value: string }[];
}

const RESEND_BASE_URL = "https://api.resend.com";

const toBase64 = (content: string | Uint8Array): string => {
  if (typeof content === "string") return content;
  let binary = "";
  for (let i = 0; i < content.length; i++) {
    binary += String.fromCharCode(content[i]);
  }
  if (typeof btoa === "function") return btoa(binary);
  return Buffer.from(content).toString("base64");
};

const mapAttachments = (
  attachments: EmailAttachment[] | undefined
): ResendAttachment[] | undefined => {
  if (!attachments || attachments.length === 0) return undefined;
  return attachments.map((a) => ({
    filename: a.filename,
    content: toBase64(a.content),
  }));
};

const mapTags = (
  tags: Record<string, string> | undefined
): { name: string; value: string }[] | undefined => {
  if (!tags) return undefined;
  const entries = Object.entries(tags);
  if (entries.length === 0) return undefined;
  return entries.map(([name, value]) => ({ name, value }));
};

const mapRecipients = (
  recipients: EmailMessage["to"] | undefined
): string[] | undefined => {
  const list = normalizeRecipients(recipients);
  if (list.length === 0) return undefined;
  return list.map(formatAddress);
};

const toPayload = (message: EmailMessage): ResendPayload => {
  const payload: ResendPayload = {
    from: formatAddress(message.from),
    to: mapRecipients(message.to) ?? [],
    subject: message.subject,
  };

  if (message.html !== undefined) payload.html = message.html;
  if (message.text !== undefined) payload.text = message.text;

  const cc = mapRecipients(message.cc);
  if (cc) payload.cc = cc;

  const bcc = mapRecipients(message.bcc);
  if (bcc) payload.bcc = bcc;

  if (message.replyTo !== undefined) payload.reply_to = formatAddress(message.replyTo);

  const attachments = mapAttachments(message.attachments);
  if (attachments) payload.attachments = attachments;

  if (message.headers) payload.headers = message.headers;

  const tags = mapTags(message.tags);
  if (tags) payload.tags = tags;

  return payload;
};

export class ResendAdapter implements EmailAdapter {
  readonly provider: string;
  private apiKey: string;
  private baseUrl: string;
  private fetchImpl?: ResendAdapterConfig["fetch"];

  constructor(config: ResendAdapterConfig, provider = "resend") {
    this.fetchImpl = config.fetch;
    this.apiKey = config.apiKey;
    this.baseUrl = (config.baseUrl ?? RESEND_BASE_URL).replace(/\/+$/, "");
    this.provider = provider;
  }

  private headers(options?: SendEmailOptions): Record<string, string> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      "Content-Type": "application/json",
    };
    if (options?.idempotencyKey) headers["Idempotency-Key"] = options.idempotencyKey;
    return headers;
  }

  private async post(url: string, body: unknown, options?: SendEmailOptions): Promise<Response> {
    try {
      return await (this.fetchImpl ?? fetch)(url, {
        method: "POST",
        headers: this.headers(options),
        body: JSON.stringify(body),
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new EmailDeliveryError(`${this.provider}: request failed: ${detail}`, {
        provider: this.provider,
        cause: error,
      });
    }
  }

  private async fail(response: Response): Promise<never> {
    let detail = "";
    try {
      detail = await response.text();
    } catch {
      detail = "";
    }
    throw new EmailDeliveryError(
      `${this.provider}: send failed with status ${response.status}${detail ? `: ${detail}` : ""}`,
      {
        provider: this.provider,
        status: response.status,
        permanent: isPermanentStatus(response.status),
        retryAfterMs: parseRetryAfter(response.headers?.get?.("retry-after")),
      }
    );
  }

  async send(message: EmailMessage, options?: SendEmailOptions): Promise<SendEmailResult> {
    const response = await this.post(`${this.baseUrl}/emails`, toPayload(message), options);

    if (!response.ok) return this.fail(response);

    const data = (await response.json()) as { id?: string };
    return { id: data.id, provider: this.provider };
  }

  async sendBatch(
    messages: EmailMessage[],
    options?: SendEmailOptions
  ): Promise<SendEmailResult[]> {
    const response = await this.post(`${this.baseUrl}/emails/batch`, messages.map(toPayload), options);

    if (!response.ok) return this.fail(response);

    const data = (await response.json()) as { data?: { id?: string }[] };
    const results = data.data ?? [];
    return messages.map((_, index) => ({
      id: results[index]?.id,
      provider: this.provider,
    }));
  }
}

export const createResendAdapter = (config: ResendAdapterConfig): EmailAdapter =>
  new ResendAdapter(config);

// Mailgate: the shared Cloudflare Email Sending service, which speaks the
// Resend API. Same payload, idempotency and error handling as Resend.
export const createMailgateAdapter = (config: MailgateAdapterConfig): EmailAdapter => {
  if (!config.baseUrl) throw new Error("createMailgateAdapter: baseUrl is required");
  return new ResendAdapter(config, "mailgate");
};
