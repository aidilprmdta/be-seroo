import { createHash, randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { Hono } from "hono";
import { BaseService } from "../core/BaseService.js";
import { z } from "zod";
import { createAuthenticationMiddleware } from "../auth/middleware.js";
import { writeAuditLog } from "../audit/service.js";
import { toJakartaDateString, toJakartaMonthString } from "../reports/service.js";
import { withFinancialLock } from "../closings/service.js";
import { PosError } from "./errors.js";
import * as paymentState from "./paymentState.js";

const ORDER_INCLUDE = {
  crew: { select: { id: true, name: true } },
  items: {
    include: { addOns: true },
  },
  payments: true,
  statusHistory: {
    include: { actor: { select: { id: true, name: true } } },
    orderBy: { createdAt: "asc" },
  },
  cancelledBy: { select: { id: true, name: true } },
};

const PAYMENT_STATE_CONFLICT_MESSAGE = paymentState.PAYMENT_STATE_CONFLICT_MESSAGE;
const resolveQrisVerification = paymentState.resolveQrisVerification;

// Menilai apakah sebuah order boleh ditandai "belum diterima". Semua keputusan dibuat dari data
// yang dibaca sebelum penulisan; mengembalikan baris QRIS pending yang ikut ditandai.
function resolvePaymentNotReceived(order) {
  return paymentState.resolvePaymentNotReceived(order);
}

// Memblokir perubahan pada transaksi yang periode hariannya sudah CLOSED.

// Aturan identik dengan pembatalan: kunci DAILY + tanggal Jakarta dari createdAt,
// diblokir hanya bila status CLOSED (REOPENED dianggap terbuka).
async function assertDailyPeriodOpen(client, { outletId, createdAt, actionLabel }) {
  if (!client.closingRecord?.findUnique) {
    return;
  }
  const closing = await client.closingRecord.findUnique({
    where: {
      outletId_closingType_periodKey: {
        outletId,
        closingType: "DAILY",
        periodKey: toJakartaDateString(createdAt),
      },
    },
  });
  if (closing && closing.status === "CLOSED") {
    throw new PosError(
      "PERIOD_CLOSED",
      400,
      `Periode transaksi ini sudah ditutup closing. Reopen closing terlebih dahulu untuk ${actionLabel}.`,
    );
  }
}
const paymentNotReceivedSchema = z
  .object({ notes: z.string().trim().max(500).optional() })
  .strict();

const decimalString = z
  .string()
  .max(13)
  .regex(/^(0|[1-9]\d{0,9})(\.\d{1,2})?$/);


const addOnSchema = z
  .object({
    addOnId: z.string().min(1).max(64),
    quantity: z.number().int().min(1).max(10),
    expectedUnitPrice: decimalString,
  })
  .strict();

const orderItemSchema = z
  .object({
    productVariantId: z.string().min(1).max(64),
    quantity: z.number().int().min(1).max(99),
    expectedVariantPrice: decimalString,
    addOns: z.array(addOnSchema).max(20).default([]),
  })
  .strict()
  .superRefine((item, context) => {
    const ids = item.addOns.map((addOn) => addOn.addOnId);

    if (new Set(ids).size !== ids.length) {
      context.addIssue({
        code: "custom",
        message: "Add-on tidak boleh diduplikasi pada satu item.",
      });
    }
  });

const paymentLineSchema = z
  .object({
    paymentMethod: z.enum(["CASH", "QRIS"]),
    amount: decimalString,
  })
  .strict();

const orderSchema = z
  .object({
    clientTransactionId: z.string().uuid().optional(),
    recordedOffline: z.boolean().default(false),
    paymentMethod: z.enum(["CASH", "QRIS", "SPLIT"]).optional(),
    payments: z.array(paymentLineSchema).min(1).max(10).optional(),
    cashReceived: decimalString.optional(),
    items: z.array(orderItemSchema).min(1).max(50),
  })
  .strict()
  .superRefine((data, context) => {
    if (!data.paymentMethod && (!data.payments || data.payments.length === 0)) {
      context.addIssue({
        code: "custom",
        message: "Pilih minimal satu metode pembayaran.",
      });
    }

    if (data.paymentMethod === "SPLIT") {
      const distinctMethods = new Set(
        (data.payments ?? []).map((payment) => payment.paymentMethod),
      );

      if (distinctMethods.size < 2) {
        context.addIssue({
          code: "custom",
          path: ["payments"],
          message:
            "Pembayaran SPLIT wajib memiliki minimal dua metode pembayaran berbeda.",
        });
      }
    }
  });

// ShopeeFood orders: order POS biasa + platformOrderId sebagai idempotency key
// dan penanda sumber di tabel ShopeeFoodOrder.
const shopeeOrderSchema = z
  .object({
    // platformOrderId dipakai sebagai clientTransactionId, bukan UUID.
    clientTransactionId: z.string().min(1).max(128).optional(),
    recordedOffline: z.boolean().default(false),
    paymentMethod: z
      .enum(["CASH", "QRIS", "SHOPEEFOOD_IN_APP", "SHOPEEFOOD_COD"])
      .optional(),
    payments: z.array(paymentLineSchema).min(1).max(10).optional(),
    items: z.array(orderItemSchema).min(1).max(50),
    platformOrderId: z.string().min(1).max(128),
  })
  .strict();

function readBody(value) {
  const parsed = orderSchema.safeParse(value);
  if (!parsed.success) {
    throw new PosError(
      "VALIDATION_ERROR",
      400,
      "Periksa kembali item dan metode pembayaran.",
    );
  }
  return parsed.data;
}

async function readJson(c) {
  try {
    return await c.req.json();
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new PosError(
        "VALIDATION_ERROR",
        400,
        "Format permintaan tidak valid.",
      );
    }
    throw error;
  }
}

function assertOutletId(outletId) {
  if (!outletId || outletId.length > 64) {
    throw new PosError("VALIDATION_ERROR", 400, "Outlet tidak valid.");
  }
}

async function requireCrewMembership(prisma, userId, outletId) {
  const membership = await prisma.outletMembership.findUnique({
    where: {
      userId_outletId: { userId, outletId },
    },
    include: {
      outlet: { select: { isActive: true } },
    },
  });

  if (
    !membership ||
    membership.role !== "CREW" ||
    !membership.outlet?.isActive
  ) {
    throw new PosError(
      "FORBIDDEN",
      403,
      "Akses ke outlet atau tindakan ini tidak diizinkan.",
    );
  }
}

async function requireCrewOrManagerMembership(prisma, userId, outletId) {
  const membership = await prisma.outletMembership.findUnique({
    where: {
      userId_outletId: { userId, outletId },
    },
    include: {
      outlet: { select: { isActive: true } },
    },
  });

  if (
    !membership ||
    (membership.role !== "CREW" && membership.role !== "MANAGER") ||
    !membership.outlet?.isActive
  ) {
    throw new PosError(
      "FORBIDDEN",
      403,
      "Akses ke outlet atau tindakan ini tidak diizinkan.",
    );
  }
  return membership;
}

function canonicalize(value) {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonicalize(value[key])]),
    );
  }
  return value;
}

function hashPayload(payload) {
  return createHash("sha256")
    .update(JSON.stringify(canonicalize(payload)))
    .digest("hex");
}

function idempotencyWhere({ outletId, crewId, clientTransactionId }) {
  return {
    outletId_crewId_clientTransactionId: {
      outletId,
      crewId,
      clientTransactionId,
    },
  };
}

