// recipe-stock.pg.test.js
// Integrasi PostgreSQL untuk pemotongan stok resep pada POS (Keputusan Pra-UAT 05):
// atomic conditional update, StockMovement OUT dengan snapshot before/after yang
// konsisten dengan CHECK constraint, dan penolakan saat stok tidak mencukupi.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { PrismaClient } from "@prisma/client";

import { createApp } from "../src/app.js";
import { createAccessToken } from "../src/auth/tokens.js";
import { resolveTestDatabase } from "./helpers/pg-test-guard.js";

const pgEnabled = process.env.REQUIRE_PG_TESTS === "1";
if (pgEnabled) {
  resolveTestDatabase(process.env);
}

const SECRET = "test-access-secret-at-least-32-characters";
const now = new Date();
const suffix = randomUUID().replaceAll("-", "").slice(0, 12);

const ids = {
  user: `rs-user-${suffix}`,
  outlet: `rs-outlet-${suffix}`,
  session: `rs-session-${suffix}`,
  product: `rs-product-${suffix}`,
  variant: `rs-variant-${suffix}`,
  item: `rs-item-${suffix}`,
};

const prisma = pgEnabled
  ? new PrismaClient({
      datasources: {
        db: { url: process.env.TEST_DATABASE_URL },
      },
    })
  : null;

const suite = pgEnabled ? describe : describe.skip;
let app;
let accessToken;

async function seedBase() {
  await prisma.user.create({
    data: {
      id: ids.user,
      name: "Recipe Stock Integration Test",
      email: `${ids.user}@seroo.test`,
      passwordHash: "not-used-by-test",
    },
  });
  await prisma.outlet.create({
    data: { id: ids.outlet, code: `RS-${suffix}`, name: "Recipe Stock Test Outlet" },
  });
  await prisma.outletMembership.create({
    data: { userId: ids.user, outletId: ids.outlet, role: "CREW" },
  });
  await prisma.authSession.create({
    data: {
      id: ids.session,
      userId: ids.user,
      expiresAt: new Date(now.getTime() + 60 * 60 * 1000),
      lastSeenAt: now,
    },
  });
  await prisma.product.create({
    data: {
      id: ids.product,
      name: `Recipe Stock Product ${suffix}`,
      category: "Integration Test",
      isActive: true,
    },
  });
  await prisma.productVariant.create({
    data: {
      id: ids.variant,
      productId: ids.product,
      name: "Medium",
      price: "12000.00",
      isActive: true,
    },
  });
  await prisma.inventoryItem.create({
    data: { id: ids.item, name: `Teh Tarik Base ${suffix}`, unit: "gram" },
  });
  await prisma.recipeItem.create({
    data: {
      productVariantId: ids.variant,
      inventoryItemId: ids.item,
      quantity: "100.000",
    },
  });
  await prisma.outletProductAvailability.create({
    data: {
      outletId: ids.outlet,
      productId: ids.product,
      isAvailable: true,
      updatedById: ids.user,
    },
  });
}

async function setStock(quantity) {
  await prisma.outletStock.upsert({
    where: { outletId_inventoryItemId: { outletId: ids.outlet, inventoryItemId: ids.item } },
    update: { quantity },
    create: {
      outletId: ids.outlet,
      inventoryItemId: ids.item,
      quantity,
      minimumQuantity: "0.000",
    },
  });
}

function orderPayload() {
  return {
    clientTransactionId: randomUUID(),
    recordedOffline: false,
    paymentMethod: "CASH",
    items: [
      {
        productVariantId: ids.variant,
        quantity: 1,
        expectedVariantPrice: "12000.00",
        addOns: [],
      },
    ],
  };
}

function postOrder() {
  return app.request(`/api/v1/outlets/${ids.outlet}/orders`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(orderPayload()),
  });
}

async function movement(orderNumber) {
  return prisma.stockMovement.findFirst({
    where: {
      outletId: ids.outlet,
      inventoryItemId: ids.item,
      referenceCode: orderNumber,
    },
  });
}

async function countMovements() {
  return prisma.stockMovement.count({
    where: { outletId: ids.outlet, inventoryItemId: ids.item },
  });
}

async function countOrders() {
  return prisma.order.count({ where: { outletId: ids.outlet } });
}

async function stockQuantity() {
  const stock = await prisma.outletStock.findUnique({
    where: { outletId_inventoryItemId: { outletId: ids.outlet, inventoryItemId: ids.item } },
  });
  return stock?.quantity.toFixed(3) ?? null;
}

