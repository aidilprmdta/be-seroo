import { Hono } from "hono";
import { z } from "zod";
import { createAuthenticationMiddleware } from "../auth/middleware.js";
import { PosError } from "./errors.js";

const exportSchema = z
  .object({
    format: z.enum(["PDF", "XLSX", "HTML", "CSV"]).default("PDF"),
    includeItems: z.boolean().default(true),
  })
  .strict();

function assertOutletId(outletId) {
  if (!outletId || outletId.length > 64) throw new PosError("VALIDATION_ERROR", 400, "Outlet tidak valid.");
}

async function requireOutletMembership(prisma, userId, outletId, allowedRoles = ["CREW", "MANAGER", "OWNER", "OWNER_MITRA"]) {
  const membership = await prisma.outletMembership.findUnique({
    where: { userId_outletId: { userId, outletId } },
    include: { outlet: { select: { isActive: true } } },
  });
  if (!membership || !membership.outlet?.isActive || !allowedRoles.includes(membership.role)) {
    throw new PosError("FORBIDDEN", 403, "Akses ke outlet ini tidak diizinkan.");
  }
  return membership;
}

// Export a single order as PDF/XLSX/HTML/CSV (simulated for MVP)
export function exportOrder(order) {
  const { id, orderNumber, outletId, status, paymentMethod, paymentStatus, total, createdAt, items, payments } = order;
  const format = process.env.RECEIPT_EXPORT_FORMAT || "PDF";
  const lines = [`SEROo RECEIPT #${orderNumber}`, "================", `Outlet : ${outletId}`, `Tanggal: ${new Date(createdAt).toLocaleString("id-ID")}`];
  for (const item of items || []) {
    lines.push(`  - ${item.productName} x ${item.quantity} = Rp ${item.subtotal}`);
  }
  lines.push(`Total  : Rp ${total}`, `Status : ${status}`, `Metode : ${paymentMethod}`, `Pembayaran: ${paymentStatus}`, "================", "Terima kasih telah berbelanja!");
  return {
    format, content: lines.join("\n"), filename: `seroo-${orderNumber}.${format.toLowerCase()}`, mimetype: `application/${format.toLowerCase() === "pdf" ? "pdf" : "octet-stream"}`,
  };
}