function orderDto(order) {
  const paymentList = Array.isArray(order.payments)
    ? order.payments
    : Array.isArray(order.payments?.create)
      ? order.payments.create
      : [];

  return {
    id: order.id,
    clientTransactionId: order.clientTransactionId,
    orderNumber: order.orderNumber,
    status: order.status,
    paymentMethod: order.paymentMethod,
    paymentStatus: order.paymentStatus,
    crew: order.crew ?? null,
    verifiedAt: order.verifiedAt
      ? order.verifiedAt instanceof Date
        ? order.verifiedAt.toISOString()
        : order.verifiedAt
      : null,
    verifiedById: order.verifiedById ?? null,
    cancelledAt: order.cancelledAt
      ? order.cancelledAt instanceof Date
        ? order.cancelledAt.toISOString()
        : order.cancelledAt
      : null,
    cancelledById: order.cancelledById ?? null,
    cancelledBy: order.cancelledBy ?? null,
    cancellationReason: order.cancellationReason ?? null,
    isWasteRecorded: Boolean(order.isWasteRecorded),
    subtotal: order.subtotal.toString(),
    total: order.total.toString(),
    createdAt:
      order.createdAt instanceof Date
        ? order.createdAt.toISOString()
        : order.createdAt,
    items: (order.items || []).map((item) => ({
      id: item.id,
      productVariantId: item.productVariantId,
      productName: item.productName,
      variantName: item.variantName,
      quantity: item.quantity,
      unitPrice: item.unitPrice.toString(),
      subtotal: item.subtotal.toString(),
      cancelledAt: item.cancelledAt
        ? item.cancelledAt instanceof Date
          ? item.cancelledAt.toISOString()
          : item.cancelledAt
        : null,
      cancelledById: item.cancelledById ?? null,
      cancellationReason: item.cancellationReason ?? null,
      addOns: (item.addOns || []).map((addOn) => ({
        addOnId: addOn.addOnId,
        name: addOn.addOnName,
        quantity: addOn.quantity,
        unitPrice: addOn.unitPrice.toString(),
      })),
    })),
    payments: paymentList.map((payment, idx) => ({
      id: payment.id || `pay-${idx + 1}`,
      paymentMethod: payment.paymentMethod,
      amount: payment.amount.toString(),
      paymentStatus: payment.paymentStatus,
      verifiedAt: payment.verifiedAt
        ? payment.verifiedAt instanceof Date
          ? payment.verifiedAt.toISOString()
          : payment.verifiedAt
        : null,
      verifiedById: payment.verifiedById ?? null,
      referenceNumber: payment.referenceNumber ?? null,
      notes: payment.notes ?? null,
    })),
    statusHistory: (order.statusHistory || []).map((h) => ({
      id: h.id,
      fromStatus: h.fromStatus,
      toStatus: h.toStatus,
      reason: h.reason ?? null,
      actorId: h.actorId,
      actorName: h.actor?.name ?? null,
      createdAt:
        h.createdAt instanceof Date
          ? h.createdAt.toISOString()
          : h.createdAt,
    })),
  };
}

function existingOrderResult(order, payloadDigest) {
  if (order.payloadHash !== payloadDigest) {
    throw new PosError(
      "IDEMPOTENCY_KEY_REUSED",
      409,
      "ID transaksi sudah digunakan dengan isi yang berbeda.",
    );
  }
  return order;
}

// P2002 pada unique index platformOrderId ShopeeFoodOrder selalu dilaporkan
// sebagai konflik pesanan platform (409 generik), apa pun crew/outlet yang
// mengirim. Pesan sengaja tidak membeberkan order atau outlet pemilik ID.
function isShopeePlatformOrderConflict(error) {
  const target = error?.meta?.target;
  const targets = Array.isArray(target) ? target : [target];
  return targets.some(
    (entry) =>
      typeof entry === "string" &&
      entry.includes("ShopeeFoodOrder_platformOrderId_key"),
  );
}

function platformOrderAlreadyRecorded() {
  return new PosError(
    "PLATFORM_ORDER_ALREADY_RECORDED",
    409,
    "Platform order ini sudah pernah dicatat dan tidak dapat didaftarkan kembali.",
  );
}

const PLATFORM_ORDER_CONFLICT_MESSAGE =
  "Platform order ini sudah pernah dicatat dan tidak dapat didaftarkan kembali.";

function asDecimal(value) {
  return new Prisma.Decimal(value.toString());
}

function assertOfflinePricesMatch(payload, variants, addOns) {
  for (const item of payload.items) {
    const variant = variants.get(item.productVariantId);
    if (!asDecimal(item.expectedVariantPrice).equals(variant.price)) {
      throw new PosError(
        "PRICE_CHANGED",
        409,
        "Harga katalog berubah. Periksa kembali keranjang sebelum mengirim.",
      );
    }

    for (const selection of item.addOns) {
      const addOn = addOns.get(selection.addOnId);
      if (!asDecimal(selection.expectedUnitPrice).equals(addOn.price)) {
        throw new PosError(
          "PRICE_CHANGED",
          409,
          "Harga katalog berubah. Periksa kembali keranjang sebelum mengirim.",
        );
      }
    }
  }
}

// F-03: satu-satunya tempat memeriksa metode QRIS, dipakai sebelum dan di dalam
// financial lock agar validasi tidak menyimpang antar blok.
function assertQrisMethod(order) {
  const payments = order.payments || [];
  const hasQris =
    order.paymentMethod === "QRIS" || payments.some((p) => p.paymentMethod === "QRIS");
  if (!hasQris) {
    throw new PosError(
      "INVALID_PAYMENT_METHOD",
      400,
      "Transaksi ini tidak menggunakan metode QRIS.",
    );
  }
}

// Pemotongan stok otomatis dari resep varian (Keputusan Pra-UAT 05).
// Dipanggil di dalam transaksi order: stok kurang membatalkan order juga,
// sehingga tidak ada penjualan tanpa catatan bahan.

async function deductRecipeStock({
  tx,
  outletId,
  crewId,
  items,
  orderNumber,
  createdAt,
}) {
  if (typeof tx.recipeItem?.findMany !== "function") {
    throw new TypeError("RecipeItem Prisma delegate tidak tersedia.");
  }

  const variantIds = [...new Set(items.map((item) => item.productVariantId))];

  const recipes = await tx.recipeItem.findMany({
    where: { productVariantId: { in: variantIds } },
  });

  if (recipes.length === 0) return;

  if (
    typeof tx.outletStock?.updateMany !== "function" ||
    typeof tx.outletStock?.findUnique !== "function" ||
    typeof tx.stockMovement?.create !== "function"
  ) {
    throw new TypeError("Delegate Prisma untuk pemotongan stok tidak tersedia.");
  }

  const needed = new Map();

  for (const item of items) {
    for (const recipe of recipes) {
      if (recipe.productVariantId !== item.productVariantId) continue;

      const amount = new Prisma.Decimal(recipe.quantity.toString())
        .mul(item.quantity);

      const current =
        needed.get(recipe.inventoryItemId) ?? new Prisma.Decimal(0);

      needed.set(recipe.inventoryItemId, current.add(amount));
    }
  }

  for (const [inventoryItemId, quantity] of needed) {
    if (quantity.lte(0)) continue;

    // Pengurangan atomik: database hanya mengurangi jika stok mencukupi.
    const updated = await tx.outletStock.updateMany({
      where: {
        outletId,
        inventoryItemId,
        quantity: { gte: quantity },
      },
      data: {
        quantity: { decrement: quantity },
      },
    });

    if (updated.count !== 1) {
      const stock = await tx.outletStock.findUnique({
        where: {
          outletId_inventoryItemId: { outletId, inventoryItemId },
        },
      });

      const available = new Prisma.Decimal(
        stock?.quantity?.toString() ?? "0",
      );

      throw new PosError(
        "INSUFFICIENT_STOCK",
        409,
        `Stok bahan tidak cukup untuk pesanan ini (kurang ${quantity.sub(available).toString()}). Lakukan penyesuaian stok atau opname.`,
      );
    }

    // Baca hasil setelah decrement dalam transaksi yang sama.
    const stockAfter = await tx.outletStock.findUnique({
      where: {
        outletId_inventoryItemId: { outletId, inventoryItemId },
      },
    });

    if (!stockAfter) {
      throw new Error("Stok tidak ditemukan setelah pemotongan.");
    }

    const after = new Prisma.Decimal(stockAfter.quantity.toString());
    const before = after.add(quantity);

    await tx.stockMovement.create({
      data: {
        outletId,
        inventoryItemId,
        createdById: crewId,
        type: "OUT",
        quantity: quantity.neg(),
        note: "Pemotongan stok otomatis dari resep transaksi POS",
        referenceCode: orderNumber,
        quantityBefore: before,
        quantityAfter: after,
        createdAt,
      },
    });
  }
}

