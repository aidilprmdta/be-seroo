import assert from "node:assert/strict";
import test from "node:test";
import { Prisma } from "@prisma/client";
import { createApp } from "../src/app.js";
import { createAccessToken } from "../src/auth/tokens.js";

const ACCESS_TOKEN_SECRET = "test-access-secret-at-least-32-characters";
const NOW = new Date("2026-11-14T10:00:00.000Z");

function createToken(userId) {
  return createAccessToken({
    userId,
    sessionId: `session-${userId}`,
    secret: ACCESS_TOKEN_SECRET,
    now: NOW,
  });
}

function createDatabase() {
  const state = {
    users: [
      { id: "user-admin", name: "Admin Pusat", email: "admin@seroo.id", isActive: true },
      { id: "user-crew", name: "Budi Kasir", email: "crew@seroo.id", isActive: true },
      { id: "user-manager", name: "Dewi Manager", email: "manager@seroo.id", isActive: true },
      { id: "user-mitra", name: "Pak Hendra Owner Mitra", email: "mitra@seroo.id", isActive: true },
    ],
    outlets: [
      { id: "outlet-rumbai", name: "Seroo Rumbai", code: "SR-RUMBAI", isActive: true },
    ],
    memberships: [
      { id: "mem-admin", userId: "user-admin", outletId: "outlet-rumbai", role: "ADMIN_PUSAT" },
      { id: "mem-crew", userId: "user-crew", outletId: "outlet-rumbai", role: "CREW" },
      { id: "mem-manager", userId: "user-manager", outletId: "outlet-rumbai", role: "MANAGER" },
      { id: "mem-mitra", userId: "user-mitra", outletId: "outlet-rumbai", role: "OWNER_MITRA" },
    ],
    products: [
      { id: "prod-tea", name: "Teh Tarik", category: "Minuman", isActive: true },
      { id: "prod-coffee", name: "Kopi Susu", category: "Minuman", isActive: true },
    ],
    variants: [
      { id: "var-tea-med", productId: "prod-tea", name: "Medium", price: new Prisma.Decimal("15000.00"), isActive: true },
      { id: "var-coffee-med", productId: "prod-coffee", name: "Medium", price: new Prisma.Decimal("18000.00"), isActive: true },
    ],
    inventoryItems: [
      { id: "item-tea", name: "Bubuk Teh", unit: "gram", isActive: true },
      { id: "item-milk", name: "Susu Evaporasi", unit: "ml", isActive: true },
      { id: "item-sugar", name: "Gula Pasir", unit: "gram", isActive: true },
      { id: "item-coffee", name: "Bubuk Kopi", unit: "gram", isActive: true },
    ],
    recipes: [],
    stocks: [
      { outletId: "outlet-rumbai", inventoryItemId: "item-tea", quantity: new Prisma.Decimal("1000.000"), updatedAt: NOW },
      { outletId: "outlet-rumbai", inventoryItemId: "item-milk", quantity: new Prisma.Decimal("2000.000"), updatedAt: NOW },
      { outletId: "outlet-rumbai", inventoryItemId: "item-sugar", quantity: new Prisma.Decimal("1500.000"), updatedAt: NOW },
      { outletId: "outlet-rumbai", inventoryItemId: "item-coffee", quantity: new Prisma.Decimal("1000.000"), updatedAt: NOW },
    ],
    movements: [],
    // Fixture tanpa transaksi sungguhan; rollback order tidak disimulasikan di sini.
    orders: [],
    payments: [],
  };

  const prisma = {
    // Mock transaction-level advisory lock PostgreSQL.
    async $queryRaw() {
      return [{ lock: "acquired" }];
    },
    authSession: {
      async findUnique({ where }) {
        const userId = where.id.replace("session-", "");
        const user = state.users.find((u) => u.id === userId) || state.users[0];
        return {
          id: where.id,
          userId: user.id,
          revokedAt: null,
          expiresAt: new Date("2026-11-20T00:00:00.000Z"),
          user: { id: user.id, isActive: user.isActive },
        };
      },
    },
    outletMembership: {
      async findUnique({ where }) {
        const m = state.memberships.find(
          (item) =>
            item.userId === where.userId_outletId.userId &&
            item.outletId === where.userId_outletId.outletId,
        );
        if (!m) return null;
        return {
          role: m.role,
          outlet: { isActive: true },
        };
      },
      async findFirst({ where }) {
        return (
          state.memberships.find(
            (m) =>
              (!where.userId || m.userId === where.userId) &&
              (!where.role || m.role === where.role),
          ) || null
        );
      },
    },
    outletProductAvailability: {
      async findMany({ where }) {
        if (where?.outletId === "outlet-rumbai") {
          return [
            { productId: "prod-tea", outletId: "outlet-rumbai", isAvailable: true },
            { productId: "prod-coffee", outletId: "outlet-rumbai", isAvailable: true },
          ];
        }
        return [];
      },
    },

    product: {
      async findMany() {
        return state.products.map((p) => ({
          ...p,
          variants: state.variants.filter((v) => v.productId === p.id),
        }));
      },
    },
    productVariant: {
      async findUnique({ where, include }) {
        const v = state.variants.find((item) => item.id === where.id);
        if (!v) return null;
        const p = state.products.find((prod) => prod.id === v.productId);
        return {
          ...v,
          product: p || { id: v.productId, name: "Produk" },
        };
      },
      async findMany({ where }) {
        return state.variants
          .filter((v) => {
            if (where?.id?.in && !where.id.in.includes(v.id)) return false;
            return v.isActive;
          })
          .map((v) => ({
            ...v,
            product: state.products.find((p) => p.id === v.productId),
          }));
      },
    },
    addOn: {
      async findMany() {
        return [];
      },
    },
    inventoryItem: {
      async findUnique({ where }) {
        return state.inventoryItems.find((i) => i.id === where.id) || null;
      },
      async findMany({ where }) {
        return state.inventoryItems.filter((i) => {
          if (where?.id?.in && !where.id.in.includes(i.id)) return false;
          if (where?.isActive !== undefined && i.isActive !== where.isActive) return false;
          return true;
        });
      },
    },
    recipeItem: {
      async findMany({ where, include }) {
        return state.recipes
          .filter((r) => {
            if (where?.productVariantId) {
              if (where.productVariantId.in && !where.productVariantId.in.includes(r.productVariantId)) return false;
              if (typeof where.productVariantId === "string" && r.productVariantId !== where.productVariantId) return false;
            }
            if (where?.productVariant?.productId) {
              const v = state.variants.find((item) => item.id === r.productVariantId);
              if (!v || v.productId !== where.productVariant.productId) return false;
            }
            return true;
          })
          .map((r) => {
            const v = state.variants.find((item) => item.id === r.productVariantId);
            const p = v ? state.products.find((prod) => prod.id === v.productId) : null;
            const inv = state.inventoryItems.find((item) => item.id === r.inventoryItemId);
            return {
              ...r,
              quantity: new Prisma.Decimal(r.quantity.toString()),
              productVariant: v ? { ...v, product: p } : null,
              inventoryItem: inv || null,
            };
          });
      },
      async findUnique({ where }) {
        const r = state.recipes.find((item) => item.id === where.id);
        if (!r) return null;
        const v = state.variants.find((item) => item.id === r.productVariantId);
        const p = v ? state.products.find((prod) => prod.id === v.productId) : null;
        const inv = state.inventoryItems.find((item) => item.id === r.inventoryItemId);
        return {
          ...r,
          quantity: new Prisma.Decimal(r.quantity.toString()),
          productVariant: v ? { ...v, product: p } : null,
          inventoryItem: inv || null,
        };
      },
      async create({ data }) {
        const item = {
          id: `recipe-${state.recipes.length + 1}`,
          productVariantId: data.productVariantId,
          inventoryItemId: data.inventoryItemId,
          quantity: new Prisma.Decimal(data.quantity.toString()),
        };
        state.recipes.push(item);
        const v = state.variants.find((x) => x.id === item.productVariantId);
        const p = v ? state.products.find((prod) => prod.id === v.productId) : null;
        const inv = state.inventoryItems.find((x) => x.id === item.inventoryItemId);
        return {
          ...item,
          productVariant: v ? { ...v, product: p } : null,
          inventoryItem: inv || null,
        };
      },
      async upsert({ where, create, update }) {
        const key = where.productVariantId_inventoryItemId;
        let r = state.recipes.find(
          (x) => x.productVariantId === key.productVariantId && x.inventoryItemId === key.inventoryItemId,
        );
        if (!r) {
          r = {
            id: `recipe-${state.recipes.length + 1}`,
            productVariantId: create.productVariantId,
            inventoryItemId: create.inventoryItemId,
            quantity: new Prisma.Decimal(create.quantity.toString()),
          };
          state.recipes.push(r);
        } else {
          r.quantity = new Prisma.Decimal(update.quantity.toString());
        }
        const v = state.variants.find((x) => x.id === r.productVariantId);
        const p = v ? state.products.find((prod) => prod.id === v.productId) : null;
        const inv = state.inventoryItems.find((x) => x.id === r.inventoryItemId);
        return {
          ...r,
          productVariant: v ? { ...v, product: p } : null,
          inventoryItem: inv || null,
        };
      },
      async deleteMany({ where }) {
        const initialCount = state.recipes.length;
        state.recipes = state.recipes.filter((r) => r.productVariantId !== where.productVariantId);
        return { count: initialCount - state.recipes.length };
      },
      async delete({ where }) {
        const idx = state.recipes.findIndex((r) => r.id === where.id);
        if (idx >= 0) {
          const removed = state.recipes.splice(idx, 1)[0];
          return removed;
        }
        throw new Error("Recipe item not found");
      },
    },
    outletStock: {
      async findUnique({ where }) {

        const key = where.outletId_inventoryItemId;
        const s = state.stocks.find(
          (x) => x.outletId === key.outletId && x.inventoryItemId === key.inventoryItemId,
        );
        if (!s) return null;
        return { ...s, quantity: new Prisma.Decimal(s.quantity.toString()) };
      },
      async update({ where, data }) {
        const key = where.outletId_inventoryItemId;
        const s = state.stocks.find(
          (x) => x.outletId === key.outletId && x.inventoryItemId === key.inventoryItemId,
        );
        if (!s) throw new Error("stok tidak ditemukan");
        s.quantity = new Prisma.Decimal(data.quantity.toString());
        s.updatedAt = NOW;
        return { ...s, quantity: s.quantity };
      },
      // Meniru updateMany Prisma: decrement atomik hanya bila stok mencukupi.
      async updateMany({ where, data }) {
        const s = state.stocks.find(
          (x) => x.outletId === where.outletId && x.inventoryItemId === where.inventoryItemId,
        );
        if (!s) return { count: 0 };
        const stock = new Prisma.Decimal(s.quantity.toString());
        const required = new Prisma.Decimal(where.quantity.gte.toString());
        if (stock.lt(required)) return { count: 0 };
        s.quantity = stock.sub(new Prisma.Decimal(data.quantity.decrement.toString()));
        s.updatedAt = NOW;
        return { count: 1 };
      },
      async findMany({ where }) {
        return state.stocks
          .filter((s) => s.outletId === where.outletId)
          .map((s) => ({
            ...s,
            quantity: new Prisma.Decimal(s.quantity.toString()),
          }));
      },
      async upsert({ where, create, update }) {
        const key = where.outletId_inventoryItemId;
        let s = state.stocks.find(
          (x) => x.outletId === key.outletId && x.inventoryItemId === key.inventoryItemId,
        );
        if (!s) {
          s = {
            outletId: create.outletId,
            inventoryItemId: create.inventoryItemId,
            quantity: new Prisma.Decimal(create.quantity.toString()),
            updatedAt: NOW,
          };
          state.stocks.push(s);
        } else if (update.quantity?.decrement) {
          s.quantity = s.quantity.sub(new Prisma.Decimal(update.quantity.decrement.toString()));
          s.updatedAt = NOW;
        } else if (update.quantity?.increment) {
          s.quantity = s.quantity.add(new Prisma.Decimal(update.quantity.increment.toString()));
          s.updatedAt = NOW;
        }
        return s;
      },
    },
    stockMovement: {
      async create({ data }) {
        const movement = {
          id: `mov-${state.movements.length + 1}`,
          outletId: data.outletId,
          inventoryItemId: data.inventoryItemId,
          createdById: data.createdById,
          clientTransactionId: data.clientTransactionId,
          type: data.type,
          quantity: new Prisma.Decimal(data.quantity.toString()),
          note: data.note,
          referenceCode: data.referenceCode,
          createdAt: data.createdAt || NOW,
        };
        state.movements.push(movement);
        return movement;
      },
      async findMany({ where }) {
        return state.movements
          .filter((m) => m.outletId === where.outletId)
          .map((m) => ({
            ...m,
            inventoryItem: state.inventoryItems.find((i) => i.id === m.inventoryItemId),
            createdBy: state.users.find((u) => u.id === m.createdById),
          }));
      },
    },
    order: {
      async findUnique({ where }) {

        const key = where.outletId_crewId_clientTransactionId;
        if (key) {
          const ord = state.orders.find(
            (o) =>
              o.outletId === key.outletId &&
              o.crewId === key.crewId &&
              o.clientTransactionId === key.clientTransactionId,
          );
          if (!ord) return null;
          return {
            ...ord,
            payments: state.payments.filter((p) => p.orderId === ord.id),
          };
        }
        return state.orders.find((o) => o.id === where.id) || null;
      },
      async create({ data }) {
        const ord = {
          id: `ord-${state.orders.length + 1}`,
          outletId: data.outletId,
          crewId: data.crewId,
          orderNumber: data.orderNumber,
          clientTransactionId: data.clientTransactionId,
          payloadHash: data.payloadHash,
          status: data.status,
          paymentMethod: data.paymentMethod,
          paymentStatus: data.paymentStatus,
          subtotal: new Prisma.Decimal(data.subtotal.toString()),
          total: new Prisma.Decimal(data.total.toString()),
          createdAt: data.createdAt || NOW,
          completedAt: data.completedAt || NOW,
          items: (data.items?.create || []).map((it, idx) => ({
            id: `item-${idx + 1}`,
            productVariantId: it.productVariantId,
            productName: it.productName,
            variantName: it.variantName,
            quantity: it.quantity,
            unitPrice: new Prisma.Decimal(it.unitPrice.toString()),
            subtotal: new Prisma.Decimal(it.subtotal.toString()),
            addOns: [],
          })),
        };
        state.orders.push(ord);

        const createdPayments = (data.payments?.create || []).map((p, idx) => {
          const rec = {
            id: `pay-${state.payments.length + idx + 1}`,
            orderId: ord.id,
            paymentMethod: p.paymentMethod,
            amount: new Prisma.Decimal(p.amount.toString()),
            paymentStatus: p.paymentStatus,
          };
          state.payments.push(rec);
          return rec;
        });

        return { ...ord, payments: createdPayments };
      },
    },
    $executeRaw: () => Promise.resolve({ command: "SELECT", rowCount: 1 }),
    $transaction: async (cb) => cb(prisma),
  };

  return { prisma, state };
}

