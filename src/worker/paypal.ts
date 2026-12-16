/**
 * PayPal Orders v2 integration (one-time $1 Victory Pass payment).
 *
 * The plan ID configured in PayPal is for subscriptions and is deliberately
 * not used here: a Victory Pass is a one-time purchase worth 3 games.
 *
 * All credentials stay server-side. PAYPAL_CLIENT_ID / PAYPAL_CLIENT_SECRET
 * are Worker secrets, never bundled into public/.
 */

const LIVE_API_BASE = "https://api-m.paypal.com";
const SANDBOX_API_BASE = "https://api-m.sandbox.paypal.com";
const PRICE_USD_CENTS = 100;

export interface PayPalConfig {
  clientId: string;
  clientSecret: string;
  apiBase: string;
}

export interface PayPalOrder {
  id: string;
  approveUrl: string;
}

export interface PayPalCapture {
  orderId: string;
  captureId: string;
  status: string;
  /** Decimal string as returned by PayPal, e.g. "1.00". */
  amount: string;
  currency: string;
}

export interface PayPalWebhookHeaders {
  transmissionId: string;
  transmissionTime: string;
  certUrl: string;
  authAlgo: string;
  transmissionSig: string;
}

export interface PayPalWebhookEvent {
  id: string;
  eventType: string;
  resource: unknown;
}

export class PayPalApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "PayPalApiError";
    this.status = status;
  }
}

interface CachedToken {
  cacheKey: string;
  value: string;
  expiresAtMs: number;
}

interface PayPalHttpResult {
  ok: boolean;
  status: number;
  data: unknown;
}

let tokenCache: CachedToken | null = null;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function resolvePayPalApiBase(environment: string, override?: string): string {
  const custom = override?.trim();
  if (custom) return custom.replace(/\/+$/, "");
  return environment.trim().toLowerCase() === "live" ? LIVE_API_BASE : SANDBOX_API_BASE;
}

function extractPayPalError(data: unknown): string {
  if (!isRecord(data)) return "unknown error";
  const name = typeof data.name === "string" ? data.name : "error";
  const message = typeof data.message === "string" ? data.message : "";
  return message.length > 0 ? `${name}: ${message}` : name;
}

async function paypalFetch(
  config: PayPalConfig,
  path: string,
  init: RequestInit,
): Promise<PayPalHttpResult> {
  const response = await fetch(`${config.apiBase}${path}`, init);
  let data: unknown = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  return { ok: response.ok, status: response.status, data };
}

