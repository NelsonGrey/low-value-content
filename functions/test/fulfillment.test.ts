import { describe, expect, it } from "vitest";
import { fulfillOrder, reconcileOrders } from "../src/fulfillment.js";
import { newPublicToken, PUBLIC_TOKEN_PATTERN, toPublicOrder } from "../src/orders.js";
import { PrintifyAmbiguousError, PrintifyRejectedError } from "../src/printify.js";
import type { Order } from "../src/types.js";
import { fakePrintify, memoryStore } from "./helpers.js";

function order(over: Partial<Order> = {}): Order {
  return {
    id: "cs_test_1",
    publicToken: "t".repeat(32),
    status: "paid",
    lines: [{ productId: "shirt", variantId: "ivory-m", quantity: 1, unitAmount: 3200, printifyProductId: "p1", printifyVariantId: 101 }],
    currency: "usd",
    amountSubtotal: 3200,
    amountShipping: 599,
    amountTax: 0,
    amountTotal: 3799,
    stripePaymentIntentId: "pi_1",
    email: "ada@example.test",
    phone: "+15555550100",
    shippingAddress: { name: "Ada Lovelace", line1: "1 Main St", line2: null, city: "Austin", state: "TX", postalCode: "78701", country: "US" },
    printifyOrderId: null,
    trackingCarrier: null,
    trackingNumber: null,
    trackingUrl: null,
    lastError: null,
    processedEventIds: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...over,
  };
}

async function seeded(over: Partial<Order> = {}) {
  const store = memoryStore();
  await store.createIfAbsent(order(over));
  return { store, printify: fakePrintify() };
}

describe("fulfillOrder", () => {
  it("submits a paid order once and holds it", async () => {
    const { store, printify } = await seeded();
    expect(await fulfillOrder(store, printify, "cs_test_1")).toBe("submitted");
    expect(store.orders.get("cs_test_1")).toMatchObject({ status: "on_hold", printifyOrderId: "pfy-order-1", lastError: null });
    expect(printify.sent).toEqual([]);
  });

  it("does not submit an order that is not paid", async () => {
    const { store, printify } = await seeded({ status: "awaiting_payment" });
    expect(await fulfillOrder(store, printify, "cs_test_1")).toBe("not_paid");
    expect(printify.created).toHaveLength(0);
  });

  it("returns not_paid for an unknown order", async () => {
    const { store, printify } = await seeded();
    expect(await fulfillOrder(store, printify, "cs_missing")).toBe("not_paid");
    expect(printify.created).toHaveLength(0);
  });

  it("reports already_submitted when a Printify order exists and never creates a second", async () => {
    const { store, printify } = await seeded({ status: "on_hold", printifyOrderId: "pfy-existing" });
    expect(await fulfillOrder(store, printify, "cs_test_1")).toBe("already_submitted");
    expect(printify.created).toHaveLength(0);
  });

  it("never auto-retries needs_review", async () => {
    const { store, printify } = await seeded({ status: "needs_review" });
    expect(await fulfillOrder(store, printify, "cs_test_1")).toBe("needs_review");
    expect(printify.created).toHaveLength(0);
  });

  it("records a definite rejection as fulfillment_error without leaking the cause", async () => {
    const { store, printify } = await seeded();
    printify.failWith = new PrintifyRejectedError(422, "Printify rejected order create with HTTP 422");
    expect(await fulfillOrder(store, printify, "cs_test_1")).toBe("failed");
    expect(store.orders.get("cs_test_1")).toMatchObject({ status: "fulfillment_error", lastError: "Printify rejected order create with HTTP 422" });
  });

  it("retries from fulfillment_error", async () => {
    const { store, printify } = await seeded({ status: "fulfillment_error", lastError: "earlier" });
    expect(await fulfillOrder(store, printify, "cs_test_1")).toBe("submitted");
    expect(store.orders.get("cs_test_1")).toMatchObject({ status: "on_hold", lastError: null });
  });

  it("parks an ambiguous failure for review", async () => {
    const { store, printify } = await seeded();
    printify.failWith = new PrintifyAmbiguousError("timeout");
    expect(await fulfillOrder(store, printify, "cs_test_1")).toBe("needs_review");
    expect(store.orders.get("cs_test_1")?.status).toBe("needs_review");
  });

  it("stores only the error class for an unexpected failure, not its message", async () => {
    const { store, printify } = await seeded();
    printify.failWith = new TypeError("ada@example.test 1 Main St");
    expect(await fulfillOrder(store, printify, "cs_test_1")).toBe("needs_review");
    expect(store.orders.get("cs_test_1")?.lastError).toBe("Unexpected error: TypeError");
  });

  it("auto-approve moves to in_production", async () => {
    const { store, printify } = await seeded();
    await fulfillOrder(store, printify, "cs_test_1", { autoApprove: true });
    expect(printify.sent).toEqual(["pfy-order-1"]);
    expect(store.orders.get("cs_test_1")?.status).toBe("in_production");
  });
});

describe("reconcileOrders", () => {
  const stale = Date.now() - 60 * 60 * 1000;

  it("leaves recent orders alone", async () => {
    const { store, printify } = await seeded();
    expect(await reconcileOrders(store, printify)).toEqual({ retried: [], flagged: [] });
    expect(printify.created).toHaveLength(0);
  });

  it("retries a stale fulfillment_error but never a stale needs_review", async () => {
    const store = memoryStore();
    const printify = fakePrintify();
    await store.createIfAbsent(order({ id: "cs_a", status: "fulfillment_error", updatedAt: stale }));
    await store.createIfAbsent(order({ id: "cs_b", status: "needs_review", updatedAt: stale }));
    const result = await reconcileOrders(store, printify);
    expect(result.retried).toEqual(["cs_a"]);
    expect(printify.created.map((o) => o.id)).toEqual(["cs_a"]);
    expect(store.orders.get("cs_b")?.status).toBe("needs_review");
  });
});

describe("public order view", () => {
  it("exposes no contact details, address, tokens or internal ids", () => {
    const view = toPublicOrder(order({ printifyOrderId: "pfy-1", lastError: "internal" }));
    const json = JSON.stringify(view);
    for (const secret of ["ada@example.test", "+15555550100", "1 Main St", "Lovelace", "pfy-1", "internal", "pi_1", "cs_test_1", "t".repeat(32)]) {
      expect(json).not.toContain(secret);
    }
    expect(view.items).toEqual([{ productId: "shirt", variantId: "ivory-m", quantity: 1 }]);
  });

  it("generates tokens that match the accepted pattern and do not repeat", () => {
    const tokens = new Set(Array.from({ length: 50 }, newPublicToken));
    expect(tokens.size).toBe(50);
    for (const t of tokens) expect(t).toMatch(PUBLIC_TOKEN_PATTERN);
  });
});