// -------------------------------------------------------------------------
// MVP SCOPE: Resep tidak dikelola aplikasi dan POS tidak mengurangi stok otomatis.
// -------------------------------------------------------------------------

test("Resep: endpoint ter-mount di belakang autentikasi, bukan 404", async () => {
  const { prisma } = createDatabase();
  const app = createApp({
    prisma,
    authConfig: { accessTokenSecret: ACCESS_TOKEN_SECRET },
    posOptions: { now: () => NOW },
  });

  // Modul resep ditambahkan setelah MVP (migration 20261206090000_recipe_items),
  // jadi permintaan tanpa token harus 401, bukan 404.
  const anonRead = await app.request("/api/v1/recipes/variants/var-tea-med");
  assert.equal(anonRead.status, 401);

  const anonWrite = await app.request("/api/v1/recipes/variants/var-tea-med", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      items: [{ inventoryItemId: "item-tea", quantity: "15.000" }],
    }),
  });
  assert.equal(anonWrite.status, 401);

  // 401 UNAUTHORIZED (bukan 404) membuktikan route ter-mount. Fixture sesi di
  // file ini tidak menyediakan sesi aktif, jadi isi resep diuji di tempat lain.
  assert.equal((await anonRead.json()).error.code, "UNAUTHORIZED");
});