async function getAccessToken(config: PayPalConfig): Promise<string> {
  const cacheKey = `${config.apiBase}|${config.clientId}`;
  if (tokenCache && tokenCache.cacheKey === cacheKey && tokenCache.expiresAtMs > Date.now() + 30_000) {
    return tokenCache.value;
  }

  const credentials = btoa(`${config.clientId}:${config.clientSecret}`);
  const result = await paypalFetch(config, "/v1/oauth2/token", {
    method: "POST",
    headers: {
      Authorization: `Basic ${credentials}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });

  if (!result.ok || !isRecord(result.data) || typeof result.data.access_token !== "string") {
    throw new PayPalApiError(
      502,
      `PayPal authentication failed (${result.status}): ${extractPayPalError(result.data)}`,
    );
  }

  const expiresIn = typeof result.data.expires_in === "number" ? result.data.expires_in : 300;
  tokenCache = {
    cacheKey,
    value: result.data.access_token,
    expiresAtMs: Date.now() + expiresIn * 1000,
  };
  return tokenCache.value;
}

function parseOrder(value: unknown): PayPalOrder | null {
  if (!isRecord(value) || typeof value.id !== "string" || !Array.isArray(value.links)) {
    return null;
  }
  for (const link of value.links) {
    if (!isRecord(link)) continue;
    const rel = link.rel;
    const href = link.href;
    if ((rel === "approve" || rel === "payer-action") && typeof href === "string") {
      try {
        const url = new URL(href);
        if (url.protocol === "https:") return { id: value.id, approveUrl: href };
      } catch {
        // Ignore malformed links.
      }
    }
  }
  return null;
}

/** Creates a $1.00 PayPal order and returns the approval URL. */
export async function createPayPalOrder(
  config: PayPalConfig,
  origin: string,
): Promise<PayPalOrder> {
  const token = await getAccessToken(config);

  const payload = {
    intent: "CAPTURE",
    purchase_units: [
      {
        reference_id: "gomoku_victory_pass",
        description: "Gomoku Victory Pass (3 games)",
        amount: { currency_code: "USD", value: "1.00" },
      },
    ],
    payment_source: {
      paypal: {
        experience_context: {
          brand_name: "Gomoku Pro",
          locale: "ko-KR",
          landing_page: "LOGIN",
          shipping_preference: "NO_SHIPPING",
          user_action: "PAY_NOW",
          payment_method_preference: "IMMEDIATE_PAYMENT_REQUIRED",
          return_url: `${origin}/?paypal_return=1`,
          cancel_url: `${origin}/?paypal_canceled=1`,
        },
      },
    },
  };

  const result = await paypalFetch(config, "/v2/checkout/orders", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  if (!result.ok) {
    throw new PayPalApiError(
      result.status,
      `PayPal order creation failed: ${extractPayPalError(result.data)}`,
    );
  }

  const order = parseOrder(result.data);
  if (!order) throw new PayPalApiError(502, "PayPal returned an unexpected order");
  return order;
}

function parseCaptureObject(value: unknown, expectedOrderId: string): PayPalCapture | null {
  if (!isRecord(value)) return null;
  if (value.id !== expectedOrderId) return null;
  if (value.status !== "COMPLETED") return null;

  const units = value.purchase_units;
  if (!Array.isArray(units) || units.length === 0) return null;
  const unit = units[0];
  if (!isRecord(unit)) return null;

  const payments = unit.payments;
  if (!isRecord(payments) || !Array.isArray(payments.captures)) return null;

  for (const raw of payments.captures) {
    if (!isRecord(raw)) continue;
    if (raw.status !== "COMPLETED" || typeof raw.id !== "string") continue;
    const amount = raw.amount;
    if (
      !isRecord(amount) ||
      typeof amount.value !== "string" ||
      typeof amount.currency_code !== "string"
    ) {
      continue;
    }
    return {
      orderId: expectedOrderId,
      captureId: raw.id,
      status: raw.status,
      amount: amount.value,
      currency: amount.currency_code,
    };
  }
  return null;
}

async function getPayPalOrder(
  config: PayPalConfig,
  orderId: string,
): Promise<PayPalCapture | null> {
  const token = await getAccessToken(config);
  const result = await paypalFetch(config, `/v2/checkout/orders/${encodeURIComponent(orderId)}`, {
    method: "GET",
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!result.ok) return null;
  return parseCaptureObject(result.data, orderId);
}

/**
 * Captures an approved order. Idempotent: if PayPal reports the order as
 * already captured, the existing capture is re-read and verified.
 */
export async function capturePayPalOrder(
  config: PayPalConfig,
  orderId: string,
): Promise<PayPalCapture> {
  const token = await getAccessToken(config);
  const result = await paypalFetch(config, `/v2/checkout/orders/${encodeURIComponent(orderId)}/capture`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "PayPal-Request-Id": `capture-${orderId}`,
    },
    body: "{}",
  });

  if (!result.ok) {
    if (result.status === 422) {
      const existing = await getPayPalOrder(config, orderId);
      if (existing) return existing;
    }
    throw new PayPalApiError(
      result.status,
      `PayPal capture failed: ${extractPayPalError(result.data)}`,
    );
  }

  const capture = parseCaptureObject(result.data, orderId);
  if (!capture) throw new PayPalApiError(502, "PayPal returned an unexpected capture");
  return capture;
}

/** Enforces the exact $1.00 USD Victory Pass price. */
export function isVictoryPassCapture(capture: PayPalCapture): boolean {
  if (capture.status !== "COMPLETED") return false;
  if (capture.currency.toUpperCase() !== "USD") return false;
  const cents = Math.round(Number(capture.amount) * 100);
  return Number.isFinite(cents) && cents === PRICE_USD_CENTS;
}

export function parsePayPalWebhookEvent(value: unknown): PayPalWebhookEvent | null {
  if (!isRecord(value)) return null;
  const { id, event_type, resource } = value;
  if (typeof id !== "string" || id.length === 0 || id.length > 200) return null;
  if (typeof event_type !== "string" || event_type.length === 0) return null;
  if (resource === undefined) return null;
  return { id, eventType: event_type, resource };
}

export function readPayPalWebhookHeaders(headers: Headers): PayPalWebhookHeaders | null {
  const transmissionId = headers.get("paypal-transmission-id");
  const transmissionTime = headers.get("paypal-transmission-time");
  const certUrl = headers.get("paypal-cert-url");
  const authAlgo = headers.get("paypal-auth-algo");
  const transmissionSig = headers.get("paypal-transmission-sig");
  if (!transmissionId || !transmissionTime || !certUrl || !authAlgo || !transmissionSig) {
    return null;
  }
  return { transmissionId, transmissionTime, certUrl, authAlgo, transmissionSig };
}

/** Verifies a webhook with PayPal's verify-webhook-signature endpoint. */
export async function verifyPayPalWebhookSignature(
  config: PayPalConfig,
  webhookId: string,
  headers: PayPalWebhookHeaders,
  event: unknown,
): Promise<boolean> {
  if (webhookId.length === 0) return false;
  const token = await getAccessToken(config);

  const result = await paypalFetch(config, "/v1/notifications/verify-webhook-signature", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      auth_algo: headers.authAlgo,
      cert_url: headers.certUrl,
      transmission_id: headers.transmissionId,
      transmission_sig: headers.transmissionSig,
      transmission_time: headers.transmissionTime,
      webhook_id: webhookId,
      webhook_event: event,
    }),
  });

  if (!result.ok || !isRecord(result.data)) return false;
  return result.data.verification_status === "SUCCESS";
}

/** Extracts a capture from a PAYMENT.CAPTURE.COMPLETED webhook resource. */
export function parseWebhookCapture(resource: unknown): PayPalCapture | null {
  if (!isRecord(resource)) return null;
  const captureId = resource.id;
  const status = resource.status;
  if (typeof captureId !== "string" || status !== "COMPLETED") return null;

  const amount = resource.amount;
  if (
    !isRecord(amount) ||
    typeof amount.value !== "string" ||
    typeof amount.currency_code !== "string"
  ) {
    return null;
  }

  const supplementary = resource.supplementary_data;
  const related = isRecord(supplementary) ? supplementary.related_ids : null;
  const orderId = isRecord(related) ? related.order_id : null;
  if (typeof orderId !== "string" || orderId.length === 0) return null;

  return {
    orderId,
    captureId,
    status,
    amount: amount.value,
    currency: amount.currency_code,
  };
}
