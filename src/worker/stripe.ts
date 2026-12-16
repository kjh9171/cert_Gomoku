/**
 * Stripe integration: Checkout Session creation, session lookup and
 * constant-time webhook signature verification using Web Crypto.
 */
import type { StripeCheckoutSession } from "./types";

const encoder = new TextEncoder();
const STRIPE_API = "https://api.stripe.com/v1";
const PRICE_USD_CENTS = 100;
export const PASS_PRODUCT = "gomoku_victory_pass";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) {
    return null;
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

/**
 * Verifies the `Stripe-Signature` header (t=<unix>,v1=<hex hmac>,...).
 * Uses crypto.subtle.verify so the MAC comparison is constant-time.
 * Returns false for malformed headers, stale timestamps or bad signatures.
 */
export async function verifyStripeWebhookSignature(
  rawBody: Uint8Array,
  signatureHeader: string | null,
  webhookSecret: string,
  toleranceSeconds = 300,
): Promise<boolean> {
  if (!signatureHeader || webhookSecret.length === 0) return false;

  let timestamp: string | null = null;
  const signatures: string[] = [];

  for (const element of signatureHeader.split(",")) {
    const separator = element.indexOf("=");
    if (separator === -1) continue;
    const key = element.slice(0, separator).trim();
    const value = element.slice(separator + 1).trim();
    if (key === "t" && value.length > 0) timestamp = value;
    if (key === "v1" && value.length > 0) signatures.push(value);
  }

  if (timestamp === null || signatures.length === 0) return false;

  const timestampNumber = Number(timestamp);
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isInteger(timestampNumber)) return false;
  if (Math.abs(now - timestampNumber) > toleranceSeconds) return false;

  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(webhookSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );

  const prefix = encoder.encode(`${timestamp}.`);
  const signedPayload = new Uint8Array(prefix.length + rawBody.length);
  signedPayload.set(prefix, 0);
  signedPayload.set(rawBody, prefix.length);

  for (const signature of signatures) {
    const signatureBytes = hexToBytes(signature);
    if (!signatureBytes) continue;
    const valid = await crypto.subtle.verify("HMAC", key, signatureBytes, signedPayload);
    if (valid) return true;
  }

  return false;
}

/** Narrows an untrusted Stripe object into StripeCheckoutSession. */
export function parseStripeCheckoutSession(value: unknown): StripeCheckoutSession | null {
  if (!isRecord(value)) return null;
  const { id, object, mode, payment_status, status, amount_total, currency, metadata } = value;
  if (typeof id !== "string" || id.length === 0) return null;

  let parsedMetadata: Record<string, string> | null = null;
  if (isRecord(metadata)) {
    parsedMetadata = {};
    for (const [key, entry] of Object.entries(metadata)) {
      if (typeof entry === "string") parsedMetadata[key] = entry;
    }
  }

  return {
    id,
    object: typeof object === "string" ? object : "checkout.session",
    mode: typeof mode === "string" ? mode : null,
    payment_status: typeof payment_status === "string" ? payment_status : "unknown",
    status: typeof status === "string" ? status : null,
    amount_total: typeof amount_total === "number" ? amount_total : null,
    currency: typeof currency === "string" ? currency : null,
    metadata: parsedMetadata,
  };
}

/** A session can grant a pass only if it is a completed $1 payment of our product. */
export function isPaidVictoryPassSession(session: StripeCheckoutSession): boolean {
  return (
    session.payment_status === "paid" &&
    session.status === "complete" &&
    session.mode === "payment" &&
    session.amount_total === PRICE_USD_CENTS &&
    session.currency === "usd" &&
    session.metadata?.["product"] === PASS_PRODUCT
  );
}

/** Creates a Stripe Checkout Session for the $1.00 Victory Pass. */
export async function createStripeCheckoutSession(
  secretKey: string,
  origin: string,
): Promise<{ id: string; url: string }> {
  if (secretKey.length === 0) throw new Error("STRIPE_SECRET_KEY is not configured");

  const params = new URLSearchParams();
  params.append("mode", "payment");
  params.append("success_url", `${origin}/?session_id={CHECKOUT_SESSION_ID}`);
  params.append("cancel_url", `${origin}/?canceled=1`);
  params.append("line_items[0][price_data][currency]", "usd");
  params.append("line_items[0][price_data][unit_amount]", String(PRICE_USD_CENTS));
  params.append("line_items[0][price_data][product_data][name]", "Gomoku Victory Pass (3 Games)");
  params.append(
    "line_items[0][price_data][product_data][description]",
    "AI handicap mode + golden move hint + unlimited undo for 3 games",
  );
  params.append("line_items[0][quantity]", "1");
  params.append("metadata[product]", PASS_PRODUCT);
  params.append("metadata[version]", "1");

  const response = await fetch(`${STRIPE_API}/checkout/sessions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${secretKey}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: params.toString(),
  });

  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`Stripe checkout error (${response.status}): ${detail.slice(0, 300)}`);
  }

  const data: unknown = await response.json();
  if (!isRecord(data) || typeof data.id !== "string" || typeof data.url !== "string") {
    throw new Error("Stripe returned an unexpected checkout session");
  }
  return { id: data.id, url: data.url };
}

/** Looks up a Checkout Session directly from Stripe (webhook race fallback). */
export async function retrieveStripeSession(
  secretKey: string,
  sessionId: string,
): Promise<StripeCheckoutSession | null> {
  if (secretKey.length === 0) return null;

  const response = await fetch(`${STRIPE_API}/checkout/sessions/${encodeURIComponent(sessionId)}`, {
    method: "GET",
    headers: { Authorization: `Bearer ${secretKey}` },
  });
  if (!response.ok) return null;

  const data: unknown = await response.json();
  return parseStripeCheckoutSession(data);
}
