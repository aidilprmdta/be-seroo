// cash-flow.pg.test.js — integrasi PostgreSQL nyata untuk GET /:outletId/reports/cash-flow.
// Memverifikasi filter status (order CANCELLED & expense CANCELLED dikecualikan,
// payment REFUNDED tidak masuk byMethod) terhadap database disposable.
import assert from "node:assert/strict";
import { describe, it, after } from "node:test";
import { PrismaClient } from "@prisma/client";
import { createApp } from "../src/app.js";
import { createAccessToken } from "../src/auth/tokens.js";
import { toJakartaDateString } from "../src/reports/service.js";
import { resolveTestDatabase } from "./helpers/pg-test-guard.js";

// Dipanggil `npm test` biasa: jangan menyentuh database, laporkan sebagai skip.
const pgEnabled = process.env.REQUIRE_PG_TESTS === "1";
if (pgEnabled) {
  // Gagal keras bila TEST_DATABASE_URL menunjuk selain database uji lokal.
  resolveTestDatabase(process.env);
}
const dbUrl = process.env.TEST_DATABASE_URL;
const suite = pgEnabled ? describe : describe.skip;

const SECRET = "test-access-secret-at-least-32-characters";
const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const ids = {
  outlet: `pgoutlet-${suffix}`,
  user: `pguser-${suffix}`,
  session: `pgsession-${suffix}`,
  category: `pgcat-${suffix}`,
};
const prisma = pgEnabled
  ? new PrismaClient({ datasources: { db: { url: dbUrl } } })
  : null;