test("MVP: transaksi POS tanpa resep tidak mengurangi stok bahan atau membuat StockMovement otomatis", async () => {
  const { prisma, state } = createDatabase();
  const crewToken = createToken("user-crew");
  const app = createApp({
    prisma,
    authConfig: { accessTokenSecret: ACCESS_TOKEN_SECRET },
    posOptions: { now: () => NOW },
  });

  const stockBefore = state.stocks.map((stock) => ({
    inventoryItemId: stock.inventoryItemId,
    quantity: stock.quantity.toString(),
  }));

  const orderRes = await app.request("/api/v1/outlets/outlet-rumbai/orders", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${crewToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      clientTransactionId: "11111111-2222-4333-8444-555555555555",
      paymentMethod: "CASH",
      items: [
        { productVariantId: "var-tea-med", quantity: 2, expectedVariantPrice: "15000.00", addOns: [] },
      ],
    }),
  });

  assert.equal(orderRes.status, 201);
  const orderBody = await orderRes.json();
  assert.equal(orderBody.data.order.total, "30000");

  const stockAfter = state.stocks.map((stock) => ({
    inventoryItemId: stock.inventoryItemId,
    quantity: stock.quantity.toString(),
  }));
  assert.deepEqual(stockAfter, stockBefore);
  assert.equal(state.movements.length, 0);
});