async function cleanup() {
  // Urutan mengikuti foreign-key dependency.
  await prisma.stockMovement.deleteMany({ where: { outletId: ids.outlet } });
  await prisma.order.deleteMany({ where: { outletId: ids.outlet } });
  await prisma.recipeItem.deleteMany({ where: { inventoryItemId: ids.item } });
  await prisma.outletStock.deleteMany({ where: { outletId: ids.outlet } });
  await prisma.outletProductAvailability.deleteMany({ where: { outletId: ids.outlet } });
  await prisma.inventoryItem.deleteMany({ where: { id: ids.item } });
  await prisma.productVariant.deleteMany({ where: { id: ids.variant } });
  await prisma.product.deleteMany({ where: { id: ids.product } });
  await prisma.auditLog.deleteMany({ where: { outletId: ids.outlet } });
  await prisma.outletMembership.deleteMany({ where: { outletId: ids.outlet } });
  await prisma.authSession.deleteMany({ where: { id: ids.session } });
  await prisma.outlet.deleteMany({ where: { id: ids.outlet } });
  await prisma.user.deleteMany({ where: { id: ids.user } });
}

suite("Recipe stock deduction (PostgreSQL)", () => {
  before(async () => {
    await prisma.$connect();
    await seedBase();
    app = createApp({
      prisma,
      authConfig: { accessTokenSecret: SECRET },
      posOptions: { now: () => now },
    });
    accessToken = createAccessToken({
      userId: ids.user,
      sessionId: ids.session,
      secret: SECRET,
      now,
    });
  });

  after(async () => {
    try {
      await cleanup();
    } finally {
      await prisma.$disconnect();
    }
  });
  it("memotong stok sesuai resep dan mencatat StockMovement OUT yang konsisten", async () => {
    await setStock("1000.000");

    const response = await postOrder();
    const body = await response.json();

    assert.equal(response.status, 201, `order harus dibuat: ${JSON.stringify(body)}`);
    assert.equal(await stockQuantity(), "900.000");

    const move = await movement(body.data.order.orderNumber);
    assert.ok(move, "StockMovement OUT harus tercipta");
    assert.equal(move.type, "OUT");
    assert.equal(move.quantity.toFixed(3), "-100.000");
    assert.equal(move.quantityBefore.toFixed(3), "1000.000");
    assert.equal(move.quantityAfter.toFixed(3), "900.000");
    assert.equal(
      move.quantityAfter.minus(move.quantityBefore).toFixed(3),
      move.quantity.toFixed(3),
      "snapshot harus memenuhi CHECK quantityAfter - quantityBefore = quantity",
    );
    assert.equal(move.referenceCode, body.data.order.orderNumber);
  });

  it("menerima transaksi saat stok tepat sama dengan kebutuhan", async () => {
    await setStock("100.000");

    const response = await postOrder();
    const body = await response.json();

    assert.equal(response.status, 201, `order harus dibuat: ${JSON.stringify(body)}`);
    assert.equal(await stockQuantity(), "0.000");
    assert.equal(
      (await movement(body.data.order.orderNumber)).quantityAfter.toFixed(3),
      "0.000",
    );
  });

  it("menolak transaksi 409 saat stok kurang tanpa order atau movement", async () => {
    await setStock("50.000");
    const movementsBefore = await countMovements();
    const ordersBefore = await countOrders();

    const response = await postOrder();
    const body = await response.json();

    assert.equal(response.status, 409);
    assert.equal(body.error.code, "INSUFFICIENT_STOCK");
    assert.equal(await stockQuantity(), "50.000", "stok tidak boleh berubah");
    assert.equal(await countMovements(), movementsBefore, "tidak boleh ada StockMovement baru");
    assert.equal(await countOrders(), ordersBefore, "tidak boleh ada order tersimpan");
  });

  it("menolak transaksi saat OutletStock belum memiliki record untuk bahan resep", async () => {
    // Sengaja menghapus saldo outlet: resep ada tetapi saldo belum dicatat.
    await prisma.outletStock.deleteMany({
      where: { outletId: ids.outlet, inventoryItemId: ids.item },
    });
    const movementsBefore = await countMovements();
    const ordersBefore = await countOrders();

    const response = await postOrder();
    const body = await response.json();

    assert.equal(response.status, 409);
    assert.equal(body.error.code, "INSUFFICIENT_STOCK");
    assert.equal(await stockQuantity(), null);
    assert.equal(await countOrders(), ordersBefore);
    assert.equal(await countMovements(), movementsBefore);
  });

  it("menserialisasi dua transaksi bersamaan sehingga stok tidak negatif", async () => {
    await setStock("150.000");
    const movementsBefore = await countMovements();
    const ordersBefore = await countOrders();

    const results = await Promise.all([postOrder(), postOrder()]);
    const statuses = results.map((response) => response.status).sort();

    assert.deepEqual(statuses, [201, 409], "tepat satu transaksi harus berhasil");
    assert.equal(await stockQuantity(), "50.000", "stok akhir 150 - 100");
    assert.equal(await countMovements(), movementsBefore + 1);
    assert.equal(await countOrders(), ordersBefore + 1, "hanya satu order baru tersimpan");
  });
});