export function createReceiptRoutes({
  prisma,
  accessTokenSecret,
}) {
  const routes = new Hono();
  const authenticate = createAuthenticationMiddleware({ prisma, accessTokenSecret });

  routes.get("/:outletId/reports/cash-flow", authenticate, async (c) => {
    const outletId = c.req.param("outletId");
    assertOutletId(outletId);
    const auth = c.get("auth");
    await requireOutletMembership(prisma, auth.userId, outletId, ["MANAGER", "OWNER", "OWNER_MITRA"]);

    const format = c.req.query("format") || "CSV";
    const startDate = c.req.query("startDate") || new Date(new Date().setDate(new Date().getDate() - 30)).toISOString().slice(0, 10);
    const endDate = c.req.query("endDate") || new Date().toISOString().slice(0, 10);

    // Rentang laporan menggunakan kalender Asia/Jakarta (UTC+7).
    // DateTime Prisma disimpan sebagai timestamp UTC tanpa zona waktu.
    const startAt = new Date(`${startDate}T00:00:00+07:00`);

    const endExclusiveAt = new Date(`${endDate}T00:00:00+07:00`);
    endExclusiveAt.setUTCDate(endExclusiveAt.getUTCDate() + 1);

    // Fetch cash flow data from database
    const cashFlow = await prisma.$queryRaw`
      SELECT
        to_char(
          (o."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Jakarta',
          'YYYY-MM-DD'
        ) AS day,
        COUNT(o.id) AS "orderCount",
        COALESCE(SUM(o.total), 0) AS "totalSales"
      FROM "Order" o
      WHERE o."outletId" = ${outletId}
        AND o.status = 'COMPLETED'
        AND (o."createdAt" AT TIME ZONE 'UTC') >= ${startAt}
        AND (o."createdAt" AT TIME ZONE 'UTC') < ${endExclusiveAt}
      GROUP BY 1
      ORDER BY 1 ASC
    `;

    const cashExpenses = await prisma.$queryRaw`
      SELECT
        to_char(
          (e."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Jakarta',
          'YYYY-MM-DD'
        ) AS day,
        SUM(e.amount) AS "totalExpenses",
        COALESCE(SUM(e.amount) FILTER (WHERE e."fundingSource" = 'DARI_LACI_KASIR'), 0) AS "cashExpenses",
        COALESCE(SUM(e.amount) FILTER (WHERE e."fundingSource" = 'TRANSFER_BANK_OWNER'), 0) AS "bankTransferExpenses"
      FROM "Expense" e
      WHERE e."outletId" = ${outletId}
        AND e.status = 'ACTIVE'
        AND (e."createdAt" AT TIME ZONE 'UTC') >= ${startAt}
        AND (e."createdAt" AT TIME ZONE 'UTC') < ${endExclusiveAt}
      GROUP BY 1
      ORDER BY 1 ASC
    `;

    // Sumber & metode (Figma 03): total per metode bayar pada order COMPLETED.
    // Payment REFUNDED tidak dihitung sebagai arus masuk.
    const cashByMethod = await prisma.$queryRaw`
      SELECT
        p."paymentMethod" AS method,
        COUNT(*) AS "paymentCount",
        COALESCE(SUM(p.amount), 0) AS "totalAmount"
      FROM "OrderPayment" p
      JOIN "Order" o ON o.id = p."orderId"
      WHERE o."outletId" = ${outletId}
        AND o.status = 'COMPLETED'
        AND p."paymentStatus" <> 'REFUNDED'
        AND (o."createdAt" AT TIME ZONE 'UTC') >= ${startAt}
        AND (o."createdAt" AT TIME ZONE 'UTC') < ${endExclusiveAt}
      GROUP BY 1
      ORDER BY 1 ASC
    `;

    // Penjualan per metode pembayaran dan angka rekonsiliasi refund.
    // REFUNDED tidak masuk kas/QRIS/collected, tetapi dilaporkan terpisah agar
    // totalSales (nilai order COMPLETED) bisa direkonsiliasi oleh client.
    const dailyPaymentSales = await prisma.$queryRaw`
      SELECT
        to_char(
          (o."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Jakarta',
          'YYYY-MM-DD'
        ) AS day,
        COALESCE(SUM(p.amount) FILTER (WHERE p."paymentMethod" = 'CASH' AND p."paymentStatus" <> 'REFUNDED'), 0) AS "cashSales",
        COALESCE(SUM(p.amount) FILTER (WHERE p."paymentMethod" = 'QRIS' AND p."paymentStatus" <> 'REFUNDED'), 0) AS "qrisSales",
        COALESCE(SUM(p.amount) FILTER (WHERE p."paymentStatus" <> 'REFUNDED'), 0) AS "collectedSales",
        COALESCE(SUM(p.amount) FILTER (WHERE p."paymentStatus" = 'REFUNDED'), 0) AS "refundedPayments"
      FROM "OrderPayment" p
      JOIN "Order" o ON o.id = p."orderId"
      WHERE o."outletId" = ${outletId}
        AND o.status = 'COMPLETED'
        AND (o."createdAt" AT TIME ZONE 'UTC') >= ${startAt}
        AND (o."createdAt" AT TIME ZONE 'UTC') < ${endExclusiveAt}
      GROUP BY 1
      ORDER BY 1 ASC
    `;

    const dailySales = {};
    for (const row of cashFlow) {
      dailySales[row.day] = {
        day: row.day,
        orderCount: Number(row.orderCount),
        totalSales: Number(row.totalSales),
      };
    }
    const dailyExpenses = {};
    for (const row of dailyPaymentSales) {
      dailySales[row.day] = dailySales[row.day] || { day: row.day, orderCount: 0, totalSales: 0 };
      dailySales[row.day].cashSalesAmount = Number(row.cashSales);
      dailySales[row.day].qrisSalesAmount = Number(row.qrisSales);
      dailySales[row.day].collectedSalesAmount = Number(row.collectedSales);
      dailySales[row.day].refundedPaymentsAmount = Number(row.refundedPayments);
    }
    for (const row of cashExpenses) {
      dailySales[row.day] = dailySales[row.day] || { day: row.day, orderCount: 0, totalSales: 0 };
      dailySales[row.day].totalExpenses = Number(row.totalExpenses);
      dailySales[row.day].cashExpensesAmount = Number(row.cashExpenses);
      dailySales[row.day].bankTransferExpensesAmount = Number(row.bankTransferExpenses);
    }

    const rows = Object.values(dailySales).map((d) => ({
      ...d,
      cashSalesAmount: d.cashSalesAmount || 0,
      qrisSalesAmount: d.qrisSalesAmount || 0,
      collectedSalesAmount: d.collectedSalesAmount || 0,
      refundedPaymentsAmount: d.refundedPaymentsAmount || 0,
      totalExpenses: d.totalExpenses || 0,
      cashExpensesAmount: d.cashExpensesAmount || 0,
      bankTransferExpensesAmount: d.bankTransferExpensesAmount || 0,
      // Saldo bersih laci kasir: penjualan tunai dikurangi pengeluaran dari laci
      // (Keputusan Pra-UAT 07). QRIS dan transfer bank Owner tidak masuk laci.
      netCash: (d.cashSalesAmount || 0) - (d.cashExpensesAmount || 0),
    }));

    const totalSales = rows.reduce((s, r) => s + r.totalSales, 0);
    const totalCashSales = rows.reduce((s, r) => s + r.cashSalesAmount, 0);
    const totalQrisSales = rows.reduce((s, r) => s + r.qrisSalesAmount, 0);
    const totalCollectedSales = rows.reduce((s, r) => s + r.collectedSalesAmount, 0);
    const totalRefundedPayments = rows.reduce((s, r) => s + r.refundedPaymentsAmount, 0);
    const totalExpenses = rows.reduce((s, r) => s + r.totalExpenses, 0);
    const totalCashExpenses = rows.reduce((s, r) => s + r.cashExpensesAmount, 0);
    const totalBankTransferExpenses = rows.reduce(
      (s, r) => s + r.bankTransferExpensesAmount,
      0,
    );
    const netCash = totalCashSales - totalCashExpenses;

    return c.json({
      success: true,
      data: {
        report: {
          outletId, startDate, endDate, generatedAt: new Date().toISOString(),
          summary: {
            totalSales: new Intl.NumberFormat("id-ID", { style: "decimal" }).format(totalSales),
            totalExpenses: new Intl.NumberFormat("id-ID", { style: "decimal" }).format(totalExpenses),
            cashSalesAmount: totalCashSales,
            qrisSalesAmount: totalQrisSales,
            collectedSalesAmount: totalCollectedSales,
            refundedPaymentsAmount: totalRefundedPayments,
            cashExpensesAmount: totalCashExpenses,
            bankTransferExpensesAmount: totalBankTransferExpenses,
            netCash: new Intl.NumberFormat("id-ID", { style: "decimal" }).format(netCash),
            orderCount: rows.reduce((s, r) => s + r.orderCount, 0),
            // Nilai numerik untuk client (field string di atas dipertahankan kompatibel).
            totalSalesAmount: totalSales,
            totalExpensesAmount: totalExpenses,
            netCashAmount: netCash,
          },
          dailyRows: rows,
          byMethod: cashByMethod.map((row) => ({
            method: row.method,
            count: Number(row.paymentCount),
            total: Number(row.totalAmount),
          })),
        },
        format,
        download: {
          filename: `cashflow-${startDate}-${endDate}.${format.toLowerCase()}`,
          mimetype: `text/${format.toLowerCase() === "csv" ? "csv" : "octet-stream"}`,
          content: format.toUpperCase() === "CSV"
            ? [["Day", "Order Count", "Total Sales", "Cash Sales", "QRIS Sales", "Collected Sales", "Refunded Payments", "Total Expenses", "Cash Expenses", "Bank Transfer Expenses", "Net Cash"].join(",")]
                .concat(rows.map((r) => [r.day, r.orderCount, r.totalSales.toFixed(2), r.cashSalesAmount.toFixed(2), r.qrisSalesAmount.toFixed(2), r.collectedSalesAmount.toFixed(2), r.refundedPaymentsAmount.toFixed(2), r.totalExpenses.toFixed(2), r.cashExpensesAmount.toFixed(2), r.bankTransferExpensesAmount.toFixed(2), r.netCash.toFixed(2)].join(",")))
            : JSON.stringify(rows, null, 2),
        },
      },
    });
  });

  return routes;
}