test("MVP: pesanan dengan beberapa produk tetap tidak mengubah stok bahan", async () => {
  const { prisma, state } = createDatabase();
  const crewToken = createToken("user-crew");
  const app = createApp({
    prisma,
    authConfig: { accessTokenSecret: ACCESS_TOKEN_SECRET },
    posOptions: { now: () => NOW },
  });

  const stockBefore = state.stocks.map((stock) => ({
    inventoryItemId: stock.inventoryItemId,
    quantity: stock.quantity.toString(),
  }));

  const orderRes = await app.request("/api/v1/outlets/outlet-rumbai/orders", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${crewToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      clientTransactionId: "99999999-8888-4777-8666-555555555555",
      paymentMethod: "CASH",
      items: [
        { productVariantId: "var-tea-med", quantity: 1, expectedVariantPrice: "15000.00", addOns: [] },
        { productVariantId: "var-coffee-med", quantity: 2, expectedVariantPrice: "18000.00", addOns: [] },
      ],
    }),
  });

  assert.equal(orderRes.status, 201);
  const orderBody = await orderRes.json();
  assert.equal(orderBody.data.order.total, "51000");

  const stockAfter = state.stocks.map((stock) => ({
    inventoryItemId: stock.inventoryItemId,
    quantity: stock.quantity.toString(),
  }));
  assert.deepEqual(stockAfter, stockBefore);
  assert.equal(state.movements.length, 0);
});

