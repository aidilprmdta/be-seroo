import test from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { createShopeeFoodRoutes } from "../src/shopee-food/routes.js";

function createPrisma() {
  return {
    outletMembership: {
      findUnique: async () => ({ role: "MANAGER", outlet: { isActive: true } }),
    },
    shopeeFoodOrder: {
      findFirst: async ({ where }) =>
        where.id === "sp-1"
          ? {
              id: "sp-1",
              outletId: "outlet-a",
              orderId: "order-1",
              platformOrderId: "SM-1",
              platformStatus: "PENDING",
              totalAmount: { toString: () => "25000.00" },
              items: [],
              createdAt: new Date("2026-01-01T00:00:00Z"),
              order: { payments: [] },
            }
          : null,
    },
  };
}

function createApp() {
  const authenticate = async (c, next) => {
    c.set("auth", { userId: "user-1", sessionId: "session-1" });
    await next();
  };
  const app = new Hono();
  app.onError((error, c) =>
    c.json(
      { success: false, error: { code: error.code ?? "INTERNAL", message: error.message } },
      error.statusCode ?? error.status ?? 500,
    ),
  );
  app.route(
    "/api/v1/outlets",
    createShopeeFoodRoutes({
      prisma: createPrisma(),
      authenticationMiddleware: authenticate,
    }),
  );
  return app;
}

test("ShopeeFood detail memakai namespace /shopee-orders dan tidak tertimpa POS", async () => {
  const app = createApp();

  const response = await app.request("/api/v1/outlets/outlet-a/shopee-orders/sp-1");
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.data.order.platformOrderId, "SM-1");

  const legacyPath = await app.request("/api/v1/outlets/outlet-a/orders/sp-1");
  assert.equal(legacyPath.status, 404);
});

test("ShopeeFood detail order lain tetap 404 dari handler ShopeeFood", async () => {
  const app = createApp();
  const response = await app.request("/api/v1/outlets/outlet-a/shopee-orders/sp-404");
  const body = await response.json();

  assert.equal(response.status, 404);
  assert.equal(body.error.code, "ORDER_NOT_FOUND");
});
