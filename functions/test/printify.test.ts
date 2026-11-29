import { describe, expect, it, vi } from "vitest";
import { buildOrderPayload, PrintifyAmbiguousError, PrintifyRejectedError, printifyClient } from "../src/printify.js";
import type { Order } from "../src/types.js";

const base: Order = {
  id: "cs_test_abcdefghijklmnop",
  publicToken: "t".repeat(32),
  status: "paid",
  lines: [{ productId: "shirt", variantId: "ivory-m", quantity: 2, unitAmount: 3200, printifyProductId: "p1", printifyVariantId: 101 }],
  currency: "usd",
  amountSubtotal: 6400,
  amountShipping: 599,
  amountTax: 0,
  amountTotal: 6999,
  stripePaymentIntentId: "pi_1",
  email: "ada@example.test",
  phone: null,
  shippingAddress: { name: "Ada", line1: "1 Main St", line2: null, city: "Austin", state: "TX", postalCode: "78701", country: "US" },
  printifyOrderId: null,
  trackingCarrier: null,
  trackingNumber: null,
  trackingUrl: null,
  lastError: null,
  processedEventIds: [],
  createdAt: 1,
  updatedAt: 1,
};

const res = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status });

function client(fetchImpl: typeof fetch) {
  return printifyClient({ token: "tok", shopId: "shop 1", fetchImpl, timeoutMs: 1000 });
}

describe("buildOrderPayload", () => {
  it("uses the Checkout Session id as external_id and maps lines", () => {
    const p = buildOrderPayload(base);
    expect(p.external_id).toBe(base.id);
    expect(p.line_items).toEqual([{ product_id: "p1", variant_id: 101, quantity: 2 }]);
  });

  it("handles single-word and multi-word names", () => {
    expect(buildOrderPayload(base).address_to).toMatchObject({ first_name: "Ada", last_name: "Ada", phone: "", address2: "" });
    const multi = buildOrderPayload({ ...base, shippingAddress: { ...base.shippingAddress!, name: "Ada King Lovelace" } });
    expect(multi.address_to).toMatchObject({ first_name: "Ada", last_name: "King Lovelace" });
  });

  it("refuses to build without an address or email", () => {
    expect(() => buildOrderPayload({ ...base, shippingAddress: null })).toThrow();
    expect(() => buildOrderPayload({ ...base, email: null })).toThrow();
  });
});

describe("printifyClient", () => {
  it("returns the new order id and sends auth and an encoded shop id", async () => {
    const f = vi.fn(async () => res(200, { id: "pfy-9" }));
    expect(await client(f as never).createOrder(base)).toEqual({ id: "pfy-9" });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.printify.com/v1/shops/shop%201/orders.json");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer tok");
  });

  it("treats an HTTP error as a definite rejection and keeps the body out of the message", async () => {
    const f = vi.fn(async () => res(422, { error: "bad address ada@example.test" }));
    const err = await client(f as never).createOrder(base).catch((e) => e);
    expect(err).toBeInstanceOf(PrintifyRejectedError);
    expect(err.message).toBe("Printify rejected order create with HTTP 422");
  });

  it("treats a network failure as ambiguous", async () => {
    const f = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    await expect(client(f as never).createOrder(base)).rejects.toBeInstanceOf(PrintifyAmbiguousError);
  });

  it("treats a 200 without an id as ambiguous", async () => {
    await expect(client((async () => res(200, {})) as never).createOrder(base)).rejects.toBeInstanceOf(PrintifyAmbiguousError);
    await expect(client((async () => new Response("not json", { status: 200 })) as never).createOrder(base)).rejects.toBeInstanceOf(PrintifyAmbiguousError);
  });

  it("sendToProduction rejects on HTTP error and succeeds otherwise", async () => {
    await expect(client((async () => res(200)) as never).sendToProduction("o/1")).resolves.toBeUndefined();
    await expect(client((async () => res(500)) as never).sendToProduction("o1")).rejects.toBeInstanceOf(PrintifyRejectedError);
  });
});
