// cash-flow.pg.test.js — integrasi PostgreSQL nyata untuk GET /:outletId/reports/cash-flow.
// Memverifikasi filter status (order CANCELLED & expense CANCELLED dikecualikan,
// payment REFUNDED tidak masuk byMethod) terhadap database disposable.
import assert from "node:assert/strict";
import { describe, it, after } from "node:test";
import { PrismaClient } from "@prisma/client";
import { createApp } from "../src/app.js";
import { createAccessToken } from "../src/auth/tokens.js";

const dbUrl = process.env.TEST_DATABASE_URL || process.env.POSTGRESQL_URL;
if (process.env.REQUIRE_PG_TESTS !== "1") {
  // Dipanggil oleh `npm test` biasa: jangan menyentuh database.
  console.warn("[cash-flow.pg.test] SKIP: jalankan lewat `npm run test:pg`.");
  process.exit(0);
}
if (!dbUrl) {
  console.warn("[cash-flow.pg.test] SKIP: TEST_DATABASE_URL tidak disetel.");
  process.exit(0);
}

const SECRET = "test-access-secret-at-least-32-characters";
const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const ids = {
  outlet: `pgoutlet-${suffix}`,
  user: `pguser-${suffix}`,
  session: `pgsession-${suffix}`,
  category: `pgcat-${suffix}`,
};
const prisma = new PrismaClient({ datasources: { db: { url: dbUrl } } });
const now = new Date();
const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;

async function seed() {
  await prisma.user.create({
    data: {
      id: ids.user,
      name: "PG Cash Flow",
      email: `${ids.user}@seroo.test`,
      passwordHash: "not-used-by-test",
    },
  });
  await prisma.outlet.create({
    data: { id: ids.outlet, code: `PG-${suffix}`.slice(0, 32), name: "PG Cash Flow Outlet" },
  });
  await prisma.outletMembership.create({
    data: { userId: ids.user, outletId: ids.outlet, role: "MANAGER" },
  });
  await prisma.authSession.create({
    data: {
      id: ids.session,
      userId: ids.user,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    },
  });
  await prisma.expenseCategory.create({ data: { id: ids.category, name: `PG ${suffix}` } });

  const order = (orderNumber, status, method, paymentStatus, total, payments, extra = {}) =>
    prisma.order.create({
      data: {
        outletId: ids.outlet,
        crewId: ids.user,
        orderNumber,
        status,
        paymentMethod: method,
        paymentStatus,
        subtotal: total,
        total,
        createdAt: now,
        ...extra,
        payments: { create: payments },
      },
    });

  // Order COMPLETED: CASH 10.000 + QRIS 5.000; plus payment REFUNDED 4.000 (tidak dihitung).
  await order("PG-1", "COMPLETED", "SPLIT", "LUNAS", 15000, [
    { paymentMethod: "CASH", amount: 10000, paymentStatus: "LUNAS" },
    { paymentMethod: "QRIS", amount: 5000, paymentStatus: "PENDING_RECONCILIATION" },
    { paymentMethod: "CASH", amount: 4000, paymentStatus: "REFUNDED" },
  ]);
  // Order CANCELLED: tidak boleh masuk penjualan. CHECK constraint mewajibkan cancelledAt.
  await order(
    "PG-2",
    "CANCELLED",
    "CASH",
    "LUNAS",
    10000,
    [{ paymentMethod: "CASH", amount: 10000, paymentStatus: "LUNAS" }],
    { cancelledAt: now, cancelledById: ids.user, cancellationReason: "fixture test" },
  );
  // Expense aktif 2.000 dan expense CANCELLED 9.999 (tidak dihitung).
  await prisma.expense.create({
    data: {
      outletId: ids.outlet,
      categoryId: ids.category,
      createdById: ids.user,
      amount: 2000,
      expenseDate: now,
      status: "ACTIVE",
    },
  });
  await prisma.expense.create({
    data: {
      outletId: ids.outlet,
      categoryId: ids.category,
      createdById: ids.user,
      amount: 9999,
      expenseDate: now,
      status: "CANCELLED",
      cancelledAt: now,
    },
  });
}

async function cleanup() {
  await prisma.order.deleteMany({ where: { outletId: ids.outlet } });
  await prisma.expense.deleteMany({ where: { outletId: ids.outlet } });
  await prisma.expenseCategory.deleteMany({ where: { id: ids.category } });
  await prisma.auditLog.deleteMany({ where: { outletId: ids.outlet } });
  await prisma.outletMembership.deleteMany({ where: { outletId: ids.outlet } });
  await prisma.authSession.deleteMany({ where: { id: ids.session } });
  await prisma.outlet.deleteMany({ where: { id: ids.outlet } });
  await prisma.user.deleteMany({ where: { id: ids.user } });
}

describe("Cash flow report (PostgreSQL)", () => {
  after(async () => {
    try {
      await cleanup();
    } finally {
      await prisma.$disconnect();
    }
  });

  it("mengecualikan order/expense CANCELLED dan payment REFUNDED", async () => {
    await seed();
    const app = createApp({ prisma, authConfig: { accessTokenSecret: SECRET } });
    const token = createAccessToken({
      userId: ids.user,
      sessionId: ids.session,
      secret: SECRET,
      now,
    });

    const response = await app.request(
      `/api/v1/outlets/${ids.outlet}/reports/cash-flow?startDate=${today}&endDate=${today}`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    assert.equal(response.status, 200);
    const body = await response.json();
    const report = body.data.report;

    assert.equal(report.summary.totalSalesAmount, 15000);
    assert.equal(report.summary.totalExpensesAmount, 2000);
    assert.equal(report.summary.netCashAmount, 13000);
    assert.equal(report.summary.orderCount, 1);
    assert.equal(report.dailyRows.length, 1);

    const byMethod = Object.fromEntries(report.byMethod.map((row) => [row.method, row]));
    assert.equal(byMethod.CASH.total, 10000);
    assert.equal(byMethod.CASH.count, 1);
    assert.equal(byMethod.QRIS.total, 5000);
  });
});