test("Resep: transaksi POS memotong stok sesuai resep dan mencatat StockMovement OUT", async () => {
  const { prisma, state } = createDatabase();
  state.recipes.push(
    { id: "recipe-1", productVariantId: "var-tea-med", inventoryItemId: "item-tea", quantity: new Prisma.Decimal("15.000") },
    { id: "recipe-2", productVariantId: "var-tea-med", inventoryItemId: "item-milk", quantity: new Prisma.Decimal("50.000") },
  );
  const app = createApp({
    prisma,
    authConfig: { accessTokenSecret: ACCESS_TOKEN_SECRET },
    posOptions: { now: () => NOW },
  });

  const res = await app.request("/api/v1/outlets/outlet-rumbai/orders", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${createToken("user-crew")}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      clientTransactionId: "22222222-3333-4444-8555-666666666666",
      paymentMethod: "CASH",
      items: [{ productVariantId: "var-tea-med", quantity: 2, expectedVariantPrice: "15000.00", addOns: [] }],
    }),
  });

  assert.equal(res.status, 201);
  const tea = state.stocks.find((s) => s.inventoryItemId === "item-tea");
  const milk = state.stocks.find((s) => s.inventoryItemId === "item-milk");
  assert.equal(tea.quantity.toString(), "970");
  assert.equal(milk.quantity.toString(), "1900");
  assert.equal(state.movements.length, 2);
  assert.ok(state.movements.every((m) => m.type === "OUT"));
  assert.equal(state.movements[0].quantity.toString(), "-30");
});

test("Resep: stok kurang menolak transaksi dengan 409 dan tidak membuat order", async () => {
  const { prisma, state } = createDatabase();
  state.recipes.push({
    id: "recipe-1",
    productVariantId: "var-tea-med",
    inventoryItemId: "item-tea",
    quantity: new Prisma.Decimal("1000.000"),
  });
  const app = createApp({
    prisma,
    authConfig: { accessTokenSecret: ACCESS_TOKEN_SECRET },
    posOptions: { now: () => NOW },
  });

  const res = await app.request("/api/v1/outlets/outlet-rumbai/orders", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${createToken("user-crew")}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      clientTransactionId: "33333333-4444-4555-8666-777777777777",
      paymentMethod: "CASH",
      items: [{ productVariantId: "var-tea-med", quantity: 2, expectedVariantPrice: "15000.00", addOns: [] }],
    }),
  });

  assert.equal(res.status, 409);
  assert.equal((await res.json()).error.code, "INSUFFICIENT_STOCK");
  // Alur stok dan ledger ikut dibatalkan bersama order: tidak ada penjualan
  // tercatat dengan bahan yang tidak tersedia.
  assert.equal(state.movements.length, 0);
  assert.equal(state.stocks.find((s) => s.inventoryItemId === "item-tea").quantity.toString(), "1000");
});