async function createOrder({
  prisma,
  outletId,
  crewId,
  payload,
  now,
  orderNumberFactory,
}) {
  const payloadDigest = hashPayload(payload);

  // platformOrderId bersifat globally unique: duplikasi apa pun sumbernya
  // (crew sama, crew lain di outlet sama, atau lintas outlet) adalah konflik
  // 409, bukan replay idempoten. Cek ini berjalan sebelum idempotensi order.
  if (payload.platformOrderId) {
    const existingPlatform = await prisma.shopeeFoodOrder.findUnique({
      where: { platformOrderId: payload.platformOrderId },
      select: { id: true },
    });
    if (existingPlatform) {
      throw platformOrderAlreadyRecorded();
    }
  }

  const uniqueWhere = idempotencyWhere({
    outletId,
    crewId,
    clientTransactionId: payload.clientTransactionId,
  });
  const existing = await prisma.order.findUnique({
    where: uniqueWhere,
    include: ORDER_INCLUDE,
  });
  if (existing) {
    return { order: existingOrderResult(existing, payloadDigest), replayed: true };
  }

  try {
    const created = await prisma.$transaction(async (tx) => {
      return withFinancialLock(tx, outletId, async () => {
        const transactionExisting = await tx.order.findUnique({
          where: uniqueWhere,
          include: ORDER_INCLUDE,
        });
        if (transactionExisting) {
          return existingOrderResult(transactionExisting, payloadDigest);
        }

        const createdAt = now();
        const dateStr = toJakartaDateString(createdAt);
        const monthStr = toJakartaMonthString(createdAt);

        // Check Daily Closing
        if (tx.closingRecord?.findUnique) {
          const dailyClosing = await tx.closingRecord.findUnique({
            where: {
              outletId_closingType_periodKey: {
                outletId,
                closingType: "DAILY",
                periodKey: dateStr,
              },
            },
          });
          if (dailyClosing && dailyClosing.status === "CLOSED") {
            throw new PosError(
              "PERIOD_CLOSED",
              400,
              "Periode harian transaksi ini sudah ditutup closing. Reopen closing terlebih dahulu untuk membuat pesanan baru.",
            );
          }

          // Check Monthly Closing
          const monthlyClosing = await tx.closingRecord.findUnique({
            where: {
              outletId_closingType_periodKey: {
                outletId,
                closingType: "MONTHLY",
                periodKey: monthStr,
              },
            },
          });
          if (monthlyClosing && monthlyClosing.status === "CLOSED") {
            throw new PosError(
              "PERIOD_CLOSED",
              400,
              "Periode bulanan transaksi ini sudah ditutup closing. Reopen closing terlebih dahulu untuk membuat pesanan baru.",
            );
          }
        }

      const variantIds = [...new Set(payload.items.map((item) => item.productVariantId))];
      const variantsResult = await tx.productVariant.findMany({
        where: {
          id: { in: variantIds },
          isActive: true,
          product: { isActive: true },
        },
        include: { product: { select: { id: true, name: true, isActive: true } } },
      });
      const variants = new Map(variantsResult.map((item) => [item.id, item]));
      if (variants.size !== variantIds.length) {
        throw new PosError(
          "CATALOG_ITEM_UNAVAILABLE",
          409,
          "Produk atau varian sudah tidak tersedia. Muat ulang katalog.",
        );
      }

      // Validasi ketersediaan menu per outlet (OutletProductAvailability)
      let availableProductIds = new Set();
      if (tx.outletProductAvailability?.findMany) {
        const availabilities = await tx.outletProductAvailability.findMany({
          where: { outletId },
          select: { productId: true },
        });
        availableProductIds = new Set(availabilities.map((a) => a.productId));
      }
      const unavailableVariant = variantsResult.find(
        (v) => !availableProductIds.has(v.product.id),
      );
      if (unavailableVariant) {
        throw new PosError(
          "CATALOG_ITEM_UNAVAILABLE",
          409,
          `Produk "${unavailableVariant.product.name}" tidak tersedia di outlet ini. Muat ulang katalog.`,
        );
      }

      const addOnIds = [
        ...new Set(payload.items.flatMap((item) => item.addOns.map((addOn) => addOn.addOnId))),
      ];
      const addOnsResult = addOnIds.length
        ? await tx.addOn.findMany({
            where: { id: { in: addOnIds }, isActive: true },
          })
        : [];
      const addOns = new Map(addOnsResult.map((item) => [item.id, item]));
      if (addOns.size !== addOnIds.length) {
        throw new PosError(
          "CATALOG_ITEM_UNAVAILABLE",
          409,
          "Add-on sudah tidak tersedia. Muat ulang katalog.",
        );
      }

      if (payload.recordedOffline) {
        assertOfflinePricesMatch(payload, variants, addOns);
      }

      let total = new Prisma.Decimal(0);
      const items = payload.items.map((item) => {
        const variant = variants.get(item.productVariantId);
        const addOnSelections = item.addOns.map((selection) => {
          const addOn = addOns.get(selection.addOnId);
          if (addOn.price.lt(0)) {
            throw new PosError(
              "CATALOG_ITEM_UNAVAILABLE",
              409,
              "Harga katalog tidak valid. Hubungi pengelola.",
            );
          }
          return {
            addOnId: addOn.id,
            addOnName: addOn.name,
            quantity: selection.quantity,
            unitPrice: addOn.price,
          };
        });

        if (variant.price.lt(0)) {
          throw new PosError(
            "CATALOG_ITEM_UNAVAILABLE",
            409,
            "Harga katalog tidak valid. Hubungi pengelola.",
          );
        }

        const perUnit = addOnSelections.reduce(
          (lineTotal, addOn) =>
            lineTotal.add(addOn.unitPrice.mul(addOn.quantity)),
          variant.price,
        );
        const lineSubtotal = perUnit.mul(item.quantity);
        total = total.add(lineSubtotal);

        return {
          productVariantId: variant.id,
          productName: variant.product.name,
          variantName: variant.name,
          quantity: item.quantity,
          unitPrice: variant.price,
          subtotal: lineSubtotal,
          addOns: { create: addOnSelections },
        };
      });

      // Validate or construct payment lines
      let paymentRecords = [];
      let primaryPaymentMethod = payload.paymentMethod;

      if (Array.isArray(payload.payments) && payload.payments.length > 0) {
        let totalPaid = new Prisma.Decimal(0);
        for (const p of payload.payments) {
          const amt = new Prisma.Decimal(p.amount);
          if (amt.lte(0)) {
            throw new PosError(
              "VALIDATION_ERROR",
              400,
              "Nominal pembayaran harus lebih besar dari 0.",
            );
          }
          totalPaid = totalPaid.add(amt);
          paymentRecords.push({
            paymentMethod: p.paymentMethod,
            amount: amt,
            paymentStatus:
              p.paymentMethod === "QRIS"
                ? "PENDING_RECONCILIATION"
                : "LUNAS",
          });
        }

        if (!totalPaid.equals(total)) {
          if (totalPaid.lt(total)) {
            const diff = total.sub(totalPaid);
            throw new PosError(
              "PAYMENT_AMOUNT_MISMATCH",
              400,
              `Jumlah pembayaran (Rp ${totalPaid}) kurang dari total transaksi (Rp ${total}). Kurang Rp ${diff}. Status: belum lunas.`,
            );
          } else {
            const diff = totalPaid.sub(total);
            throw new PosError(
              "PAYMENT_AMOUNT_MISMATCH",
              400,
              `Jumlah pembayaran (Rp ${totalPaid}) melebihi total transaksi (Rp ${total}). Lebih Rp ${diff}.`,
            );
          }
        }

        const methods = [...new Set(paymentRecords.map((p) => p.paymentMethod))];
        primaryPaymentMethod = methods.length > 1 ? "SPLIT" : methods[0];
      } else {
        primaryPaymentMethod = payload.paymentMethod || "CASH";
        paymentRecords.push({
          paymentMethod: primaryPaymentMethod,
          amount: total,
          paymentStatus:
            primaryPaymentMethod === "QRIS"
              ? "PENDING_RECONCILIATION"
              : "LUNAS",
        });
      }

      const hasPendingPayment = paymentRecords.some(
        (p) =>
          p.paymentStatus === "PENDING_RECONCILIATION" ||
          p.paymentStatus === "BELUM_LUNAS",
      );
      const overallPaymentStatus = hasPendingPayment
        ? "PENDING_RECONCILIATION"
        : "LUNAS";

      // Kembalian tunai dihitung dari uang tunai yang benar-benar diterima
      // (alokasi CASH pada order ini), bukan dari total order. Untuk order CASH
      // murni alokasi tunai = total, sehingga perilakunya tetap sama. Order
      // tanpa komponen tunai (QRIS/ShopeeFood) tidak menerima cashReceived.
      const cashPortion = paymentRecords
        .filter((payment) => payment.paymentMethod === "CASH")
        .reduce((sum, payment) => sum.add(payment.amount), new Prisma.Decimal(0));

      let change = null;
      if (payload.cashReceived !== undefined && payload.cashReceived !== null) {
        if (cashPortion.lte(0)) {
          throw new PosError(
            "VALIDATION_ERROR",
            400,
            "cashReceived hanya berlaku untuk pembayaran dengan komponen tunai.",
          );
        }
        const received = new Prisma.Decimal(payload.cashReceived);
        if (received.lt(cashPortion)) {
          throw new PosError(
            "PAYMENT_AMOUNT_MISMATCH",
            400,
            `Uang diterima (Rp ${received}) kurang dari alokasi tunai (Rp ${cashPortion}).`,
          );
        }
        change = received.sub(cashPortion);
      }

      const order = await tx.order.create({
        data: {
          outletId,
          crewId,
          orderNumber: orderNumberFactory(),
          clientTransactionId: payload.clientTransactionId,
          payloadHash: payloadDigest,
          status: "COMPLETED",
          paymentMethod: primaryPaymentMethod,
          paymentStatus: overallPaymentStatus,
          subtotal: total,
          total,
          createdAt,
          completedAt: createdAt,
          items: {
            create: items,
          },
          payments: {
            create: paymentRecords,
          },
        },
        include: ORDER_INCLUDE,
      });

      if (tx.orderStatusHistory?.create) {
        await tx.orderStatusHistory.create({
          data: {
            orderId: order.id,
            fromStatus: "COMPLETED",
            toStatus: "COMPLETED",
            reason: "Pesanan selesai dibuat",
            actorId: crewId,
            createdAt,
          },
        });
      }

      // Penanda sumber pesanan: order tetap order POS biasa, baris ini hanya
      // menautkan platformOrderId agar rekap per channel bisa dipisahkan.
      if (payload.platformOrderId && tx.shopeeFoodOrder?.create) {
        try {
          await tx.shopeeFoodOrder.create({
            data: {
              outletId,
              orderId: order.id,
              platformOrderId: payload.platformOrderId,
              totalAmount: total,
              paymentMethod: primaryPaymentMethod,
              paymentStatus: overallPaymentStatus,
              items: JSON.stringify(
                items.map((item) => ({
                  productName: item.productName,
                  variantName: item.variantName,
                  quantity: item.quantity,
                  unitPrice: item.unitPrice.toString(),
                })),
              ),
              createdAt,
            },
          });
        } catch (error) {
          // Identifikasi berdasarkan operasi yang gagal: P2002 tepat pada
          // insert ShopeeFoodOrder berarti bentrok unique platformOrderId
          // (unique global, tidak berubah). Error domain ini tetap
          // membatalkan transaksi, jadi tidak ada order parsial.
          if (error?.code === "P2002") {
            throw new PosError(
              "PLATFORM_ORDER_ALREADY_RECORDED",
              409,
              PLATFORM_ORDER_CONFLICT_MESSAGE,
            );
          }
          throw error;
        }
      }

      await deductRecipeStock({
        tx,
        outletId,
        crewId,
        items: payload.items,
        orderNumber: order.orderNumber,
        createdAt,
      });

      return { order, change };
      }); // closes withFinancialLock
    });

    return { order: created.order, change: created.change, replayed: false };
  } catch (error) {
    if (error?.code !== "P2002") {
      throw error;
    }

    // Race antara pre-check dan insert: P2002 pada unique platformOrderId
    // tetap dilaporkan sebagai konflik platform (409), bukan error server.
    if (isShopeePlatformOrderConflict(error)) {
      throw platformOrderAlreadyRecorded();
    }

    const racedOrder = await prisma.order.findUnique({
      where: uniqueWhere,
      include: ORDER_INCLUDE,
    });

    if (racedOrder) {
      return {
        order: existingOrderResult(racedOrder, payloadDigest),
        replayed: true,
      };
    }

    // P2002 bukan dari kunci idempotensi (outlet+crew+clientTransactionId).
    // P2002 dari operasi lain tetap error generik (500), tanpa menebak
    // dari keberadaan platformOrderId.
    throw error;
  }
}

