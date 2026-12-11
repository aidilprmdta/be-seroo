// Uji endpoint hapus master bahan baku (Admin Pusat).
// Aturan utama: bahan yang sudah dipakai data operasional tidak boleh dihapus permanen.
import assert from "node:assert/strict";
import test from "node:test";
import { Hono } from "hono";
import { createInventoryItemRoutes } from "../src/inventory/adminItemRoutes.js";

const ITEM = { id: "item-1", name: "Teh Tarik Base", unit: "gram" };

function createFixture(usage = {}, item = ITEM) {
  const counts = {
    stocks: 0,
    movements: 0,
    requestItems: 0,
    outletRequestItems: 0,
    wasteRecords: 0,
    lossReports: 0,
    recipeItems: 0,
    ...usage,
  };
  const calls = { deleted: 0, audits: 0 };

  const prisma = {
    outletMembership: { findFirst: async () => ({ id: "membership-admin" }) },
    inventoryItem: {
      findUnique: async ({ where }) =>
        item && where.id === item.id ? { ...item, _count: counts } : null,
      delete: async () => {
        calls.deleted += 1;
        return item;
      },
    },
    auditLog: {
      create: async ({ data }) => {
        calls.audits += 1;
        return data;
      },
    },
  };

  const app = new Hono();
  app.onError((error, c) =>
    c.json(
      { success: false, error: { code: error.code ?? "ERROR", message: error.message } },
      error.status ?? 500,
    ),
  );
  app.route(
    "/api/v1/inventory-items",
    createInventoryItemRoutes({
      prisma,
      accessTokenSecret: "test-secret",
      authenticationMiddleware: async (c, next) => {
        c.set("auth", { userId: "admin", sessionId: "session-admin" });
        await next();
      },
    }),
  );

  return { app, calls };
}

test("bahan baku tanpa pemakaian dihapus permanen dan tercatat di audit", async () => {
  const { app, calls } = createFixture();
  const response = await app.request("/api/v1/inventory-items/item-1", {
    method: "DELETE",
  });
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.data.deletedId, "item-1");
  assert.equal(calls.deleted, 1);
  assert.equal(calls.audits, 1);
});

test("bahan baku yang masih dipakai stok ditolak 409 dan tidak dihapus", async () => {
  const { app, calls } = createFixture({ stocks: 2, recipeItems: 1 });
  const response = await app.request("/api/v1/inventory-items/item-1", {
    method: "DELETE",
  });
  const body = await response.json();

  assert.equal(response.status, 409);
  assert.equal(body.error.code, "ITEM_IN_USE");
  assert.match(body.error.message, /stok outlet, resep produk/);
  assert.equal(calls.deleted, 0);
});

test("bahan baku yang tidak ada mengembalikan 404", async () => {
  const { app, calls } = createFixture();
  const response = await app.request("/api/v1/inventory-items/item-404", {
    method: "DELETE",
  });

  assert.equal(response.status, 404);
  assert.equal(calls.deleted, 0);
});
