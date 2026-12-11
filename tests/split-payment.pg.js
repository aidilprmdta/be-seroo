// split-payment.pg.js
// Real PostgreSQL integration tests for POS split payments.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { PrismaClient } from "@prisma/client";

import { createApp } from "../src/app.js";
import { createAccessToken } from "../src/auth/tokens.js";
import { resolveTestDatabase } from "./helpers/pg-test-guard.js";

resolveTestDatabase(process.env);

const SECRET = "test-access-secret-at-least-32-characters";
const now = new Date();
const suffix = randomUUID().replaceAll("-", "").slice(0, 12);

const ids = {
  user: `sp-user-${suffix}`,
  outlet: `sp-outlet-${suffix}`,
  session: `sp-session-${suffix}`,
  product: `sp-product-${suffix}`,
  variant: `sp-variant-${suffix}`,
  addOn: `sp-addon-${suffix}`,
};

const prisma = new PrismaClient({
  datasources: {
    db: {
      url: process.env.TEST_DATABASE_URL,
    },
  },
});

let connected = false;
let app;
let accessToken;

async function seed() {
  await prisma.user.create({
    data: {
      id: ids.user,
      name: "Split Payment Integration Test",
      email: `${ids.user}@seroo.test`,
      passwordHash: "not-used-by-test",
    },
  });

  await prisma.outlet.create({
    data: {
      id: ids.outlet,
      code: `SP-${suffix}`,
      name: "Split Payment Test Outlet",
    },
  });

  await prisma.outletMembership.create({
    data: {
      userId: ids.user,
      outletId: ids.outlet,
      role: "CREW",
    },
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
      name: `Split Payment Product ${suffix}`,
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

  await prisma.addOn.create({
    data: {
      id: ids.addOn,
      name: `Split Payment Add-on ${suffix}`,
      price: "3000.00",
      isActive: true,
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

  app = createApp({
    prisma,
    authConfig: {
      accessTokenSecret: SECRET,
    },
    posOptions: {
      now: () => now,
    },
  });

  accessToken = createAccessToken({
    userId: ids.user,
    sessionId: ids.session,
    secret: SECRET,
    now,
  });
}

async function cleanup() {
  // Urutan mengikuti foreign-key dependency.
  await prisma.order.deleteMany({
    where: { outletId: ids.outlet },
  });

  await prisma.outletProductAvailability.deleteMany({
    where: { outletId: ids.outlet },
  });

  await prisma.outletMembership.deleteMany({
    where: { outletId: ids.outlet },
  });

  await prisma.authSession.deleteMany({
    where: { id: ids.session },
  });

  await prisma.productVariant.deleteMany({
    where: { id: ids.variant },
  });

  await prisma.addOn.deleteMany({
    where: { id: ids.addOn },
  });

  await prisma.product.deleteMany({
    where: { id: ids.product },
  });

  await prisma.outlet.deleteMany({
    where: { id: ids.outlet },
  });

  await prisma.user.deleteMany({
    where: { id: ids.user },
  });
}

function orderPayload(clientTransactionId, payments, paymentMethod = "SPLIT") {
  return {
    clientTransactionId,
    recordedOffline: false,
    paymentMethod,
    payments,
    items: [
      {
        productVariantId: ids.variant,
        quantity: 2,
        expectedVariantPrice: "12000.00",
        addOns: [
          {
            addOnId: ids.addOn,
            quantity: 1,
            expectedUnitPrice: "3000.00",
          },
        ],
      },
    ],
  };
}

async function postOrder(payload) {
  return app.request(`/api/v1/outlets/${ids.outlet}/orders`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(payload),
  });
}

async function findOrder(clientTransactionId) {
  return prisma.order.findFirst({
    where: {
      outletId: ids.outlet,
      crewId: ids.user,
      clientTransactionId,
    },
    include: {
      payments: true,
    },
  });
}

async function assertNoOrder(clientTransactionId) {
  const order = await findOrder(clientTransactionId);

  assert.equal(
    order,
    null,
    `Order ${clientTransactionId} tidak boleh tersimpan.`,
  );
}

describe("SPLIT Payment (PostgreSQL)", () => {
  before(async () => {
    await prisma.$connect();
    connected = true;
    await seed();
  });

  after(async () => {
    try {
      if (connected) {
        await cleanup();
      }
    } finally {
      if (connected) {
        await prisma.$disconnect();
      }
    }
  });

  it("menyimpan pembayaran CASH + QRIS secara konsisten", async () => {
    const clientTransactionId = randomUUID();

    const response = await postOrder(
      orderPayload(clientTransactionId, [
        { paymentMethod: "CASH", amount: "10000.00" },
        { paymentMethod: "QRIS", amount: "20000.00" },
      ]),
    );

    const responseBody = await response.json();

    assert.equal(
      response.status,
      201,
      `Order seharusnya berhasil dibuat: ${JSON.stringify(responseBody)}`,
    );

    const order = await findOrder(clientTransactionId);

    assert.ok(order, "Order harus tersimpan di PostgreSQL.");
    assert.equal(order.paymentMethod, "SPLIT");
    assert.equal(order.paymentStatus, "PENDING_RECONCILIATION");
    assert.equal(order.subtotal.toFixed(2), "30000.00");
    assert.equal(order.total.toFixed(2), "30000.00");
    assert.equal(order.payments.length, 2);

    const payments = order.payments
      .map((payment) => ({
        paymentMethod: payment.paymentMethod,
        amount: payment.amount.toFixed(2),
        paymentStatus: payment.paymentStatus,
      }))
      .sort((a, b) => a.paymentMethod.localeCompare(b.paymentMethod));

    assert.deepEqual(payments, [
      {
        paymentMethod: "CASH",
        amount: "10000.00",
        paymentStatus: "LUNAS",
      },
      {
        paymentMethod: "QRIS",
        amount: "20000.00",
        paymentStatus: "PENDING_RECONCILIATION",
      },
    ]);
  });

  it("menolak total pembayaran yang kurang atau lebih tanpa menyimpan order", async () => {
    const cases = [
      {
        label: "kurang",
        payments: [
          { paymentMethod: "CASH", amount: "10000.00" },
          { paymentMethod: "QRIS", amount: "15000.00" },
        ],
      },
      {
        label: "lebih",
        payments: [
          { paymentMethod: "CASH", amount: "10000.00" },
          { paymentMethod: "QRIS", amount: "25000.00" },
        ],
      },
    ];

    for (const scenario of cases) {
      const clientTransactionId = randomUUID();

      const response = await postOrder(
        orderPayload(clientTransactionId, scenario.payments),
      );

      const body = await response.json();

      assert.equal(
        response.status,
        400,
        `Pembayaran ${scenario.label} harus ditolak: ${JSON.stringify(body)}`,
      );

      assert.equal(body.error.code, "PAYMENT_AMOUNT_MISMATCH");
      await assertNoOrder(clientTransactionId);
    }
  });

  it("menolak SPLIT dengan dua baris metode pembayaran yang sama", async () => {
    const clientTransactionId = randomUUID();

    const response = await postOrder(
      orderPayload(clientTransactionId, [
        { paymentMethod: "CASH", amount: "15000.00" },
        { paymentMethod: "CASH", amount: "15000.00" },
      ]),
    );

    const body = await response.json();

    assert.equal(response.status, 400);
    assert.equal(body.error.code, "VALIDATION_ERROR");
    await assertNoOrder(clientTransactionId);
  });
});
