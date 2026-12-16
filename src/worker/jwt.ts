/**
 * Dependency-free JWT (HS256) helpers built on the Web Crypto API.
 * Used for short-lived Victory Pass tokens; no payment provider logic here.
 */
import type { JwtPassPayload } from "./types";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const JWT_HEADER = { alg: "HS256", typ: "JWT" } as const;
const DEFAULT_TTL_SECONDS = 60 * 60 * 24 * 7;
const MAX_TOKEN_LENGTH = 4096;

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i] as number);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlToBytes(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new Error("Invalid base64url input");
  }
  const padded = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function getSigningKey(secret: string): Promise<CryptoKey> {
  if (secret.length === 0) {
    throw new Error("JWT_SECRET is not configured");
  }
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePayload(value: unknown, now: number): JwtPassPayload | null {
  if (!isRecord(value)) return null;

  const { passId, iat, exp } = value;
  if (typeof passId !== "string" || passId.length === 0 || passId.length > 200) {
    return null;
  }
  if (typeof iat !== "number" || !Number.isFinite(iat)) return null;
  if (typeof exp !== "number" || !Number.isFinite(exp)) return null;

  // Reject expired tokens, tokens issued in the future and nonsense lifetimes.
  if (exp <= now) return null;
  if (iat > now + 60) return null;
  if (exp <= iat) return null;

  return { passId, iat: Math.floor(iat), exp: Math.floor(exp) };
}

/** Issues a signed HS256 pass token. */
export async function signPassToken(
  passId: string,
  secret: string,
  ttlSeconds: number = DEFAULT_TTL_SECONDS,
): Promise<string> {
  if (passId.length === 0) throw new Error("passId is required");
  if (!Number.isInteger(ttlSeconds) || ttlSeconds <= 0) {
    throw new Error("ttlSeconds must be a positive integer");
  }

  const now = Math.floor(Date.now() / 1000);
  const payload: JwtPassPayload = { passId, iat: now, exp: now + ttlSeconds };

  const encodedHeader = bytesToBase64Url(encoder.encode(JSON.stringify(JWT_HEADER)));
  const encodedPayload = bytesToBase64Url(encoder.encode(JSON.stringify(payload)));
  const signingInput = `${encodedHeader}.${encodedPayload}`;

  const key = await getSigningKey(secret);
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(signingInput));
  return `${signingInput}.${bytesToBase64Url(new Uint8Array(signature))}`;
}

/**
 * Verifies signature, algorithm, shape and expiry.
 * Returns null for any invalid token instead of throwing (fail closed).
 */
export async function verifyPassToken(
  token: string,
  secret: string,
): Promise<JwtPassPayload | null> {
  try {
    if (token.length === 0 || token.length > MAX_TOKEN_LENGTH || secret.length === 0) {
      return null;
    }

    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const [encodedHeader, encodedPayload, encodedSignature] = parts;
    if (!encodedHeader || !encodedPayload || !encodedSignature) return null;

    const header: unknown = JSON.parse(decoder.decode(base64UrlToBytes(encodedHeader)));
    if (!isRecord(header) || header.alg !== "HS256") return null;

    const key = await getSigningKey(secret);
    const signature = base64UrlToBytes(encodedSignature);
    const valid = await crypto.subtle.verify(
      "HMAC",
      key,
      signature,
      encoder.encode(`${encodedHeader}.${encodedPayload}`),
    );
    if (!valid) return null;

    const payload: unknown = JSON.parse(decoder.decode(base64UrlToBytes(encodedPayload)));
    return parsePayload(payload, Math.floor(Date.now() / 1000));
  } catch {
    return null;
  }
}