export class PosRoutes extends BaseService {
  #deps;

  constructor(deps) {
    super(deps.prisma);
    this.#deps = deps;
  }

  createRouter() {
    const {
      prisma,
      accessTokenSecret,
      now = () => new Date(),
      orderNumberFactory = randomUUID,
    } = this.#deps;
    const routes = new Hono();
  const authenticate = createAuthenticationMiddleware({
    prisma,
    accessTokenSecret,
    now,
  });

  routes.get("/:outletId/catalog", authenticate, async (c) => {
    const outletId = c.req.param("outletId");
    assertOutletId(outletId);
    const auth = c.get("auth");
    await requireCrewMembership(prisma, auth.userId, outletId);

    const productWhere = {
      isActive: true,
      variants: { some: { isActive: true } },
      // Produk global (outletId null) + produk khusus outlet ini.
      OR: [{ outletId: null }, { outletId }],
    };

    if (prisma.outletProductAvailability?.findMany) {
      productWhere.outletAvailabilities = {
        some: {
          outletId,
          isAvailable: true,
        },
      };
    }

    const [products, addOns] = await Promise.all([
      prisma.product.findMany({
        where: productWhere,
        select: {
          id: true,
          name: true,
          category: true,
          variants: {
            where: { isActive: true },
            select: { id: true, name: true, price: true },
            orderBy: { name: "asc" },
          },
        },
        orderBy: { name: "asc" },
      }),
      prisma.addOn.findMany({
        where: { isActive: true },
        select: { id: true, name: true, price: true },
        orderBy: { name: "asc" },
      }),
    ]);

    return c.json({
      success: true,
      data: {
        outletId,
        products: products.map((product) => ({
          ...product,
          variants: product.variants.map((variant) => ({
            ...variant,
            price: variant.price.toString(),
          })),
        })),
        addOns: addOns.map((addOn) => ({
          ...addOn,
          price: addOn.price.toString(),
        })),
      },
    });
  });

  routes.post("/:outletId/orders", authenticate, async (c) => {
    const outletId = c.req.param("outletId");
    assertOutletId(outletId);
    const auth = c.get("auth");
    await requireCrewMembership(prisma, auth.userId, outletId);

    let payload;
    try {
      const raw = await c.req.json();
      if (raw.platformOrderId) {
        // ShopeeFood: order POS biasa + platformOrderId sebagai idempotency key
        payload = shopeeOrderSchema.parse({ ...raw, clientTransactionId: raw.platformOrderId });
      } else {
        payload = orderSchema.parse(raw);
      }
    } catch (err) {
      if (err instanceof z.ZodError) throw new PosError("VALIDATION_ERROR", 400, err.issues[0].message);
      throw err;
    }

    let result;
    try {
      result = await createOrder({
        prisma,
        outletId,
        crewId: auth.userId,
        payload,
        now,
        orderNumberFactory,
      });
    } catch (error) {
      throw error;
    }

    await writeAuditLog(prisma, {
      actorUserId: auth.userId,
      sessionId: auth.sessionId,
      outletId,
      action: result.replayed ? "ORDER_REPLAYED" : "ORDER_CREATED",
      resourceType: "Order",
      resourceId: result.order.id,
      metadata: {
        clientTransactionId: payload.clientTransactionId,
        recordedOffline: payload.recordedOffline,
        paymentMethod: result.order.paymentMethod,
        paymentStatus: result.order.paymentStatus,
        replayed: result.replayed,
      },
    });

    return c.json(
      {
        success: true,
        data: {
          order: orderDto(result.order),
          change: result.change ? result.change.toString() : null,
          replayed: result.replayed,
        },
      },
      result.replayed ? 200 : 201,
    );
  });

  routes.post("/:outletId/orders/:orderId/verify-qris", authenticate, async (c) => {
    const outletId = c.req.param("outletId");
    const orderId = c.req.param("orderId");
    assertOutletId(outletId);
    if (!orderId || orderId.length > 64) {
      throw new PosError("VALIDATION_ERROR", 400, "ID transaksi tidak valid.");
    }
    const auth = c.get("auth");
    await requireCrewOrManagerMembership(prisma, auth.userId, outletId);

    let body = {};
    try {
      body = await c.req.json();
    } catch {
      body = {};
    }

    // Keputusan Pra-UAT 03: verifikasi QRIS wajib menyertakan nomor referensi
    // (RRN) agar kasir tidak menandai lunas tanpa bukti mutasi.
    const referenceNumber =
      typeof body.referenceNumber === "string" ? body.referenceNumber.trim() : "";
    if (!/^\d{6,24}$/.test(referenceNumber)) {
      throw new PosError(
        "VALIDATION_ERROR",
        400,
        "Nomor referensi (RRN) wajib diisi, 6-24 digit dari struk atau mutasi QRIS.",
      );
    }

    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: ORDER_INCLUDE,
    });

    if (!order || order.outletId !== outletId) {
      throw new PosError("ORDER_NOT_FOUND", 404, "Transaksi tidak ditemukan.");
    }

    assertQrisMethod(order);

    // Validasi awal (sebelum lock): status order & baris pembayaran harus bisa diverifikasi.
    resolveQrisVerification(order);

    // Acquire financial lock within the transaction (lock covers all financial ops per outlet)
    const result = await prisma.$transaction(async (tx) => {
      return withFinancialLock(tx, outletId, async () => {
        // Re-fetch order within the transaction (uses tx, not root prisma)
        const updatedOrder = await tx.order.findUnique({
          where: { id: orderId },
          include: ORDER_INCLUDE,
        });

        if (!updatedOrder || updatedOrder.outletId !== outletId) {
          throw new PosError("ORDER_NOT_FOUND", 404, "Transaksi tidak ditemukan.");
        }

        // Status order adalah otoritas: order yang dibatalkan tidak boleh diverifikasi.
        if (updatedOrder.status === "CANCELLED") {
          throw new PosError(
            "ORDER_CANCELLED",
            409,
            "Transaksi ini sudah dibatalkan. Verifikasi QRIS tidak dapat dilakukan.",
          );
        }

        assertQrisMethod(updatedOrder);

        const updatedPendingPayments = resolveQrisVerification(updatedOrder);

        // Check if period is closed (financial lock ensures serialization)
        const verifyTime = now();
        const dateStr = toJakartaDateString(updatedOrder.createdAt);
        const monthStr = toJakartaMonthString(updatedOrder.createdAt);
        const dailyClosing = await tx.closingRecord.findUnique({
          where: {
            outletId_closingType_periodKey: {
              outletId,
              closingType: "DAILY",
              periodKey: dateStr,
            },
          },
        });
        if (dailyClosing && dailyClosing.status === "CLOSED") {
          throw new PosError(
            "PERIOD_CLOSED",
            400,
            "Periode harian transaksi ini sudah ditutup closing. Reopen closing terlebih dahulu untuk memverifikasi QRIS.",
          );
        }

        const monthlyClosing = await tx.closingRecord.findUnique({
          where: {
            outletId_closingType_periodKey: {
              outletId,
              closingType: "MONTHLY",
              periodKey: monthStr,
            },
          },
        });
        if (monthlyClosing && monthlyClosing.status === "CLOSED") {
          throw new PosError(
            "PERIOD_CLOSED",
            400,
            "Periode bulanan transaksi ini sudah ditutup closing. Reopen closing terlebih dahulu untuk memverifikasi QRIS.",
          );
        }

        const paymentStatus = updatedPendingPayments;

        if (paymentStatus.length > 0) {
          for (const p of paymentStatus) {
            await tx.orderPayment.update({
              where: { id: p.id },
              data: {
                paymentStatus: "LUNAS",
                verifiedAt: verifyTime,
                verifiedById: auth.userId,
                referenceNumber,
                notes: body.notes ? (p.notes ? `${p.notes}; ${body.notes}` : body.notes) : p.notes,
              },
            });
          }
        }

        const updatedOrderResult = await tx.order.update({
          where: { id: orderId },
          data: {
            paymentStatus: "LUNAS",
            verifiedAt: verifyTime,
            verifiedById: auth.userId,
          },
          include: ORDER_INCLUDE,
        });

        await writeAuditLog(tx, {
          actorUserId: auth.userId,
          sessionId: auth.sessionId,
          outletId,
          action: "QRIS_VERIFIED",
          resourceType: "Order",
          resourceId: orderId,
          metadata: {
            paymentStatus: "LUNAS",
            verifiedAt: verifyTime.toISOString(),
            notesProvided: Boolean(body.notes),
          },
        });

        return { order: updatedOrderResult, verifiedAt: verifyTime };
      });
    });

    return c.json({
      success: true,
      data: {
        order: orderDto(result.order),
        verifiedAt: result.verifiedAt.toISOString(),
        verifiedBy: { id: auth.userId },
      },
    });
  });

  // POST /:outletId/orders/:orderId/payment-unconfirmed — Crew menandai pembayaran belum diterima /
  // nominal tidak sesuai. Status order turun ke BELUM_LUNAS dan baris QRIS pending ikut ditandai.
  routes.post("/:outletId/orders/:orderId/payment-unconfirmed", authenticate, async (c) => {
    const outletId = c.req.param("outletId");
    const orderId = c.req.param("orderId");
    assertOutletId(outletId);
    if (!orderId || orderId.length > 64) {
      throw new PosError("VALIDATION_ERROR", 400, "ID transaksi tidak valid.");
    }
    const auth = c.get("auth");
    await requireCrewOrManagerMembership(prisma, auth.userId, outletId);

    let rawBody = {};
    try {
      rawBody = await c.req.json();
    } catch {
      rawBody = {};
    }
    let body;
    try {
      body = paymentNotReceivedSchema.parse(rawBody);
    } catch (error) {
      if (error instanceof z.ZodError) {
        throw new PosError("VALIDATION_ERROR", 400, error.issues[0].message);
      }
      throw error;
    }

    const order = await prisma.order.findUnique({ where: { id: orderId }, include: ORDER_INCLUDE });
    if (!order || order.outletId !== outletId) {
      throw new PosError("ORDER_NOT_FOUND", 404, "Transaksi tidak ditemukan.");
    }
    resolvePaymentNotReceived(order);

    const result = await prisma.$transaction(async (tx) => {
      return withFinancialLock(tx, outletId, async () => {
        const current = await tx.order.findUnique({
          where: { id: orderId },
          include: ORDER_INCLUDE,
        });
        if (!current || current.outletId !== outletId) {
          throw new PosError("ORDER_NOT_FOUND", 404, "Transaksi tidak ditemukan.");
        }
        const pendingLines = resolvePaymentNotReceived(current);

        const markedAt = now();
        const dailyClosing = await tx.closingRecord.findUnique({
          where: {
            outletId_closingType_periodKey: {
              outletId,
              closingType: "DAILY",
              periodKey: toJakartaDateString(current.createdAt),
            },
          },
        });
        if (dailyClosing && dailyClosing.status === "CLOSED") {
          throw new PosError(
            "PERIOD_CLOSED",
            400,
            "Periode harian transaksi ini sudah ditutup closing. Reopen closing terlebih dahulu untuk mengubah status pembayaran.",
          );
        }
        const monthlyClosing = await tx.closingRecord.findUnique({
          where: {
            outletId_closingType_periodKey: {
              outletId,
              closingType: "MONTHLY",
              periodKey: toJakartaMonthString(current.createdAt),
            },
          },
        });
        if (monthlyClosing && monthlyClosing.status === "CLOSED") {
          throw new PosError(
            "PERIOD_CLOSED",
            400,
            "Periode bulanan transaksi ini sudah ditutup closing. Reopen closing terlebih dahulu untuk mengubah status pembayaran.",
          );
        }

        for (const line of pendingLines) {
          await tx.orderPayment.update({
            where: { id: line.id },
            data: {
              paymentStatus: "BELUM_LUNAS",
              notes: body.notes ? (line.notes ? `${line.notes}; ${body.notes}` : body.notes) : line.notes,
            },
          });
        }

        const updated = await tx.order.update({
          where: { id: orderId },
          data: { paymentStatus: "BELUM_LUNAS" },
          include: ORDER_INCLUDE,
        });

        await writeAuditLog(tx, {
          actorUserId: auth.userId,
          sessionId: auth.sessionId,
          outletId,
          action: "PAYMENT_MARKED_NOT_RECEIVED",
          resourceType: "Order",
          resourceId: orderId,
          metadata: {
            paymentStatus: "BELUM_LUNAS",
            markedAt: markedAt.toISOString(),
            notesProvided: Boolean(body.notes),
            qrisLinesUpdated: pendingLines.length,
          },
        });

        return updated;
      });
    });

    return c.json({ success: true, data: { order: orderDto(result) } });
  });

  routes.get("/:outletId/orders", authenticate, async (c) => {
    const outletId = c.req.param("outletId");
    assertOutletId(outletId);
    const auth = c.get("auth");
    await requireCrewOrManagerMembership(prisma, auth.userId, outletId);

    const paymentStatus = c.req.query("paymentStatus");
    const orderStatus = c.req.query("status");
    const allowedOrderStatuses = new Set(["COMPLETED", "CANCELLED"]);
    if (orderStatus && !allowedOrderStatuses.has(orderStatus)) {
      throw new PosError("VALIDATION_ERROR", 400, "Status transaksi tidak valid.");
    }
    const allowedPaymentStatuses = new Set([
      "RECORDED",
      "PENDING_RECONCILIATION",
      "BELUM_LUNAS",
      "LUNAS",
      "REFUNDED",
    ]);
    if (paymentStatus && !allowedPaymentStatuses.has(paymentStatus)) {
      throw new PosError("VALIDATION_ERROR", 400, "Status pembayaran tidak valid.");
    }

    const requestedPage = Number.parseInt(c.req.query("page") || "1", 10);
    const requestedPageSize = Number.parseInt(
      c.req.query("pageSize") || c.req.query("limit") || "20",
      10,
    );
    if (
      !Number.isInteger(requestedPage) ||
      requestedPage < 1 ||
      !Number.isInteger(requestedPageSize) ||
      requestedPageSize < 1
    ) {
      throw new PosError("VALIDATION_ERROR", 400, "Pagination tidak valid.");
    }
    const page = requestedPage;
    const pageSize = Math.min(100, requestedPageSize);

    const where = {
      outletId,
      ...(orderStatus ? { status: orderStatus } : {}),
      ...(paymentStatus ? { paymentStatus } : {}),
    };

    const orders = await prisma.order.findMany({
      where,
      include: ORDER_INCLUDE,
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * pageSize,
      take: pageSize,
    });

    return c.json({
      success: true,
      data: {
        orders: orders.map(orderDto),
        pagination: {
          page,
          pageSize,
          hasNextPage: orders.length === pageSize,
        },
      },
    });
  });

  routes.get("/:outletId/orders/:orderId", authenticate, async (c) => {
    const outletId = c.req.param("outletId");
    const orderId = c.req.param("orderId");
    assertOutletId(outletId);
    if (!orderId || orderId.length > 64) {
      throw new PosError("VALIDATION_ERROR", 400, "ID transaksi tidak valid.");
    }
    const auth = c.get("auth");
    await requireCrewOrManagerMembership(prisma, auth.userId, outletId);

    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: ORDER_INCLUDE,
    });

    if (!order || order.outletId !== outletId) {
      throw new PosError("ORDER_NOT_FOUND", 404, "Transaksi tidak ditemukan.");
    }

    return c.json({
      success: true,
      data: {
        order: orderDto(order),
      },
    });
  });

  const cancelOrderSchema = z
    .object({
      reason: z
        .string()
        .trim()
        .min(5, "Alasan pembatalan minimal 5 karakter.")
        .max(255, "Alasan pembatalan maksimal 255 karakter."),
      recordWaste: z.boolean().default(true),
      notes: z.string().trim().max(255).optional(),
    });


  routes.post("/:outletId/orders/:orderId/cancel", authenticate, async (c) => {
    const outletId = c.req.param("outletId");
    const orderId = c.req.param("orderId");
    assertOutletId(outletId);
    if (!orderId || orderId.length > 64) {
      throw new PosError("VALIDATION_ERROR", 400, "ID transaksi tidak valid.");
    }
    const auth = c.get("auth");
    const membership = await requireCrewOrManagerMembership(prisma, auth.userId, outletId);
    // Pembatalan order adalah tindakan finansial: CREW wajib lewat persetujuan Manager.
    if (membership.role === "CREW") {
      throw new PosError(
        "FORBIDDEN",
        403,
        "Pembatalan pesanan memerlukan persetujuan Manager.",
      );
    }

    let body;
    try {
      const raw = await c.req.json();
      body = cancelOrderSchema.parse(raw);
    } catch (err) {
      const message =
        err?.issues?.[0]?.message ||
        "Format data pembatalan pesanan tidak valid.";
      throw new PosError("VALIDATION_ERROR", 400, message);
    }

    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: {
        items: {
          include: { addOns: true },
        },
        payments: true,
      },
    });

    if (!order || order.outletId !== outletId) {
      throw new PosError("ORDER_NOT_FOUND", 404, "Transaksi tidak ditemukan.");
    }

    if (order.status === "CANCELLED") {
      throw new PosError(
        "ORDER_ALREADY_CANCELLED",
        400,
        "Transaksi ini sudah dibatalkan sebelumnya.",
      );
    }

    // Acquire financial lock within the transaction (lock covers all financial ops per outlet)
    const result = await prisma.$transaction(async (tx) => {
      return withFinancialLock(tx, outletId, async () => {
        // Revalidasi di dalam lock: status dan data order bisa berubah sejak request masuk.
        const order = await tx.order.findUnique({
          where: { id: orderId },
          include: {
            items: {
              include: { addOns: true },
            },
            payments: true,
          },
        });

        if (!order || order.outletId !== outletId) {
          throw new PosError("ORDER_NOT_FOUND", 404, "Transaksi tidak ditemukan.");
        }

        if (order.status !== "COMPLETED") {
          throw new PosError(
            "ORDER_ALREADY_CANCELLED",
            400,
            "Transaksi ini sudah dibatalkan sebelumnya.",
          );
        }

        // Check if period is closed (financial lock ensures serialization)
        const dateStr = toJakartaDateString(order.createdAt);
        const monthStr = toJakartaMonthString(order.createdAt);
        const dailyClosing = await tx.closingRecord.findUnique({
          where: {
            outletId_closingType_periodKey: {
              outletId,
              closingType: "DAILY",
              periodKey: dateStr,
            },
          },
        });
        if (dailyClosing && dailyClosing.status === "CLOSED") {
          throw new PosError(
            "PERIOD_CLOSED",
            400,
            "Periode harian transaksi ini sudah ditutup closing. Reopen closing terlebih dahulu untuk membatalkan transaksi.",
          );
        }

        const monthlyClosing = await tx.closingRecord.findUnique({
          where: {
            outletId_closingType_periodKey: {
              outletId,
              closingType: "MONTHLY",
              periodKey: monthStr,
            },
          },
        });
        if (monthlyClosing && monthlyClosing.status === "CLOSED") {
          throw new PosError(
            "PERIOD_CLOSED",
            400,
            "Periode bulanan transaksi ini sudah ditutup closing. Reopen closing terlebih dahulu untuk membatalkan transaksi.",
          );
        }

        const cancelTime = now();

        // 1. Perbarui status setiap pembayaran menjadi REFUNDED
        if (order.payments && order.payments.length > 0) {
          for (const p of order.payments) {
            if (tx.orderPayment?.update) {
              await tx.orderPayment.update({
                where: { id: p.id },
                data: {
                  paymentStatus: "REFUNDED",
                  notes: p.notes
                    ? `${p.notes}; Dibatalkan: ${body.reason}`
                    : `Dibatalkan: ${body.reason}`,
                },
              });
            }
          }
        }

        // 2. Catat riwayat status perubahan
        if (tx.orderStatusHistory?.create) {
          await tx.orderStatusHistory.create({
            data: {
              orderId: order.id,
              fromStatus: order.status,
              toStatus: "CANCELLED",
              reason: body.reason,
              actorId: auth.userId,
              createdAt: cancelTime,
            },
          });
        }

        // 3. Guard kondisional: hanya satu request yang boleh mengubah status.
        // Waste hanya untuk item yang masih aktif di order ini: item yang sudah dibatalkan
        // lewat pembatalan item tidak boleh dicatat sebagai waste untuk kedua kalinya.
        const wasteItems =
          body.recordWaste && typeof tx.wasteRecord?.create === "function"
            ? (order.items || []).filter((item) => !item.cancelledAt)
            : [];
        const guard = await tx.order.updateMany({
          where: { id: order.id, outletId, status: "COMPLETED" },
          data: {
            status: "CANCELLED",
            paymentStatus: "REFUNDED",
            cancelledAt: cancelTime,
            cancelledById: auth.userId,
            cancellationReason: body.reason,
            isWasteRecorded: wasteItems.length > 0,
          },
        });
        if (guard.count !== 1) {
          throw new PosError(
            "ORDER_ALREADY_CANCELLED",
            409,
            "Transaksi ini sudah diproses oleh permintaan lain.",
          );
        }
        const updatedOrder = await tx.order.findUnique({
          where: { id: order.id },
          include: ORDER_INCLUDE,
        });

        // 4. Penulisan waste memakai daftar yang sama dengan penentu isWasteRecorded.
        for (let i = 0; i < wasteItems.length; i++) {
          const it = wasteItems[i];
          await tx.wasteRecord.create({
            data: {
              outletId,
              createdById: auth.userId,
              clientTransactionId: `waste:cancel:${order.id}:${it.id || i}`,
              itemName: `${it.productName} - ${it.variantName}`,
              category: "PRODUK_BATAL",
              quantity: new Prisma.Decimal(it.quantity.toString()),
              unit: "cup",
              description: `Pesanan dibatalkan #${order.orderNumber}: ${body.reason}`,
              wasteDate: cancelTime,
              createdAt: cancelTime,
            },
          });
        }

        // 5. Audit ditulis di transaksi yang sama agar tidak ada commit tanpa jejak.
        await writeAuditLog(tx, {
          actorUserId: auth.userId,
          sessionId: auth.sessionId,
          outletId,
          action: "ORDER_CANCELLED",
          resourceType: "Order",
          resourceId: order.id,
          metadata: {
            reason: body.reason,
            recordWaste: body.recordWaste,
            paymentStatus: "REFUNDED",
            status: "CANCELLED",
          },
        });

        return { order: updatedOrder, cancelTime };
      });
    });

    return c.json({
      success: true,
      data: {
        order: orderDto(result.order),
        cancellation: {
          cancelledAt: result.cancelTime.toISOString(),
          cancelledBy: { id: auth.userId },
          reason: body.reason,
          recordWaste: body.recordWaste,
        },
      },
    });
  });

  // Pembatalan per item (SRS BR-06). Hanya untuk pesanan yang belum lunas
  // (BELUM_LUNAS / PENDING_RECONCILIATION) supaya tidak ada refund sebagian diam-diam.
  // Pesanan LUNAS harus lewat pembatalan penuh agar pembayaran tercatat REFUNDED.
  routes.post(
    "/:outletId/orders/:orderId/items/:itemId/cancel",
    authenticate,
    async (c) => {
      const outletId = c.req.param("outletId");
      const orderId = c.req.param("orderId");
      const itemId = c.req.param("itemId");
      assertOutletId(outletId);
      if (!orderId || orderId.length > 64 || !itemId || itemId.length > 64) {
        throw new PosError("VALIDATION_ERROR", 400, "ID transaksi atau item tidak valid.");
      }
      const auth = c.get("auth");
      const membership = await requireCrewOrManagerMembership(prisma, auth.userId, outletId);
      // Sama seperti pembatalan penuh: CREW tidak boleh membatalkan item langsung.
      if (membership.role === "CREW") {
        throw new PosError(
          "FORBIDDEN",
          403,
          "Pembatalan item memerlukan persetujuan Manager.",
        );
      }

      let body;
      try {
        body = await c.req.json();
      } catch {
        throw new PosError("VALIDATION_ERROR", 400, "Format permintaan tidak valid.");
      }
      const reason = typeof body?.reason === "string" ? body.reason.trim() : "";
      if (reason.length < 5 || reason.length > 500) {
        throw new PosError(
          "VALIDATION_ERROR",
          400,
          "Alasan pembatalan item wajib diisi (minimal 5 karakter).",
        );
      }

      const result = await prisma.$transaction(async (tx) => {
        return withFinancialLock(tx, outletId, async () => {
          // Revalidasi di dalam lock agar dua pembatalan item tidak saling menimpa.
          const order = await tx.order.findUnique({
            where: { id: orderId },
            include: { items: true, payments: true },
          });
          if (!order || order.outletId !== outletId) {
            throw new PosError(
              "ORDER_NOT_FOUND",
              404,
              "Transaksi tidak ditemukan.",
            );
          }
          if (order.status !== "COMPLETED") {
            throw new PosError(
              "ORDER_NOT_EDITABLE",
              400,
              "Pembatalan per item hanya untuk transaksi yang masih aktif.",
            );
          }
          if (order.paymentStatus === "LUNAS") {
            throw new PosError(
              "FULL_CANCELLATION_REQUIRED",
              409,
              "Pesanan sudah lunas. Gunakan pembatalan pesanan penuh agar pembayaran tercatat sebagai refund.",
            );
          }

          const targetItem = order.items.find((item) => item.id === itemId);
          if (!targetItem) {
            throw new PosError(
              "ITEM_NOT_FOUND",
              404,
              "Item tidak ditemukan pada transaksi ini.",
            );
          }
          if (targetItem.cancelledAt) {
            throw new PosError(
              "ITEM_ALREADY_CANCELLED",
              409,
              "Item ini sudah dibatalkan.",
            );
          }

          const remainingItems = order.items.filter(
            (item) => item.id !== itemId && !item.cancelledAt,
          );
          if (remainingItems.length === 0) {
            throw new PosError(
              "FULL_CANCELLATION_REQUIRED",
              400,
              "Item terakhir tidak bisa dibatalkan sendiri. Gunakan pembatalan pesanan penuh.",
            );
          }
          if ((order.payments || []).length > 1) {
            throw new PosError(
              "SPLIT_PAYMENT_ITEM_CANCEL_UNSUPPORTED",
              409,
              "Transaksi split payment tidak mendukung pembatalan per item. Batalkan seluruh pesanan.",
            );
          }

          const newSubtotal = remainingItems.reduce(
            (sum, item) => sum.add(item.subtotal),
            new Prisma.Decimal(0),
          );

          const dateStr = toJakartaDateString(order.createdAt);
          const monthStr = toJakartaMonthString(order.createdAt);
          const dailyClosing = await tx.closingRecord?.findUnique?.({
            where: {
              outletId_closingType_periodKey: {
                outletId,
                closingType: "DAILY",
                periodKey: dateStr,
              },
            },
          });
          if (dailyClosing?.status === "CLOSED") {
            throw new PosError(
              "PERIOD_CLOSED",
              400,
              "Periode harian transaksi ini sudah ditutup closing. Reopen closing terlebih dahulu.",
            );
          }
          const monthlyClosing = await tx.closingRecord?.findUnique?.({
            where: {
              outletId_closingType_periodKey: {
                outletId,
                closingType: "MONTHLY",
                periodKey: monthStr,
              },
            },
          });
          if (monthlyClosing?.status === "CLOSED") {
            throw new PosError(
              "PERIOD_CLOSED",
              400,
              "Periode bulanan transaksi ini sudah ditutup closing. Reopen closing terlebih dahulu.",
            );
          }

          const cancelledAt = now();
          const guard = await tx.orderItem.updateMany({
            where: { id: targetItem.id, orderId: order.id, cancelledAt: null },
            data: {
              cancelledAt,
              cancelledById: auth.userId,
              cancellationReason: reason,
            },
          });
          if (guard.count !== 1) {
            throw new PosError(
              "ITEM_ALREADY_CANCELLED",
              409,
              "Item ini sudah diproses oleh permintaan lain.",
            );
          }

          // Pembayaran yang belum lunas ikut disesuaikan nominalnya agar
          // sum(payment) tetap sama dengan total order setelah item dibatalkan.
          // Status BELUM_LUNAS (payment-unconfirmed) juga harus disesuaikan,
          // bukan hanya PENDING_RECONCILIATION.
          if (order.payments.length === 1) {
            const [payment] = order.payments;
            const adjustableStatuses = ["PENDING_RECONCILIATION", "BELUM_LUNAS"];
            if (adjustableStatuses.includes(payment.paymentStatus)) {
              await tx.orderPayment.update({
                where: { id: payment.id },
                data: { amount: newSubtotal },
              });
            }
          }

          const updatedOrder = await tx.order.update({
            where: { id: order.id },
            data: { subtotal: newSubtotal, total: newSubtotal },
            include: ORDER_INCLUDE,
          });

          // Audit ditulis di transaksi yang sama agar tidak ada commit tanpa jejak.
          await writeAuditLog(tx, {
            actorUserId: auth.userId,
            sessionId: auth.sessionId,
            outletId,
            action: "ORDER_ITEM_CANCELLED",
            resourceType: "OrderItem",
            resourceId: targetItem.id,
            metadata: {
              orderId: order.id,
              reason,
              previousSubtotal: order.subtotal.toString(),
              newSubtotal: newSubtotal.toString(),
            },
          });

          return {
            order: updatedOrder,
            itemId: targetItem.id,
            previousTotal: order.total.toString(),
            newSubtotal,
          };
        });
      });

      return c.json({
        success: true,
        data: {
          order: orderDto(result.order),
          itemCancellation: {
            itemId: result.itemId,
            reason,
            cancelledById: auth.userId,
            previousTotal: result.previousTotal,
            newTotal: result.newSubtotal.toString(),
          },
        },
      });
    },
  );

    return routes;
  }
}

export function createPosRoutes(deps) {
  return new PosRoutes(deps).createRouter();
}