const now = new Date();
const today = toJakartaDateString(now);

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

  // Order COMPLETED: CASH 10.000 + QRIS 5.000 + CASH 4.000 REFUNDED (19.000),
  // sehingga jumlah baris pembayaran = nilai order (invarian refund berlaku).
  await order("PG-1", "COMPLETED", "SPLIT", "LUNAS", 19000, [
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

suite("Cash flow report (PostgreSQL)", () => {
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

    assert.equal(report.summary.totalSalesAmount, 19000);
    assert.equal(report.summary.totalExpensesAmount, 2000);
    // Saldo bersih laci kasir = penjualan tunai (10.000) - pengeluaran laci (2.000).
    // QRIS 5.000 tidak masuk laci, jadi netCash bukan 19.000 - 2.000.
    assert.equal(report.summary.cashSalesAmount, 10000);
    assert.equal(report.summary.qrisSalesAmount, 5000);
    // Invarian refund: totalSales = collected + refunded (19.000 = 15.000 + 4.000).
    assert.equal(report.summary.collectedSalesAmount, 15000);
    assert.equal(report.summary.refundedPaymentsAmount, 4000);
    assert.equal(
      report.summary.totalSalesAmount,
      report.summary.collectedSalesAmount + report.summary.refundedPaymentsAmount,
    );
    assert.equal(report.summary.netCashAmount, 8000);
    assert.equal(report.summary.orderCount, 1);
    assert.equal(report.dailyRows.length, 1);
    assert.equal(report.dailyRows[0].day, today);
    assert.equal(report.dailyRows[0].totalSales, 19000);
    assert.equal(report.dailyRows[0].cashSalesAmount, 10000);
    assert.equal(report.dailyRows[0].qrisSalesAmount, 5000);
    assert.equal(report.dailyRows[0].collectedSalesAmount, 15000);
    assert.equal(report.dailyRows[0].refundedPaymentsAmount, 4000);
    assert.equal(report.dailyRows[0].totalExpenses, 2000);
    assert.equal(report.dailyRows[0].netCash, 8000);

    const byMethod = Object.fromEntries(report.byMethod.map((row) => [row.method, row]));
    assert.equal(byMethod.CASH.total, 10000);
    assert.equal(byMethod.CASH.count, 1);
    assert.equal(byMethod.QRIS.total, 5000);
  });

  it("memisahkan pengeluaran laci kasir dan transfer bank Owner", async () => {
    await prisma.expense.create({
      data: {
        outletId: ids.outlet,
        categoryId: ids.category,
        createdById: ids.user,
        amount: 5000,
        expenseDate: now,
        status: "ACTIVE",
        fundingSource: "TRANSFER_BANK_OWNER",
      },
    });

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
    const report = (await response.json()).data.report;

    // Total biaya outlet tetap mencakup transfer bank Owner.
    assert.equal(report.summary.totalExpensesAmount, 7000);
    assert.equal(report.summary.cashExpensesAmount, 2000);
    assert.equal(report.summary.bankTransferExpensesAmount, 5000);
    // Net kas = penjualan tunai (10.000) - pengeluaran laci (2.000) = 8.000.
    // Transfer bank Owner (5.000) dan QRIS (5.000) tidak masuk laci.
    assert.equal(report.summary.netCashAmount, 8000);
    assert.equal(report.dailyRows[0].cashExpensesAmount, 2000);
    assert.equal(report.dailyRows[0].bankTransferExpensesAmount, 5000);
    assert.equal(report.dailyRows[0].netCash, 8000);
  });

  it("menghitung saldo bersih laci kasir dari contoh UAS (100k/200k/20k/50k)", async () => {
    // Skenario tugas: penjualan CASH 100.000, QRIS 200.000, pengeluaran laci
    // 20.000, pengeluaran transfer bank Owner 50.000. Saldo bersih laci kasir
    // wajib 100.000 - 20.000 = 80.000 (QRIS dan transfer tidak masuk laci).
    const outletB = `pgoutlet-b-${suffix}`;
    await prisma.outlet.create({
      data: { id: outletB, code: `PGB-${suffix}`.slice(0, 32), name: "PG Cash Flow Outlet B" },
    });
    await prisma.outletMembership.create({
      data: { userId: ids.user, outletId: outletB, role: "MANAGER" },
    });

    try {
      await prisma.order.create({
        data: {
          outletId: outletB,
          crewId: ids.user,
          orderNumber: "PG-B-CASH",
          status: "COMPLETED",
          paymentMethod: "CASH",
          paymentStatus: "LUNAS",
          subtotal: 100000,
          total: 100000,
          createdAt: now,
          payments: {
            create: [{ paymentMethod: "CASH", amount: 100000, paymentStatus: "LUNAS" }],
          },
        },
      });
      await prisma.order.create({
        data: {
          outletId: outletB,
          crewId: ids.user,
          orderNumber: "PG-B-QRIS",
          status: "COMPLETED",
          paymentMethod: "QRIS",
          paymentStatus: "PENDING_RECONCILIATION",
          subtotal: 200000,
          total: 200000,
          createdAt: now,
          payments: {
            create: [{
              paymentMethod: "QRIS",
              amount: 200000,
              paymentStatus: "PENDING_RECONCILIATION",
            }],
          },
        },
      });
      await prisma.expense.create({
        data: {
          outletId: outletB,
          categoryId: ids.category,
          createdById: ids.user,
          amount: 20000,
          expenseDate: now,
          status: "ACTIVE",
          fundingSource: "DARI_LACI_KASIR",
        },
      });
      await prisma.expense.create({
        data: {
          outletId: outletB,
          categoryId: ids.category,
          createdById: ids.user,
          amount: 50000,
          expenseDate: now,
          status: "ACTIVE",
          fundingSource: "TRANSFER_BANK_OWNER",
        },
      });

      const app = createApp({ prisma, authConfig: { accessTokenSecret: SECRET } });
      const token = createAccessToken({
        userId: ids.user,
        sessionId: ids.session,
        secret: SECRET,
        now,
      });

      const response = await app.request(
        `/api/v1/outlets/${outletB}/reports/cash-flow?startDate=${today}&endDate=${today}`,
        { headers: { Authorization: `Bearer ${token}` } },
      );
      assert.equal(response.status, 200);
      const report = (await response.json()).data.report;

      assert.equal(report.summary.totalSalesAmount, 300000);
      assert.equal(report.summary.cashSalesAmount, 100000);
      assert.equal(report.summary.qrisSalesAmount, 200000);
      assert.equal(report.summary.totalExpensesAmount, 70000);
      assert.equal(report.summary.cashExpensesAmount, 20000);
      assert.equal(report.summary.bankTransferExpensesAmount, 50000);
      assert.equal(report.summary.netCashAmount, 80000);

      assert.equal(report.dailyRows.length, 1);
      assert.equal(report.dailyRows[0].cashSalesAmount, 100000);
      assert.equal(report.dailyRows[0].qrisSalesAmount, 200000);
      assert.equal(report.dailyRows[0].cashExpensesAmount, 20000);
      assert.equal(report.dailyRows[0].bankTransferExpensesAmount, 50000);
      assert.equal(report.dailyRows[0].netCash, 80000);
    } finally {
      await prisma.order.deleteMany({ where: { outletId: outletB } });
      await prisma.expense.deleteMany({ where: { outletId: outletB } });
      await prisma.outletMembership.deleteMany({ where: { outletId: outletB } });
      await prisma.auditLog.deleteMany({ where: { outletId: outletB } });
      await prisma.outlet.deleteMany({ where: { id: outletB } });
    }
  });

  it("memisahkan nilai order, pembayaran diterima, dan refund pada data simulasi", async () => {
    // Simulasi lengkap: CASH, QRIS, split, order COMPLETED dengan payment
    // REFUNDED, dan order CANCELLED. Memastikan lima definisi laporan jelas:
    // totalSales (nilai order), collected (pembayaran diterima), refund,
    // penjualan tunai, dan penjualan QRIS.
    const outletC = `pgoutlet-c-${suffix}`;
    await prisma.outlet.create({
      data: { id: outletC, code: `PGC-${suffix}`.slice(0, 32), name: "PG Cash Flow Outlet C" },
    });
    await prisma.outletMembership.create({
      data: { userId: ids.user, outletId: outletC, role: "MANAGER" },
    });

    const order = (orderNumber, total, method, status, payments, extra = {}) =>
      prisma.order.create({
        data: {
          outletId: outletC,
          crewId: ids.user,
          orderNumber,
          status,
          paymentMethod: method,
          paymentStatus: "LUNAS",
          subtotal: total,
          total,
          createdAt: now,
          ...extra,
          payments: { create: payments },
        },
      });

    try {
      await order("PG-C-CASH", 100000, "CASH", "COMPLETED", [
        { paymentMethod: "CASH", amount: 100000, paymentStatus: "LUNAS" },
      ]);
      await order("PG-C-QRIS", 200000, "QRIS", "COMPLETED", [
        { paymentMethod: "QRIS", amount: 200000, paymentStatus: "PENDING_RECONCILIATION" },
      ]);
      await order("PG-C-SPLIT", 30000, "SPLIT", "COMPLETED", [
        { paymentMethod: "CASH", amount: 10000, paymentStatus: "LUNAS" },
        { paymentMethod: "QRIS", amount: 20000, paymentStatus: "PENDING_RECONCILIATION" },
      ]);
      // Edge case: order COMPLETED dengan payment REFUNDED (hanya reachable via
      // data legacy/tulis langsung; API membatalkan order saat refund).
      await order("PG-C-REFUND", 50000, "CASH", "COMPLETED", [
        { paymentMethod: "CASH", amount: 50000, paymentStatus: "REFUNDED" },
      ]);
      // Order CANCELLED: seluruh pembayaran REFUNDED dan tidak masuk laporan.
      await order(
        "PG-C-CANCEL",
        70000,
        "CASH",
        "CANCELLED",
        [{ paymentMethod: "CASH", amount: 70000, paymentStatus: "REFUNDED" }],
        { cancelledAt: now, cancelledById: ids.user, cancellationReason: "fixture test" },
      );

      await prisma.expense.create({
        data: {
          outletId: outletC,
          categoryId: ids.category,
          createdById: ids.user,
          amount: 20000,
          expenseDate: now,
          status: "ACTIVE",
          fundingSource: "DARI_LACI_KASIR",
        },
      });
      await prisma.expense.create({
        data: {
          outletId: outletC,
          categoryId: ids.category,
          createdById: ids.user,
          amount: 50000,
          expenseDate: now,
          status: "ACTIVE",
          fundingSource: "TRANSFER_BANK_OWNER",
        },
      });

      const app = createApp({ prisma, authConfig: { accessTokenSecret: SECRET } });
      const token = createAccessToken({
        userId: ids.user,
        sessionId: ids.session,
        secret: SECRET,
        now,
      });

      const response = await app.request(
        `/api/v1/outlets/${outletC}/reports/cash-flow?startDate=${today}&endDate=${today}`,
        { headers: { Authorization: `Bearer ${token}` } },
      );
      assert.equal(response.status, 200);
      const body = await response.json();
      const report = body.data.report;

      // CSV harus memakai definisi yang sama (gross, collected, refund, cash).
      const csv = Array.isArray(body.data.download.content)
        ? body.data.download.content.join("\n")
        : body.data.download.content;
      assert.match(
        csv,
        /^Day,Order Count,Total Sales,Cash Sales,QRIS Sales,Collected Sales,Refunded Payments,Total Expenses,Cash Expenses,Bank Transfer Expenses,Net Cash\r?\n/,
      );
      assert.match(
        csv,
        /380000\.00,110000\.00,220000\.00,330000\.00,50000\.00,70000\.00,20000\.00,50000\.00,90000\.00/,
      );

      // 1. Total nilai order COMPLETED (gross; order CANCELLED dikecualikan).
      assert.equal(report.summary.totalSalesAmount, 380000);
      // 3. Pembayaran REFUNDED dilaporkan terpisah.
      assert.equal(report.summary.refundedPaymentsAmount, 50000);
      // 2. Total pembayaran yang berhasil diterima (net refund).
      assert.equal(report.summary.collectedSalesAmount, 330000);
      assert.equal(
        report.summary.totalSalesAmount - report.summary.refundedPaymentsAmount,
        report.summary.collectedSalesAmount,
        "totalSales - refunded harus sama dengan collected",
      );
      // 4 & 5. Penjualan tunai dan QRIS terpisah (net refund).
      assert.equal(report.summary.cashSalesAmount, 110000);
      assert.equal(report.summary.qrisSalesAmount, 220000);
      assert.equal(
        report.summary.cashSalesAmount + report.summary.qrisSalesAmount,
        report.summary.collectedSalesAmount,
      );

      assert.equal(report.summary.totalExpensesAmount, 70000);
      assert.equal(report.summary.cashExpensesAmount, 20000);
      assert.equal(report.summary.bankTransferExpensesAmount, 50000);
      assert.equal(report.summary.netCashAmount, 90000);

      const byMethod = Object.fromEntries(report.byMethod.map((row) => [row.method, row]));
      assert.equal(byMethod.CASH.total, 110000);
      assert.equal(byMethod.QRIS.total, 220000);

      assert.equal(report.dailyRows.length, 1);
      assert.equal(report.dailyRows[0].totalSales, 380000);
      assert.equal(report.dailyRows[0].collectedSalesAmount, 330000);
      assert.equal(report.dailyRows[0].refundedPaymentsAmount, 50000);
      assert.equal(report.dailyRows[0].cashSalesAmount, 110000);
      assert.equal(report.dailyRows[0].qrisSalesAmount, 220000);
      assert.equal(report.dailyRows[0].netCash, 90000);
    } finally {
      await prisma.order.deleteMany({ where: { outletId: outletC } });
      await prisma.expense.deleteMany({ where: { outletId: outletC } });
      await prisma.outletMembership.deleteMany({ where: { outletId: outletC } });
      await prisma.auditLog.deleteMany({ where: { outletId: outletC } });
      await prisma.outlet.deleteMany({ where: { id: outletC } });
    }
  });

  it("invarian refund terbukti dari order yang dibuat dan dibatalkan via API", async () => {
    // Membuktikan totalSales = collected + refunded dari aturan nyata:
    // POST /orders mewajibkan jumlah payment = total, dan pembatalan menulis
    // REFUNDED pada semua payment sekaligus CANCELLED pada order.
    const { randomUUID } = await import("node:crypto");
    const outletD = `pgoutlet-d-${suffix}`;
    const crewD = `pgcrew-d-${suffix}`;
    const managerD = `pgmanager-d-${suffix}`;
    const sessionCrewD = `pgsess-c-${suffix}`;
    const sessionManagerD = `pgsess-m-${suffix}`;
    const productD = `pgprod-d-${suffix}`;
    const variantD = `pgvar-d-${suffix}`;

    await prisma.user.createMany({
      data: [
        { id: crewD, name: "PG Crew D", email: `${crewD}@seroo.test`, passwordHash: "x" },
        { id: managerD, name: "PG Manager D", email: `${managerD}@seroo.test`, passwordHash: "x" },
      ],
    });
    await prisma.outlet.create({
      data: { id: outletD, code: `PGD-${suffix}`.slice(0, 32), name: "PG Cash Flow Outlet D" },
    });
    await prisma.outletMembership.createMany({
      data: [
        { userId: crewD, outletId: outletD, role: "CREW" },
        { userId: managerD, outletId: outletD, role: "MANAGER" },
      ],
    });
    await prisma.authSession.createMany({
      data: [
        { id: sessionCrewD, userId: crewD, expiresAt: new Date(now.getTime() + 3600000), lastSeenAt: now },
        { id: sessionManagerD, userId: managerD, expiresAt: new Date(now.getTime() + 3600000), lastSeenAt: now },
      ],
    });
    await prisma.product.create({
      data: { id: productD, name: `PG Product D ${suffix}`, isActive: true },
    });
    await prisma.productVariant.create({
      data: { id: variantD, productId: productD, name: "Regular", price: "12000.00", isActive: true },
    });
    await prisma.productVariant.create({
      data: { id: `${variantD}-b`, productId: productD, name: "Large", price: "10000.00", isActive: true },
    });
    await prisma.outletProductAvailability.create({
      data: { outletId: outletD, productId: productD, isAvailable: true, updatedById: managerD },
    });

    const app = createApp({ prisma, authConfig: { accessTokenSecret: SECRET } });
    const crewToken = createAccessToken({ userId: crewD, sessionId: sessionCrewD, secret: SECRET, now });
    const managerToken = createAccessToken({ userId: managerD, sessionId: sessionManagerD, secret: SECRET, now });
    const post = (token, payload) =>
      app.request(`/api/v1/outlets/${outletD}/orders`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
    const item = { productVariantId: variantD, quantity: 1, expectedVariantPrice: "12000.00", addOns: [] };

    try {
      const cashOrder = await post(crewToken, {
        clientTransactionId: randomUUID(),
        recordedOffline: false,
        paymentMethod: "CASH",
        payments: [{ paymentMethod: "CASH", amount: "12000.00" }],
        cashReceived: "20000.00",
        items: [item],
      });
      assert.equal(cashOrder.status, 201);
      assert.equal((await cashOrder.json()).data.change, "8000");

      const qrisOrder = await post(crewToken, {
        clientTransactionId: randomUUID(),
        recordedOffline: false,
        paymentMethod: "QRIS",
        payments: [{ paymentMethod: "QRIS", amount: "12000.00" }],
        items: [item],
      });
      assert.equal(qrisOrder.status, 201);
      const qrisOrderId = (await qrisOrder.json()).data.order.id;

      const splitOrder = await post(crewToken, {
        clientTransactionId: randomUUID(),
        recordedOffline: false,
        paymentMethod: "SPLIT",
        payments: [
          { paymentMethod: "CASH", amount: "5000.00" },
          { paymentMethod: "QRIS", amount: "7000.00" },
        ],
        items: [item],
      });
      assert.equal(splitOrder.status, 201);

      // Regresi: item cancel setelah payment-unconfirmed (BELUM_LUNAS) harus
      // menyesuaikan nominal pembayaran agar total order = sum(payment).
      const pendingOrder = await post(crewToken, {
        clientTransactionId: randomUUID(),
        recordedOffline: false,
        paymentMethod: "QRIS",
        payments: [{ paymentMethod: "QRIS", amount: "22000.00" }],
        items: [item, { productVariantId: `${variantD}-b`, quantity: 1, expectedVariantPrice: "10000.00", addOns: [] }],
      });
      assert.equal(pendingOrder.status, 201);
      const pendingBody = await pendingOrder.json();
      const pendingId = pendingBody.data.order.id;
      const pendingItemId = pendingBody.data.order.items[0].id;

      const unconfirmed = await app.request(
        `/api/v1/outlets/${outletD}/orders/${pendingId}/payment-unconfirmed`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${crewToken}`, "content-type": "application/json" },
          body: JSON.stringify({ notes: "belum masuk mutasi" }),
        },
      );
      assert.equal(unconfirmed.status, 200);

      const itemCancel = await app.request(
        `/api/v1/outlets/${outletD}/orders/${pendingId}/items/${pendingItemId}/cancel`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${managerToken}`, "content-type": "application/json" },
          body: JSON.stringify({ reason: "Item salah input" }),
        },
      );
      assert.equal(itemCancel.status, 200);

      const afterCancel = await prisma.order.findUnique({
        where: { id: pendingId },
        include: { payments: true },
      });
      assert.equal(afterCancel.total.toFixed(2), "10000.00");
      assert.equal(
        afterCancel.payments[0].amount.toFixed(2),
        "10000.00",
        "nominal pembayaran harus ikut turun setelah item dibatalkan",
      );

      const cancelled = await app.request(
        `/api/v1/outlets/${outletD}/orders/${qrisOrderId}/cancel`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${managerToken}`, "content-type": "application/json" },
          body: JSON.stringify({ reason: "Uji invarian refund" }),
        },
      );
      assert.equal(cancelled.status, 200);

      const qrisPayments = await prisma.orderPayment.findMany({ where: { orderId: qrisOrderId } });
      assert.equal(qrisPayments.length, 1);
      assert.equal(qrisPayments[0].paymentStatus, "REFUNDED", "refund menulis REFUNDED");

      const response = await app.request(
        `/api/v1/outlets/${outletD}/reports/cash-flow?startDate=${today}&endDate=${today}`,
        { headers: { Authorization: `Bearer ${managerToken}` } },
      );
      assert.equal(response.status, 200);
      const report = (await response.json()).data.report;

      // Order CANCELLED keluar dari kedua sisi persamaan sekaligus.
      assert.equal(report.summary.totalSalesAmount, 34000);
      assert.equal(report.summary.collectedSalesAmount, 34000);
      assert.equal(report.summary.refundedPaymentsAmount, 0);
      assert.equal(
        report.summary.totalSalesAmount,
        report.summary.collectedSalesAmount + report.summary.refundedPaymentsAmount,
      );
      assert.equal(report.summary.cashSalesAmount, 17000);
      assert.equal(report.summary.qrisSalesAmount, 17000);
      assert.equal(report.summary.netCashAmount, 17000);
    } finally {
      await prisma.wasteRecord.deleteMany({ where: { outletId: outletD } });
      await prisma.order.deleteMany({ where: { outletId: outletD } });
      await prisma.auditLog.deleteMany({ where: { outletId: outletD } });
      await prisma.outletProductAvailability.deleteMany({ where: { outletId: outletD } });
      await prisma.outletMembership.deleteMany({ where: { outletId: outletD } });
      await prisma.authSession.deleteMany({ where: { id: { in: [sessionCrewD, sessionManagerD] } } });
      await prisma.productVariant.deleteMany({ where: { productId: productD } });
      await prisma.product.deleteMany({ where: { id: productD } });
      await prisma.outlet.deleteMany({ where: { id: outletD } });
      await prisma.user.deleteMany({ where: { id: { in: [crewD, managerD] } } });
    }
  });

  it("mendokumentasikan batas invarian untuk order legacy tanpa baris pembayaran", async () => {
    // Batas kontrak: order COMPLETED yang ditulis langsung tanpa OrderPayment
    // (data legacy) tidak memenuhi totalSales = collected + refunded. Selisihnya
    // harus sama dengan nilai order tersebut, bukan hilang diam-diam.
    const legacyOrderNumber = `PG-LEGACY-${suffix}`;
    await prisma.order.create({
      data: {
        outletId: ids.outlet,
        crewId: ids.user,
        orderNumber: legacyOrderNumber,
        status: "COMPLETED",
        paymentMethod: "CASH",
        paymentStatus: "LUNAS",
        subtotal: 45000,
        total: 45000,
        createdAt: now,
      },
    });

    try {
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
      const report = (await response.json()).data.report;

      assert.equal(report.summary.totalSalesAmount, 64000);
      assert.equal(report.summary.collectedSalesAmount, 15000);
      assert.equal(report.summary.refundedPaymentsAmount, 4000);
      assert.equal(
        report.summary.totalSalesAmount -
          report.summary.collectedSalesAmount -
          report.summary.refundedPaymentsAmount,
        45000,
        "selisih harus sama dengan nilai order legacy tanpa payment",
      );
    } finally {
      await prisma.order.deleteMany({
        where: { outletId: ids.outlet, orderNumber: legacyOrderNumber },
      });
    }
  });
});
