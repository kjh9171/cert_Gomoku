import test from "node:test";
import assert from "node:assert/strict";

import {
  capturePayPalOrder,
  createPayPalOrder,
  isVictoryPassCapture,
  parsePayPalWebhookEvent,
  parseWebhookCapture,
  resolvePayPalApiBase,
  verifyPayPalWebhookSignature,
} from "../src/worker/paypal.ts";

const CONFIG = {
  clientId: "test-client",
  clientSecret: "test-secret",
  apiBase: "https://api-m.sandbox.paypal.com",
};

async function withMockFetch(handler, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init) => handler(String(input), init);
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("resolvePayPalApiBase selects live, sandbox and test override", () => {
  assert.equal(resolvePayPalApiBase("live"), "https://api-m.paypal.com");
  assert.equal(resolvePayPalApiBase("LIVE"), "https://api-m.paypal.com");
  assert.equal(resolvePayPalApiBase("sandbox"), "https://api-m.sandbox.paypal.com");
  assert.equal(
    resolvePayPalApiBase("sandbox", "http://127.0.0.1:8899/"),
    "http://127.0.0.1:8899",
  );
});

test("createPayPalOrder requests a $1 order and returns the approval link", async () => {
  const calls = [];
  await withMockFetch(
    async (url, init) => {
      calls.push({ url, init });
      if (url.endsWith("/v1/oauth2/token")) {
        return jsonResponse({ access_token: "token-1", expires_in: 3600 });
      }
      if (url.endsWith("/v2/checkout/orders")) {
        return jsonResponse({
          id: "ORDER123",
          status: "PAYER_ACTION_REQUIRED",
          links: [
            { rel: "self", href: "https://api-m.sandbox.paypal.com/v2/checkout/orders/ORDER123" },
            { rel: "payer-action", href: "https://www.sandbox.paypal.com/checkoutnow?token=ORDER123" },
          ],
        });
      }
      throw new Error(`unexpected URL ${url}`);
    },
    async () => {
      const order = await createPayPalOrder(
        { ...CONFIG, clientId: "client-create" },
        "https://game.example",
      );
      assert.deepEqual(order, {
        id: "ORDER123",
        approveUrl: "https://www.sandbox.paypal.com/checkoutnow?token=ORDER123",
      });
    },
  );

  const tokenCall = calls.find((call) => call.url.endsWith("/v1/oauth2/token"));
  assert.ok(tokenCall);
  assert.match(tokenCall.init.headers.Authorization, /^Basic /);

  const orderCall = calls.find((call) => call.url.endsWith("/v2/checkout/orders"));
  assert.ok(orderCall);
  assert.equal(orderCall.init.headers.Authorization, "Bearer token-1");
  const payload = JSON.parse(orderCall.init.body);
  assert.equal(payload.intent, "CAPTURE");
  assert.equal(payload.purchase_units[0].amount.currency_code, "USD");
  assert.equal(payload.purchase_units[0].amount.value, "1.00");
  assert.equal(
    payload.payment_source.paypal.experience_context.return_url,
    "https://game.example/?paypal_return=1",
  );
});

test("capturePayPalOrder parses a completed capture", async () => {
  await withMockFetch(
    async (url) => {
      if (url.endsWith("/v1/oauth2/token")) {
        return jsonResponse({ access_token: "token-2", expires_in: 3600 });
      }
      if (url.endsWith("/v2/checkout/orders/ORDER123/capture")) {
        return jsonResponse({
          id: "ORDER123",
          status: "COMPLETED",
          purchase_units: [
            {
              payments: {
                captures: [
                  {
                    id: "CAP123",
                    status: "COMPLETED",
                    amount: { value: "1.00", currency_code: "USD" },
                  },
                ],
              },
            },
          ],
        });
      }
      throw new Error(`unexpected URL ${url}`);
    },
    async () => {
      const capture = await capturePayPalOrder(
        { ...CONFIG, clientId: "client-capture" },
        "ORDER123",
      );
      assert.deepEqual(capture, {
        orderId: "ORDER123",
        captureId: "CAP123",
        status: "COMPLETED",
        amount: "1.00",
        currency: "USD",
      });
      assert.equal(isVictoryPassCapture(capture), true);
    },
  );
});

test("isVictoryPassCapture enforces the $1.00 USD price", () => {
  const base = {
    orderId: "ORDER123",
    captureId: "CAP123",
    status: "COMPLETED",
    amount: "1.00",
    currency: "USD",
  };
  assert.equal(isVictoryPassCapture(base), true);
  assert.equal(isVictoryPassCapture({ ...base, amount: "0.01" }), false);
  assert.equal(isVictoryPassCapture({ ...base, amount: "10.00" }), false);
  assert.equal(isVictoryPassCapture({ ...base, currency: "KRW" }), false);
  assert.equal(isVictoryPassCapture({ ...base, status: "PENDING" }), false);
  assert.equal(isVictoryPassCapture({ ...base, amount: "not-a-number" }), false);
});

test("PayPal webhook signature verification and event parsing", async () => {
  const headers = {
    transmissionId: "tx-1",
    transmissionTime: "2026-01-01T00:00:00Z",
    certUrl: "https://api.paypal.com/cert.pem",
    authAlgo: "SHA256withRSA",
    transmissionSig: "sig",
  };

  let status = "SUCCESS";
  await withMockFetch(
    async (url) => {
      if (url.endsWith("/v1/oauth2/token")) {
        return jsonResponse({ access_token: "token-3", expires_in: 3600 });
      }
      if (url.endsWith("/v1/notifications/verify-webhook-signature")) {
        return jsonResponse({ verification_status: status });
      }
      throw new Error(`unexpected URL ${url}`);
    },
    async () => {
      const event = { id: "WH-1", event_type: "PAYMENT.CAPTURE.COMPLETED", resource: {} };
      assert.equal(
        await verifyPayPalWebhookSignature(
          { ...CONFIG, clientId: "client-webhook" },
          "WH-ID",
          headers,
          event,
        ),
        true,
      );
      status = "FAILURE";
      assert.equal(
        await verifyPayPalWebhookSignature(
          { ...CONFIG, clientId: "client-webhook" },
          "WH-ID",
          headers,
          event,
        ),
        false,
      );
    },
  );
});

test("webhook event and capture resource parsing", () => {
  const event = parsePayPalWebhookEvent({
    id: "WH-1",
    event_type: "PAYMENT.CAPTURE.COMPLETED",
    resource: {},
  });
  assert.ok(event);
  assert.equal(event.id, "WH-1");
  assert.equal(event.eventType, "PAYMENT.CAPTURE.COMPLETED");

  const capture = parseWebhookCapture({
    id: "CAP123",
    status: "COMPLETED",
    amount: { value: "1.00", currency_code: "USD" },
    supplementary_data: { related_ids: { order_id: "ORDER123" } },
  });
  assert.deepEqual(capture, {
    orderId: "ORDER123",
    captureId: "CAP123",
    status: "COMPLETED",
    amount: "1.00",
    currency: "USD",
  });

  assert.equal(parseWebhookCapture({ id: "CAP123", status: "PENDING" }), null);
  assert.equal(parsePayPalWebhookEvent(null), null);
});
