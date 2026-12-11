import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import test from "node:test";
import { Prisma } from "@prisma/client";
import { createApp } from "../src/app.js";
import { createAccessToken } from "../src/auth/tokens.js";

const ACCESS_TOKEN_SECRET = "test-access-secret-at-least-32-characters";
const NOW = new Date("2026-11-13T10:00:00.000Z");
const CLIENT_TRANSACTION_ID = "e75f8268-4ed1-4f5c-b853-b4c25178a107";

function createPosDatabase(role = "CREW") {
  const state = {
    orders: [],
    shopeeFoodOrders: [],
    audits: [],
    statusHistory: [],
    wasteRecords: [],
    nextOrderId: 1,
  };
  const txJournal = new AsyncLocalStorage();
  const registerRollback = (remove) => txJournal.getStore()?.push(remove);
  const products = [
    {
      id: "product-1",
      name: "Minuman Uji",
      category: "Minuman",
      isActive: true,
    },
  ];
  const variants = [
    {
      id: "variant-medium",
      productId: "product-1",
      name: "Medium",
      price: new Prisma.Decimal("12000.00"),
      isActive: true,
      product: products[0],
    },
    {
      id: "variant-inactive",
      productId: "product-1",
      name: "Tidak Aktif",
      price: new Prisma.Decimal("5000.00"),
      isActive: false,
      product: products[0],
    },
  ];
  const addOns = [
    {
      id: "addon-1",
      name: "Topping Uji",
      price: new Prisma.Decimal("3000.00"),
      isActive: true,
    },
  ];
  const memberships = new Map([
    ["outlet-a", role],
    ["outlet-inactive", "CREW"],
  ]);
  const prisma = {
    authSession: {
      async findUnique({ where }) {
        const sessionUsers = { "session-1": "user-1", "session-2": "user-2" };
        const userId = sessionUsers[where.id];
        if (!userId) return null;
        return {
          id: where.id,
          userId,
          revokedAt: null,
          expiresAt: new Date("2026-11-14T10:00:00.000Z"),
          user: { id: userId, isActive: true },
        };
      },
    },
    outletMembership: {
      async findUnique({ where }) {
        const { userId, outletId } = where.userId_outletId;
        // outlet-b hanya untuk Crew kedua (user-2) agar test lintas-outlet lama
        // tetap 403 untuk user-1, sementara skenario P-SF01 bisa lintas outlet.
        const membershipRole =
          outletId === "outlet-b"
            ? userId === "user-2"
              ? role
              : null
            : memberships.get(outletId);
        if (!membershipRole) return null;
        return {
          role: membershipRole,
          outlet: {
            isActive: outletId !== "outlet-inactive",
          },
        };
      },
    },

    outletProductAvailability: {
      async findMany({ where }) {
        if (where?.outletId === "outlet-a" || where?.outletId === "outlet-b") {
          return [
            {
              productId: "product-1",
              outletId: where.outletId,
              isAvailable: true,
            },
          ];
        }
        if (where?.outletId === "outlet-inactive") {
          return [];
        }
        return [];
      },
    },
    product: {
      async findMany() {
        return products
          .filter((product) => product.isActive)
          .map((product) => ({
            ...product,
            variants: variants
              .filter(
                (variant) =>
                  variant.productId === product.id && variant.isActive,
              )
              .map(({ id, name, price }) => ({ id, name, price })),
          }))
          .filter((product) => product.variants.length > 0);
      },
    },
    addOn: {
      async findMany() {
        return addOns.filter((addOn) => addOn.isActive);
      },
    },
    productVariant: {
      async findMany({ where }) {
        return variants
          .filter(
            (variant) =>
              where.id.in.includes(variant.id) &&
              variant.isActive &&
              variant.product.isActive,
          )
          .map((variant) => ({
            ...variant,
            product: {
              id: variant.product.id,
              name: variant.product.name,
              isActive: variant.product.isActive,
            },
          }));
      },
    },
    recipeItem: {
      async findMany() {
        return [];
      },
    },
    order: {
      async findUnique({ where }) {
        if (where.id) {
          return state.orders.find((order) => order.id === where.id) ?? null;
        }
        const key = where.outletId_crewId_clientTransactionId;
        return (
          state.orders.find(
            (order) =>
              order.outletId === key.outletId &&
              order.crewId === key.crewId &&
              order.clientTransactionId === key.clientTransactionId,
          ) ?? null
        );
      },
      async create({ data }) {
        if (
          state.orders.some(
            (order) =>
              order.outletId === data.outletId &&
              order.crewId === data.crewId &&
              order.clientTransactionId === data.clientTransactionId,
          )
        ) {
          const error = new Error("unique conflict");
          error.code = "P2002";
          throw error;
        }

        const order = {
          ...data,
          id: `order-${state.nextOrderId++}`,
          items: data.items.create.map(({ addOns: itemAddOns, ...item }) => ({
            ...item,
            id: `item-${state.nextOrderId++}`,
            addOns: itemAddOns.create.map((addOn) => ({
              ...addOn,
              id: `order-addon-${state.nextOrderId++}`,
            })),
          })),
          payments: (data.payments?.create ?? []).map((payment) => ({
            verifiedAt: null,
            verifiedById: null,
            notes: null,
            ...payment,
            id: `payment-${state.nextOrderId++}`,
          })),
          statusHistory: [],
        };
        state.orders.push(order);
        registerRollback(() => {
          const index = state.orders.indexOf(order);
          if (index !== -1) state.orders.splice(index, 1);
        });
        return order;
      },
      async update({ where, data }) {
        const order = state.orders.find((item) => item.id === where.id);
        Object.assign(order, data);
        return order;
      },
      async updateMany({ where, data }) {
        const order = state.orders.find(
          (item) =>
            item.id === where.id &&
            (where.outletId === undefined || item.outletId === where.outletId) &&
            (where.status === undefined || item.status === where.status),
        );
        if (!order) return { count: 0 };
        Object.assign(order, data);
        return { count: 1 };
      },
    },
    orderItem: {
      async update({ where, data }) {
        for (const order of state.orders) {
          const item = order.items.find((entry) => entry.id === where.id);
          if (item) {
            Object.assign(item, data);
            return item;
          }
        }
        return null;
      },
      async updateMany({ where, data }) {
        for (const order of state.orders) {
          if (where.orderId !== undefined && order.id !== where.orderId) continue;
          const item = order.items.find((entry) => {
            if (entry.id !== where.id) return false;
            if (where.cancelledAt === undefined) return true;
            return where.cancelledAt === null
              ? !entry.cancelledAt
              : entry.cancelledAt === where.cancelledAt;
          });
          if (item) {
            Object.assign(item, data);
            return { count: 1 };
          }
        }
        return { count: 0 };
      },
    },
    orderPayment: {
      async update({ where, data }) {
        for (const order of state.orders) {
          const payment = order.payments.find((entry) => entry.id === where.id);
          if (payment) {
            Object.assign(payment, data);
            return payment;
          }
        }
        return null;
      },
    },
    shopeeFoodOrder: {
      async findUnique({ where }) {
        return (
          state.shopeeFoodOrders.find(
            (row) => row.platformOrderId === where.platformOrderId,
          ) ?? null
        );
      },
      async create({ data }) {
        if (
          state.shopeeFoodOrders.some(
            (row) => row.platformOrderId === data.platformOrderId,
          )
        ) {
          const error = new Error("unique conflict");
          error.code = "P2002";
          // Bentuk meta.target Prisma untuk unique index tunggal: nama index.
          error.meta = { target: "ShopeeFoodOrder_platformOrderId_key" };
          throw error;
        }
        state.shopeeFoodOrders.push(data);
        registerRollback(() => {
          const index = state.shopeeFoodOrders.indexOf(data);
          if (index !== -1) state.shopeeFoodOrders.splice(index, 1);
        });
        return { id: `shopee-${state.nextOrderId++}`, ...data };
      },
    },
    orderStatusHistory: {
      async create({ data }) {
        const row = { id: `history-${state.statusHistory.length + 1}`, ...data };
        state.statusHistory.push(row);
        registerRollback(() => {
          const index = state.statusHistory.indexOf(row);
          if (index !== -1) state.statusHistory.splice(index, 1);
        });
        return row;
      },
    },
    wasteRecord: {
      async create({ data }) {
        const row = {
          id: `waste-${state.wasteRecords.length + 1}`,
          ...data,
        };
        state.wasteRecords.push(row);
        return row;
      },
    },
    auditLog: {
      async create({ data }) {
        const row = { id: `audit-${state.audits.length + 1}`, ...data };
        state.audits.push(row);
        return row;
      },
    },
    closingRecord: {
      async findUnique() {
        return null;
      },
    },
    async $queryRaw() {
      // Meniru pg_advisory_xact_lock: tidak ada state, hanya menandai lock dipanggil.
      state.financialLockCalls = (state.financialLockCalls ?? 0) + 1;
      return [{ lock: "acquired" }];
    },
    async $transaction(callback) {
      // Meniru rollback transaksi: setiap create mendaftarkan undo untuk baris
      // yang dibuatnya; bila callback melempar, undo dijalankan. Journal
      // per-transaksi (bukan truncate array) agar request konkuren yang
      // berbagi state tidak ikut terhapus.
      const journal = [];
      try {
        return await txJournal.run(journal, () => callback(prisma));
      } catch (error) {
        for (const undo of journal.reverse()) undo();
        throw error;
      }
    },
  };

  return { prisma, state, products, variants, addOns, memberships };
}

function createFixture(role = "CREW") {
  const database = createPosDatabase(role);
  const app = createApp({
    prisma: database.prisma,
    authConfig: { accessTokenSecret: ACCESS_TOKEN_SECRET },
    posOptions: { now: () => new Date(NOW) },
  });
  const accessToken = createAccessToken({
    userId: "user-1",
    sessionId: "session-1",
    secret: ACCESS_TOKEN_SECRET,
    now: NOW,
  });
  return { app, accessToken, ...database };
}

function orderPayload(overrides = {}) {
  return {
    clientTransactionId: CLIENT_TRANSACTION_ID,
    recordedOffline: false,
    paymentMethod: "CASH",
    items: [
      {
        productVariantId: "variant-medium",
        quantity: 2,
        expectedVariantPrice: "12000.00",
        addOns: [
          {
            addOnId: "addon-1",
            quantity: 1,
            expectedUnitPrice: "3000.00",
          },
        ],
      },
    ],
    ...overrides,
  };
}

function postOrder(app, accessToken, outletId, payload) {
  return app.request(`/api/v1/outlets/${outletId}/orders`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(payload),
  });
}

function postAction(app, accessToken, path, body = {}) {
  return app.request(path, {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

// Order tidak dapat dibuat lewat API dalam keadaan tertentu (mis. sudah CANCELLED),
// jadi disemai langsung ke state fixture dengan bentuk yang dibaca handler.
function seedQrisOrder(state, overrides = {}, itemCount = 2) {
  const seq = state.nextOrderId++;
  const createdAt = new Date(NOW);
  const orderId = overrides.id ?? `order-seed-${seq}`;
  const lineTotal = new Prisma.Decimal("12000.00").mul(itemCount);
  const order = {
    id: orderId,
    outletId: "outlet-a",
    crewId: "user-1",
    orderNumber: `SR-SEED-${seq}`,
    status: "COMPLETED",
    paymentMethod: "QRIS",
    paymentStatus: "PENDING_RECONCILIATION",
    clientTransactionId: null,
    payloadHash: null,
    subtotal: lineTotal,
    total: lineTotal,
    notes: null,
    verifiedAt: null,
    verifiedById: null,
    cancelledAt: null,
    cancelledById: null,
    cancellationReason: null,
    isWasteRecorded: false,
    createdAt,
    completedAt: createdAt,
    crew: { id: "user-1", name: "Crew Uji" },
    cancelledBy: null,
    items: Array.from({ length: itemCount }, (_, index) => ({
      id: `item-seed-${seq}-${index}`,
      orderId,
      productVariantId: "variant-medium",
      productName: "Minuman Uji",
      variantName: "Medium",
      quantity: 1,
      unitPrice: new Prisma.Decimal("12000.00"),
      subtotal: new Prisma.Decimal("12000.00"),
      cancelledAt: null,
      cancelledById: null,
      cancellationReason: null,
      addOns: [],
    })),
    payments: [
      {
        id: `payment-seed-${seq}`,
        orderId,
        paymentMethod: "QRIS",
        amount: lineTotal,
        paymentStatus: "PENDING_RECONCILIATION",
        notes: null,
        verifiedAt: null,
        verifiedById: null,
      },
    ],
    statusHistory: [],
  };
  Object.assign(order, overrides);
  state.orders.push(order);
  return order;
}

test("catalog returns only active products, variants, and add-ons for an authorized Crew", async () => {
  const { app, accessToken } = createFixture();
  const response = await app.request(
    "/api/v1/outlets/outlet-a/catalog",
    { headers: { authorization: `Bearer ${accessToken}` } },
  );
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.data.products.length, 1);
  assert.equal(body.data.products[0].variants[0].name, "Medium");
  assert.equal(body.data.products[0].variants[0].price, "12000");
  assert.deepEqual(body.data.addOns.map((item) => item.name), ["Topping Uji"]);
});

test("catalog and order endpoints reject another outlet and non-Crew roles", async () => {
  const crew = createFixture();
  const otherOutlet = await crew.app.request(
    "/api/v1/outlets/outside/catalog",
    { headers: { authorization: `Bearer ${crew.accessToken}` } },
  );
  assert.equal(otherOutlet.status, 403);

  const manager = createFixture("MANAGER");
  const write = await postOrder(
    manager.app,
    manager.accessToken,
    "outlet-a",
    orderPayload(),
  );
  assert.equal(write.status, 403);

  const owner = createFixture("OWNER");
  const ownerWrite = await postOrder(
    owner.app,
    owner.accessToken,
    "outlet-a",
    orderPayload(),
  );
  assert.equal(ownerWrite.status, 403);
});

test("backend calculates totals and persists immutable product and add-on snapshots", async () => {
  const { app, accessToken, state } = createFixture();
  const response = await postOrder(
    app,
    accessToken,
    "outlet-a",
    orderPayload(),
  );
  const body = await response.json();
  const order = body.data.order;

  assert.equal(response.status, 201);
  assert.equal(order.total, "30000");
  assert.equal(order.subtotal, "30000");
  assert.equal(order.items[0].productName, "Minuman Uji");
  assert.equal(order.items[0].variantName, "Medium");
  assert.equal(order.items[0].unitPrice, "12000");
  assert.equal(order.items[0].addOns[0].name, "Topping Uji");
  assert.equal(order.items[0].addOns[0].unitPrice, "3000");
  assert.equal(state.orders.length, 1);
});

test("repeated client transaction ID replays the original order without a duplicate", async () => {
  const { app, accessToken, state } = createFixture();
  const payload = orderPayload();
  const first = await postOrder(app, accessToken, "outlet-a", payload);
  const replay = await postOrder(app, accessToken, "outlet-a", payload);
  const replayBody = await replay.json();

  assert.equal(first.status, 201);
  assert.equal(replay.status, 200);
  assert.equal(replayBody.data.replayed, true);
  assert.equal(state.orders.length, 1);
});

test("same idempotency key with changed payload is rejected", async () => {
  const { app, accessToken, state } = createFixture();
  await postOrder(app, accessToken, "outlet-a", orderPayload());
  const changed = await postOrder(
    app,
    accessToken,
    "outlet-a",
    orderPayload({ paymentMethod: "QRIS" }),
  );
  const body = await changed.json();

  assert.equal(changed.status, 409);
  assert.equal(body.error.code, "IDEMPOTENCY_KEY_REUSED");
  assert.equal(state.orders.length, 1);
});

test("offline QRIS is pending reconciliation and stale offline prices are rejected", async () => {
  const pending = createFixture();
  const response = await postOrder(
    pending.app,
    pending.accessToken,
    "outlet-a",
    orderPayload({
      recordedOffline: true,
      paymentMethod: "QRIS",
      items: [
        {
          productVariantId: "variant-medium",
          quantity: 2,
          expectedVariantPrice: "12000.00",
          addOns: [
            {
              addOnId: "addon-1",
              quantity: 1,
              expectedUnitPrice: "3000.00",
            },
          ],
        },
      ],
    }),
  );
  const body = await response.json();
  assert.equal(response.status, 201);
  assert.equal(body.data.order.paymentStatus, "PENDING_RECONCILIATION");

  const conflict = createFixture();
  const stalePayload = orderPayload({
    recordedOffline: true,
    items: [
      {
        productVariantId: "variant-medium",
        quantity: 1,
        expectedVariantPrice: "1.00",
        addOns: [],
      },
    ],
  });
  const staleResponse = await postOrder(
    conflict.app,
    conflict.accessToken,
    "outlet-a",
    stalePayload,
  );
  const staleBody = await staleResponse.json();
  assert.equal(staleResponse.status, 409);
  assert.equal(staleBody.error.code, "PRICE_CHANGED");
  assert.equal(conflict.state.orders.length, 0);
});

test("concurrent retries with the same ID create one order", async () => {
  const { app, accessToken, state } = createFixture();
  const [first, second] = await Promise.all([
    postOrder(app, accessToken, "outlet-a", orderPayload()),
    postOrder(app, accessToken, "outlet-a", orderPayload()),
  ]);

  assert.deepEqual([first.status, second.status].sort(), [200, 201]);
  assert.equal(state.orders.length, 1);
});

test("order payload rejects client-supplied totals or role fields", async () => {
  const { app, accessToken } = createFixture();
  const response = await postOrder(
    app,
    accessToken,
    "outlet-a",
    orderPayload({ total: "1.00", role: "OWNER" }),
  );
  const body = await response.json();

  assert.equal(response.status, 400);
  assert.equal(body.error.code, "VALIDATION_ERROR");
});

test("cash order returns change when cashReceived exceeds total", async () => {
  const { app, accessToken } = createFixture();
  const response = await postOrder(app, accessToken, "outlet-a", {
    clientTransactionId: CLIENT_TRANSACTION_ID,
    recordedOffline: false,
    paymentMethod: "CASH",
    cashReceived: "50000.00",
    items: [
      {
        productVariantId: "variant-medium",
        quantity: 1,
        expectedVariantPrice: "12000.00",
        addOns: [],
      },
    ],
  });
  const body = await response.json();

  assert.equal(response.status, 201);
  assert.equal(body.data.order.total, "12000");
  assert.equal(body.data.change, "38000");
});

test("cashReceived below total is rejected without creating an order", async () => {
  const { app, accessToken, state } = createFixture();
  const response = await postOrder(app, accessToken, "outlet-a", {
    clientTransactionId: CLIENT_TRANSACTION_ID,
    recordedOffline: false,
    paymentMethod: "CASH",
    cashReceived: "1000.00",
    items: [
      {
        productVariantId: "variant-medium",
        quantity: 1,
        expectedVariantPrice: "12000.00",
        addOns: [],
      },
    ],
  });
  const body = await response.json();

  assert.equal(response.status, 400);
  assert.equal(body.error.code, "PAYMENT_AMOUNT_MISMATCH");
  assert.equal(state.orders.length, 0);
});

test("split payment: change dihitung dari alokasi tunai, bukan total order", async () => {
  const { app, accessToken } = createFixture();
  const response = await postOrder(app, accessToken, "outlet-a", orderPayload({
    paymentMethod: "SPLIT",
    payments: [
      { paymentMethod: "CASH", amount: "10000.00" },
      { paymentMethod: "QRIS", amount: "20000.00" },
    ],
    cashReceived: "10000.00",
  }));
  const body = await response.json();

  assert.equal(response.status, 201);
  assert.equal(body.data.order.total, "30000");
  assert.equal(body.data.change, "0");
});

test("split payment: cashReceived melebihi alokasi tunai menghasilkan kembalian tunai", async () => {
  const { app, accessToken } = createFixture();
  const response = await postOrder(app, accessToken, "outlet-a", orderPayload({
    paymentMethod: "SPLIT",
    payments: [
      { paymentMethod: "CASH", amount: "10000.00" },
      { paymentMethod: "QRIS", amount: "20000.00" },
    ],
    cashReceived: "30000.00",
  }));
  const body = await response.json();

  assert.equal(response.status, 201);
  assert.equal(body.data.change, "20000");
});

test("split payment: cashReceived jauh di atas alokasi tetap dihitung dari alokasi", async () => {
  const { app, accessToken } = createFixture();
  const response = await postOrder(app, accessToken, "outlet-a", orderPayload({
    paymentMethod: "SPLIT",
    payments: [
      { paymentMethod: "CASH", amount: "10000.00" },
      { paymentMethod: "QRIS", amount: "20000.00" },
    ],
    cashReceived: "50000.00",
  }));
  const body = await response.json();

  assert.equal(response.status, 201);
  assert.equal(body.data.change, "40000");
});

test("split payment: cashReceived di bawah alokasi tunai ditolak tanpa order", async () => {
  const { app, accessToken, state } = createFixture();
  const response = await postOrder(app, accessToken, "outlet-a", orderPayload({
    paymentMethod: "SPLIT",
    payments: [
      { paymentMethod: "CASH", amount: "10000.00" },
      { paymentMethod: "QRIS", amount: "20000.00" },
    ],
    cashReceived: "5000.00",
  }));
  const body = await response.json();

  assert.equal(response.status, 400);
  assert.equal(body.error.code, "PAYMENT_AMOUNT_MISMATCH");
  assert.equal(state.orders.length, 0);
});

test("order tanpa komponen tunai menolak cashReceived", async () => {
  const { app, accessToken, state } = createFixture();
  const response = await postOrder(app, accessToken, "outlet-a", orderPayload({
    paymentMethod: "QRIS",
    payments: [{ paymentMethod: "QRIS", amount: "30000.00" }],
    cashReceived: "30000.00",
  }));
  const body = await response.json();

  assert.equal(response.status, 400);
  assert.equal(body.error.code, "VALIDATION_ERROR");
  assert.equal(state.orders.length, 0);
});

test("order payment menyimpan referenceNumber pada DTO", async () => {
  const { app, accessToken } = createFixture();
  const created = await postOrder(app, accessToken, "outlet-a", orderPayload({
    paymentMethod: "QRIS",
    payments: [{ paymentMethod: "QRIS", amount: "30000.00" }],
  }));
  const createdBody = await created.json();
  const orderId = createdBody.data.order.id;

  const verified = await postAction(
    app,
    accessToken,
    `/api/v1/outlets/outlet-a/orders/${orderId}/verify-qris`,
    { referenceNumber: "123456789012" },
  );
  const verifiedBody = await verified.json();

  assert.equal(verified.status, 200);
  assert.equal(verifiedBody.data.order.payments[0].referenceNumber, "123456789012");
});

test("shopeeFood order accepts SHOPEEFOOD_IN_APP payment method", async () => {
  const { app, accessToken, state } = createFixture();
  const response = await postOrder(app, accessToken, "outlet-a", {
    platformOrderId: "LM777",
    recordedOffline: false,
    paymentMethod: "SHOPEEFOOD_IN_APP",
    items: [
      {
        productVariantId: "variant-medium",
        quantity: 1,
        expectedVariantPrice: "12000.00",
        addOns: [],
      },
    ],
  });
  const body = await response.json();

  assert.equal(response.status, 201);
  assert.equal(body.data.order.paymentMethod, "SHOPEEFOOD_IN_APP");
  assert.equal(state.shopeeFoodOrders[0].paymentMethod, "SHOPEEFOOD_IN_APP");
});

test("item cancellation reduces total only for unpaid QRIS orders", async () => {
  const { app, accessToken, state, memberships } = createFixture();
  const created = await postOrder(app, accessToken, "outlet-a", {
    clientTransactionId: CLIENT_TRANSACTION_ID,
    recordedOffline: false,
    paymentMethod: "QRIS",
    items: [
      {
        productVariantId: "variant-medium",
        quantity: 2,
        expectedVariantPrice: "12000.00",
        addOns: [],
      },
    ],
  });
  const createdBody = await created.json();
  assert.equal(createdBody.data.order.paymentStatus, "PENDING_RECONCILIATION");
  // Order dibuat sebagai Crew, pembatalan dilakukan sebagai Manager (P-01).
  memberships.set("outlet-a", "MANAGER");

  const orderId = createdBody.data.order.id;
  const itemId = createdBody.data.order.items[0].id;
  const response = await app.request(
    `/api/v1/outlets/outlet-a/orders/${orderId}/items/${itemId}/cancel`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ reason: "Pelanggan membatalkan item" }),
    },
  );

  assert.equal(response.status, 400);
  assert.equal((await response.json()).error.code, "FULL_CANCELLATION_REQUIRED");
  assert.equal(state.orders[0].status, "COMPLETED");
});

test("item cancellation is rejected for fully paid orders", async () => {
  const { app, accessToken, memberships } = createFixture();
  const created = await postOrder(app, accessToken, "outlet-a", orderPayload());
  const createdBody = await created.json();
  assert.equal(createdBody.data.order.paymentStatus, "LUNAS");
  memberships.set("outlet-a", "MANAGER");

  const orderId = createdBody.data.order.id;
  const itemId = createdBody.data.order.items[0].id;
  const response = await app.request(
    `/api/v1/outlets/outlet-a/orders/${orderId}/items/${itemId}/cancel`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ reason: "Salah input item" }),
    },
  );

  assert.equal(response.status, 409);
  assert.equal((await response.json()).error.code, "FULL_CANCELLATION_REQUIRED");
});

test("item cancellation on multi-item QRIS order recalculates total and payment", async () => {
  const { app, accessToken, state, memberships } = createFixture();
  const created = await postOrder(app, accessToken, "outlet-a", {
    clientTransactionId: CLIENT_TRANSACTION_ID,
    recordedOffline: false,
    paymentMethod: "QRIS",
    items: [
      {
        productVariantId: "variant-medium",
        quantity: 1,
        expectedVariantPrice: "12000.00",
        addOns: [],
      },
      {
        productVariantId: "variant-medium",
        quantity: 2,
        expectedVariantPrice: "12000.00",
        addOns: [],
      },
    ],
  });
  const createdBody = await created.json();
  assert.equal(createdBody.data.order.total, "36000");
  memberships.set("outlet-a", "MANAGER");

  const orderId = createdBody.data.order.id;
  const itemId = createdBody.data.order.items[1].id;
  const response = await app.request(
    `/api/v1/outlets/outlet-a/orders/${orderId}/items/${itemId}/cancel`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ reason: "Salah input jumlah" }),
    },
  );
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.data.itemCancellation.newTotal, "12000");
  assert.equal(body.data.order.total, "12000");
  assert.equal(state.orders[0].items[1].cancelledById, "user-1");
  assert.equal(state.orders[0].items[1].cancellationReason, "Salah input jumlah");

  const secondAttempt = await app.request(
    `/api/v1/outlets/outlet-a/orders/${orderId}/items/${itemId}/cancel`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ reason: "Salah input jumlah" }),
    },
  );
  assert.equal(secondAttempt.status, 409);
  assert.equal((await secondAttempt.json()).error.code, "ITEM_ALREADY_CANCELLED");
});

test("item cancellation requires a reason of at least 5 characters", async () => {
  const { app, accessToken, memberships } = createFixture();
  const created = await postOrder(app, accessToken, "outlet-a", {
    clientTransactionId: CLIENT_TRANSACTION_ID,
    recordedOffline: false,
    paymentMethod: "QRIS",
    items: [
      {
        productVariantId: "variant-medium",
        quantity: 1,
        expectedVariantPrice: "12000.00",
        addOns: [],
      },
      {
        productVariantId: "variant-medium",
        quantity: 1,
        expectedVariantPrice: "12000.00",
        addOns: [],
      },
    ],
  });
  const createdBody = await created.json();
  memberships.set("outlet-a", "MANAGER");
  const response = await app.request(
    `/api/v1/outlets/outlet-a/orders/${createdBody.data.order.id}/items/${createdBody.data.order.items[0].id}/cancel`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ reason: "hm" }),
    },
  );

  assert.equal(response.status, 400);
  assert.equal((await response.json()).error.code, "VALIDATION_ERROR");
});

test("shopeeFood order creates a regular POS order plus source marker row", async () => {
  const { app, accessToken, state } = createFixture();
  const response = await postOrder(app, accessToken, "outlet-a", {
    platformOrderId: "LM00012345",
    recordedOffline: false,
    paymentMethod: "CASH",
    items: [
      {
        productVariantId: "variant-medium",
        quantity: 1,
        expectedVariantPrice: "12000.00",
        addOns: [],
      },
    ],
  });
  const body = await response.json();

  assert.equal(response.status, 201);
  assert.equal(body.data.order.status, "COMPLETED");
  assert.equal(body.data.order.total, "12000");

  assert.equal(state.shopeeFoodOrders.length, 1);
  const marker = state.shopeeFoodOrders[0];
  assert.equal(marker.platformOrderId, "LM00012345");
  assert.equal(marker.orderId, body.data.order.id);
  assert.equal(marker.totalAmount.toString(), "12000");
  assert.equal(marker.paymentMethod, "CASH");
  assert.ok(marker.items.includes("Minuman Uji"));
});

// Keputusan platformOrderId: globally unique pada ShopeeFoodOrder. Duplikasi
// apa pun sumbernya (crew sama, crew lain di outlet sama, atau lintas outlet)
// menghasilkan 409 PLATFORM_ORDER_ALREADY_RECORDED dengan pesan generik.
const SHOPEE_PAYLOAD = {
  platformOrderId: "LM00012345",
  recordedOffline: false,
  paymentMethod: "CASH",
  items: [
    {
      productVariantId: "variant-medium",
      quantity: 1,
      expectedVariantPrice: "12000.00",
      addOns: [],
    },
  ],
};

function createUserToken(userId, sessionId) {
  return createAccessToken({ userId, sessionId, secret: ACCESS_TOKEN_SECRET, now: NOW });
}

test("P-PLAT2: concurrent duplicate platformOrderId is rejected via the P2002 race path", async () => {
  const { app, state } = createFixture();
  const crewToken = createUserToken("user-1", "session-1");
  const otherCrewToken = createUserToken("user-2", "session-2");

  // Dua request konkuren: pre-check keduanya kosong; P2002 pada unique
  // platformOrderId ditangkap di catch dan dipetakan ke 409.
  const [first, second] = await Promise.all([
    postOrder(app, crewToken, "outlet-a", { ...SHOPEE_PAYLOAD }),
    postOrder(app, otherCrewToken, "outlet-a", { ...SHOPEE_PAYLOAD }),
  ]);

  assert.deepEqual([first.status, second.status].sort(), [201, 409]);
  const loser = first.status === 409 ? first : second;
  const body = await loser.json();
  assert.equal(body.error.code, "PLATFORM_ORDER_ALREADY_RECORDED");
  assert.equal(
    body.error.message,
    "Platform order ini sudah pernah dicatat dan tidak dapat didaftarkan kembali.",
  );
  // Transaksi yang kalah rollback penuh: tidak ada order maupun marker parsial.
  assert.equal(state.orders.length, 1);
  assert.equal(state.shopeeFoodOrders.length, 1);
});

test("P-PLAT4: outlet authorization still applies before platformOrderId checks", async () => {
  const { app, accessToken, state } = createFixture();
  const created = await postOrder(app, accessToken, "outlet-a", { ...SHOPEE_PAYLOAD });
  assert.equal(created.status, 201);

  // user-1 tidak punya membership di outlet-b: 403 FORBIDDEN, bukan 409 platform.
  const foreign = await postOrder(app, accessToken, "outlet-b", { ...SHOPEE_PAYLOAD });
  const body = await foreign.json();

  assert.equal(foreign.status, 403);
  assert.equal(body.error.code, "FORBIDDEN");
  assert.equal(state.orders.length, 1);
  assert.equal(state.shopeeFoodOrders.length, 1);
});

test("P-PLAT5: P2002 without a ShopeeFoodOrder target is not mapped to PLATFORM_ORDER_ALREADY_RECORDED", async () => {
  const { app, accessToken, state } = createFixture();
  // Dua payload berbeda dengan clientTransactionId sama: P2002 dari unique
  // Order (tanpa meta.target ShopeeFoodOrder) tetap 409 IDEMPOTENCY_KEY_REUSED.
  const [first, second] = await Promise.all([
    postOrder(app, accessToken, "outlet-a", orderPayload()),
    postOrder(app, accessToken, "outlet-a", orderPayload({ paymentMethod: "QRIS" })),
  ]);

  assert.deepEqual([first.status, second.status].sort(), [201, 409]);
  const loser = first.status === 409 ? first : second;
  const body = await loser.json();
  assert.equal(body.error.code, "IDEMPOTENCY_KEY_REUSED");
  assert.equal(state.orders.length, 1);
});

test("shopeeFood order with unknown variant is rejected like a normal order", async () => {
  const { app, accessToken, state } = createFixture();
  const response = await postOrder(app, accessToken, "outlet-a", {
    platformOrderId: "LM999",
    recordedOffline: false,
    paymentMethod: "CASH",
    items: [
      {
        productVariantId: "variant-halus",
        quantity: 1,
        expectedVariantPrice: "12000.00",
        addOns: [],
      },
    ],
  });
  const body = await response.json();

  assert.equal(response.status, 409);
  assert.equal(body.error.code, "CATALOG_ITEM_UNAVAILABLE");
  assert.equal(state.shopeeFoodOrders.length, 0);
});

// P-01: pembatalan adalah tindakan Manager. CREW ditolak di backend, bukan hanya di UI.
test("P-01: Crew cannot cancel an order directly", async () => {
  const { app, accessToken, state } = createFixture();
  const created = await postOrder(app, accessToken, "outlet-a", orderPayload());
  const orderId = (await created.json()).data.order.id;
  const auditsBefore = state.audits.length;

  const response = await postAction(
    app,
    accessToken,
    `/api/v1/outlets/outlet-a/orders/${orderId}/cancel`,
    { reason: "Pelanggan membatalkan pesanan" },
  );
  const body = await response.json();

  assert.equal(response.status, 403);
  assert.equal(body.error.code, "FORBIDDEN");
  assert.equal(state.orders[0].status, "COMPLETED");
  assert.equal(state.orders[0].paymentStatus, "LUNAS");
  assert.equal(state.orders[0].cancelledAt, undefined);
  // Pembuatan order menulis riwayat COMPLETED; yang dilarang adalah riwayat CANCELLED.
  assert.equal(
    state.statusHistory.filter((entry) => entry.toStatus === "CANCELLED").length,
    0,
  );
  assert.equal(state.wasteRecords.length, 0);
  assert.equal(state.audits.length, auditsBefore);
});

test("P-01: Crew cannot cancel an order item directly", async () => {
  const { app, accessToken, state } = createFixture();
  const created = await postOrder(app, accessToken, "outlet-a", {
    clientTransactionId: CLIENT_TRANSACTION_ID,
    recordedOffline: false,
    paymentMethod: "QRIS",
    items: [
      { productVariantId: "variant-medium", quantity: 1, expectedVariantPrice: "12000.00", addOns: [] },
      { productVariantId: "variant-medium", quantity: 1, expectedVariantPrice: "12000.00", addOns: [] },
    ],
  });
  const createdOrder = (await created.json()).data.order;
  const auditsBefore = state.audits.length;

  const response = await postAction(
    app,
    accessToken,
    `/api/v1/outlets/outlet-a/orders/${createdOrder.id}/items/${createdOrder.items[1].id}/cancel`,
    { reason: "Salah input jumlah" },
  );
  const body = await response.json();

  assert.equal(response.status, 403);
  assert.equal(body.error.code, "FORBIDDEN");
  assert.equal(state.orders[0].items[1].cancelledAt, undefined);
  assert.equal(state.orders[0].total.toString(), "24000");
  assert.equal(state.orders[0].payments[0].amount.toString(), "24000");
  assert.equal(state.audits.length, auditsBefore);
});


test("P-01: Manager can cancel an order and the cancellation is audited", async () => {
  const { app, accessToken, state } = createFixture("MANAGER");
  const order = seedQrisOrder(state);

  const response = await postAction(
    app,
    accessToken,
    `/api/v1/outlets/outlet-a/orders/${order.id}/cancel`,
    { reason: "Pelanggan membatalkan pesanan" },
  );
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.data.order.status, "CANCELLED");
  assert.equal(body.data.order.paymentStatus, "REFUNDED");
  assert.equal(state.orders[0].payments[0].paymentStatus, "REFUNDED");
  assert.equal(state.statusHistory.length, 1);
  assert.equal(state.statusHistory[0].toStatus, "CANCELLED");
  assert.equal(state.statusHistory[0].actorId, "user-1");
  assert.equal(state.wasteRecords.length, 2);
  assert.equal(state.audits.length, 1);
  assert.equal(state.audits[0].action, "ORDER_CANCELLED");
  assert.equal(state.audits[0].actorUserId, "user-1");
  assert.ok(state.financialLockCalls >= 1, "financial lock harus dipanggil");

  const secondAttempt = await postAction(
    app,
    accessToken,
    `/api/v1/outlets/outlet-a/orders/${order.id}/cancel`,
    { reason: "Pelanggan membatalkan pesanan" },
  );
  assert.equal(secondAttempt.status, 400);
  assert.equal((await secondAttempt.json()).error.code, "ORDER_ALREADY_CANCELLED");
  assert.equal(state.audits.length, 1);
  assert.equal(state.statusHistory.length, 1);
});

test("P-01: Manager can cancel an item and totals are recalculated", async () => {
  const { app, accessToken, state } = createFixture("MANAGER");
  const order = seedQrisOrder(state);

  const response = await postAction(
    app,
    accessToken,
    `/api/v1/outlets/outlet-a/orders/${order.id}/items/${order.items[1].id}/cancel`,
    { reason: "Salah input jumlah" },
  );
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.data.itemCancellation.newTotal, "12000");
  assert.equal(state.orders[0].items[1].cancelledById, "user-1");
  assert.equal(state.orders[0].total.toString(), "12000");
  assert.equal(state.orders[0].payments[0].amount.toString(), "12000");
  assert.equal(state.audits.length, 1);
  assert.equal(state.audits[0].action, "ORDER_ITEM_CANCELLED");
  assert.equal(state.audits[0].metadata.orderId, order.id);
  assert.ok(state.financialLockCalls >= 1, "financial lock harus dipanggil");
});


// P-02: Order.status adalah otoritas. Fixture sengaja memakai paymentStatus
// PENDING_RECONCILIATION agar jalur verifikasi lama akan menulis bila guard status tidak ada.
test("P-02: verify-qris rejects a CANCELLED order even with a pending QRIS payment", async () => {
  const { app, accessToken, state } = createFixture("MANAGER");
  const order = seedQrisOrder(state, {
    status: "CANCELLED",
    cancelledAt: new Date(NOW),
    cancelledById: "user-1",
    cancellationReason: "Pelanggan membatalkan pesanan",
  });

  const response = await postAction(
    app,
    accessToken,
    `/api/v1/outlets/outlet-a/orders/${order.id}/verify-qris`,
    { referenceNumber: "123456789012" },
  );
  const body = await response.json();

  assert.equal(response.status, 409);
  assert.equal(body.error.code, "ORDER_CANCELLED");
  assert.equal(state.orders[0].status, "CANCELLED");
  assert.equal(state.orders[0].paymentStatus, "PENDING_RECONCILIATION");
  assert.equal(state.orders[0].payments[0].paymentStatus, "PENDING_RECONCILIATION");
  assert.equal(state.orders[0].payments[0].verifiedAt, null);
  assert.equal(state.orders[0].verifiedById, null);
  assert.equal(state.audits.length, 0);
  assert.ok(state.financialLockCalls >= 1, "guard berjalan di dalam lock");
});

test("P-02: verify-qris still succeeds for a non-cancelled QRIS order", async () => {
  const { app, accessToken, state } = createFixture("MANAGER");
  const order = seedQrisOrder(state);

  const response = await postAction(
    app,
    accessToken,
    `/api/v1/outlets/outlet-a/orders/${order.id}/verify-qris`,
    { referenceNumber: "123456789012" },
  );
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.data.order.paymentStatus, "LUNAS");
  assert.equal(state.orders[0].paymentStatus, "LUNAS");
  assert.equal(state.orders[0].verifiedById, "user-1");
  assert.equal(state.orders[0].payments[0].paymentStatus, "LUNAS");
  assert.equal(state.audits.length, 1);
  assert.equal(state.audits[0].action, "QRIS_VERIFIED");
  assert.equal(state.audits[0].actorUserId, "user-1");
});

test("regression: cross-outlet access is rejected on cancel and verify-qris", async () => {
  const { app, accessToken, state } = createFixture("MANAGER");
  const foreign = seedQrisOrder(state, { outletId: "outlet-b" });

  const noMembership = await postAction(
    app,
    accessToken,
    `/api/v1/outlets/outlet-b/orders/${foreign.id}/cancel`,
    { reason: "Percobaan lintas outlet" },
  );
  assert.equal(noMembership.status, 403);

  const outletMismatch = await postAction(
    app,
    accessToken,
    `/api/v1/outlets/outlet-a/orders/${foreign.id}/verify-qris`,
    { referenceNumber: "123456789012" },
  );
  assert.equal(outletMismatch.status, 404);
  assert.equal((await outletMismatch.json()).error.code, "ORDER_NOT_FOUND");
  assert.equal(state.orders[0].status, "COMPLETED");
  assert.equal(state.orders[0].paymentStatus, "PENDING_RECONCILIATION");
  assert.equal(state.audits.length, 0);
});


// F-06 P-W1/P-W2: waste otomatis saat pembatalan order hanya untuk item yang masih aktif.
const CANCEL_REASON = "Pelanggan membatalkan pesanan";

function cancelOrderRequest(app, accessToken, orderId, body = {}) {
  return postAction(
    app,
    accessToken,
    `/api/v1/outlets/outlet-a/orders/${orderId}/cancel`,
    { reason: CANCEL_REASON, ...body },
  );
}

test("F-06 A: order dengan tiga item aktif menghasilkan tiga WasteRecord", async () => {
  const { app, accessToken, state } = createFixture("MANAGER");
  const order = seedQrisOrder(state, {}, 3);

  const response = await cancelOrderRequest(app, accessToken, order.id);
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(state.wasteRecords.length, 3);
  assert.equal(body.data.order.isWasteRecorded, true);
  assert.equal(state.orders[0].isWasteRecorded, true);
  for (const record of state.wasteRecords) {
    assert.equal(record.category, "PRODUK_BATAL");
    assert.equal(record.quantity.toString(), "1");
    assert.equal(record.unit, "cup");
  }
  assert.deepEqual(
    state.wasteRecords.map((record) => record.clientTransactionId).sort(),
    order.items
      .map((item) => `waste:cancel:${order.id}:${item.id}`)
      .sort(),
  );
});

test("F-06 B: item yang sudah dibatalkan tidak menghasilkan WasteRecord kedua kali", async () => {
  const { app, accessToken, state } = createFixture("MANAGER");
  const order = seedQrisOrder(state, {}, 3);
  const cancelledItem = order.items[0];
  cancelledItem.cancelledAt = new Date(NOW);
  cancelledItem.cancelledById = "user-1";
  cancelledItem.cancellationReason = "Salah input jumlah";

  const response = await cancelOrderRequest(app, accessToken, order.id);
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(state.wasteRecords.length, 2);
  assert.equal(body.data.order.isWasteRecorded, true);
  assert.equal(
    state.wasteRecords.some((record) =>
      record.clientTransactionId.endsWith(cancelledItem.id),
    ),
    false,
  );
  assert.deepEqual(
    state.wasteRecords.map((record) => record.clientTransactionId).sort(),
    order.items
      .filter((item) => !item.cancelledAt)
      .map((item) => `waste:cancel:${order.id}:${item.id}`)
      .sort(),
  );
});

test("F-06 C: order yang seluruh itemnya sudah dibatalkan tidak menulis waste", async () => {
  const { app, accessToken, state } = createFixture("MANAGER");
  const order = seedQrisOrder(state, {}, 3);
  for (const item of order.items) {
    item.cancelledAt = new Date(NOW);
    item.cancelledById = "user-1";
    item.cancellationReason = "Salah input jumlah";
  }

  const response = await cancelOrderRequest(app, accessToken, order.id);
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.data.order.status, "CANCELLED");
  assert.equal(state.wasteRecords.length, 0);
  assert.equal(body.data.order.isWasteRecorded, false);
  assert.equal(state.orders[0].isWasteRecorded, false);
});

test("F-06 D: recordWaste false tidak menulis waste dan tidak menandai isWasteRecorded", async () => {
  const { app, accessToken, state } = createFixture("MANAGER");
  const order = seedQrisOrder(state, {}, 3);

  const response = await cancelOrderRequest(app, accessToken, order.id, {
    recordWaste: false,
  });
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(state.wasteRecords.length, 0);
  assert.equal(body.data.order.isWasteRecorded, false);
  assert.equal(state.orders[0].isWasteRecorded, false);
});

test("F-06 E: retry pembatalan tidak menambah WasteRecord", async () => {
  const { app, accessToken, state } = createFixture("MANAGER");
  const order = seedQrisOrder(state, {}, 3);

  const first = await cancelOrderRequest(app, accessToken, order.id);
  assert.equal(first.status, 200);
  assert.equal(state.wasteRecords.length, 3);

  const second = await cancelOrderRequest(app, accessToken, order.id);
  assert.equal(second.status, 400);
  assert.equal((await second.json()).error.code, "ORDER_ALREADY_CANCELLED");
  assert.equal(state.wasteRecords.length, 3);
});


// P-SF01: konflik unique platformOrderId harus menjadi 409 generik, bukan 500.
// Fixture ini memakai dua session (user-1/session-1 dan user-2/session-2) di atas
// satu state database untuk merepresentasikan Crew berbeda. Test in-memory tidak
// membuktikan concurrency PostgreSQL; lihat laporan.
function createCrewApp(database, userId, sessionId) {
  const app = createApp({
    prisma: database.prisma,
    authConfig: { accessTokenSecret: ACCESS_TOKEN_SECRET },
    posOptions: { now: () => new Date(NOW) },
  });
  const accessToken = createAccessToken({
    userId,
    sessionId,
    secret: ACCESS_TOKEN_SECRET,
    now: NOW,
  });
  return { app, accessToken };
}

function shopeePayload(overrides = {}) {
  return orderPayload({
    platformOrderId: "SHOPEE-P2002-TEST",
    paymentMethod: "SHOPEEFOOD_IN_APP",
    ...overrides,
  });
}

test("P-SF01 A: duplicate platformOrderId by the same crew is rejected with 409", async () => {
  const { app, accessToken, state } = createFixture();
  const payload = shopeePayload();

  const first = await postOrder(app, accessToken, "outlet-a", payload);
  const firstBody = await first.json();
  assert.equal(first.status, 201);

  // Keputusan: platformOrderId globally unique. Retry oleh crew yang sama
  // tetap 409 konflik platform, bukan replay idempoten.
  const duplicate = await postOrder(app, accessToken, "outlet-a", payload);
  const body = await duplicate.json();

  assert.equal(duplicate.status, 409);
  assert.equal(body.error.code, "PLATFORM_ORDER_ALREADY_RECORDED");
  const serialized = JSON.stringify(body);
  assert.equal(serialized.includes(firstBody.data.order.id), false);
  assert.equal(serialized.includes(firstBody.data.order.orderNumber), false);
  assert.equal(serialized.includes("outlet-a"), false);
  assert.equal(state.orders.length, 1);
  assert.equal(state.shopeeFoodOrders.length, 1);
});

test("P-SF01 B: reused platformOrderId with a different payload keeps the platform conflict code", async () => {
  const { app, accessToken, state } = createFixture();
  await postOrder(app, accessToken, "outlet-a", shopeePayload());
  const changed = await postOrder(
    app,
    accessToken,
    "outlet-a",
    shopeePayload({ paymentMethod: "SHOPEEFOOD_COD" }),
  );
  const body = await changed.json();

  // Cek platformOrderId berjalan sebelum idempotensi order, sehingga konflik
  // platform menang atas IDEMPOTENCY_KEY_REUSED.
  assert.equal(changed.status, 409);
  assert.equal(body.error.code, "PLATFORM_ORDER_ALREADY_RECORDED");
  assert.equal(state.orders.length, 1);
  assert.equal(state.shopeeFoodOrders.length, 1);
});

test("P-SF01 C: another Crew reusing platformOrderId gets a generic 409 conflict", async () => {
  const database = createFixture();
  const crewB = createCrewApp(database, "user-2", "session-2");
  const payload = shopeePayload();

  const first = await postOrder(database.app, database.accessToken, "outlet-a", payload);
  const firstBody = await first.json();
  const conflict = await postOrder(crewB.app, crewB.accessToken, "outlet-a", payload);
  const body = await conflict.json();

  assert.equal(first.status, 201);
  assert.equal(conflict.status, 409);
  assert.equal(body.error.code, "PLATFORM_ORDER_ALREADY_RECORDED");
  assert.equal(
    body.error.message,
    "Platform order ini sudah pernah dicatat dan tidak dapat didaftarkan kembali.",
  );
  const serialized = JSON.stringify(body);
  assert.equal(serialized.includes(firstBody.data.order.id), false);
  assert.equal(serialized.includes(firstBody.data.order.orderNumber), false);
  assert.equal(serialized.includes("Crew Uji"), false);
  assert.equal(serialized.includes("outlet-a"), false);
  assert.equal(database.state.orders.length, 1);
  assert.equal(database.state.shopeeFoodOrders.length, 1);
});

test("P-SF01 C2: duplicate is caught by the platformOrderId existence check even when Prisma omits meta.target", async () => {
  const database = createFixture();
  await postOrder(database.app, database.accessToken, "outlet-a", shopeePayload());

  const crewB = createCrewApp(database, "user-2", "session-2");
  const originalCreate = database.prisma.shopeeFoodOrder.create;
  database.prisma.shopeeFoodOrder.create = async () => {
    const error = new Error("unique conflict");
    error.code = "P2002";
    throw error; // tanpa meta.target, seperti driver/mock yang tidak mengisinya
  };
  try {
    // Pre-check keberadaan platformOrderId menangkap duplikasi sebelum insert,
    // sehingga 409 tidak bergantung pada meta.target P2002.
    const conflict = await postOrder(
      crewB.app,
      crewB.accessToken,
      "outlet-a",
      shopeePayload(),
    );
    const body = await conflict.json();
    assert.equal(conflict.status, 409);
    assert.equal(body.error.code, "PLATFORM_ORDER_ALREADY_RECORDED");
  } finally {
    database.prisma.shopeeFoodOrder.create = originalCreate;
  }
  assert.equal(database.state.orders.length, 1);
  assert.equal(database.state.shopeeFoodOrders.length, 1);
});

test("P-SF01 D: another outlet reusing platformOrderId gets the same generic 409", async () => {
  const database = createFixture();
  const crewB = createCrewApp(database, "user-2", "session-2");
  const payload = shopeePayload();

  const first = await postOrder(database.app, database.accessToken, "outlet-a", payload);
  const firstBody = await first.json();
  const conflict = await postOrder(
    crewB.app,
    crewB.accessToken,
    "outlet-b",
    payload,
  );
  const body = await conflict.json();

  assert.equal(first.status, 201);
  assert.equal(conflict.status, 409);
  assert.equal(body.error.code, "PLATFORM_ORDER_ALREADY_RECORDED");
  const serialized = JSON.stringify(body);
  assert.equal(serialized.includes(firstBody.data.order.id), false);
  assert.equal(serialized.includes(firstBody.data.order.orderNumber), false);
  assert.equal(serialized.includes("outlet-a"), false);
  assert.equal(database.state.orders.length, 1);
  assert.equal(database.state.shopeeFoodOrders.length, 1);
});

test("P-SF01 D2: conflicting request leaves no partial order, payment, audit, or ShopeeFood row", async () => {
  const database = createFixture();
  const crewB = createCrewApp(database, "user-2", "session-2");

  await postOrder(database.app, database.accessToken, "outlet-a", shopeePayload());
  const before = {
    orders: database.state.orders.length,
    payments: database.state.orders.reduce(
      (sum, order) => sum + order.payments.length,
      0,
    ),
    shopee: database.state.shopeeFoodOrders.length,
    audits: database.state.audits.length,
  };

  const conflict = await postOrder(
    crewB.app,
    crewB.accessToken,
    "outlet-a",
    shopeePayload(),
  );
  assert.equal(conflict.status, 409);

  assert.equal(database.state.orders.length, before.orders);
  assert.equal(
    database.state.orders.reduce((sum, order) => sum + order.payments.length, 0),
    before.payments,
  );
  assert.equal(database.state.shopeeFoodOrders.length, before.shopee);
  assert.equal(database.state.audits.length, before.audits);
});

test("P-SF01 E: P2002 from another operation with meta.target is not misclassified", async () => {
  const database = createFixture();
  const originalCreate = database.prisma.orderStatusHistory.create;
  database.prisma.orderStatusHistory.create = async () => {
    const error = new Error("unique conflict");
    error.code = "P2002";
    error.meta = { target: "OrderStatusHistory_pkey" };
    throw error;
  };

  let response;
  try {
    response = await postOrder(
      database.app,
      database.accessToken,
      "outlet-a",
      shopeePayload(),
    );
  } finally {
    database.prisma.orderStatusHistory.create = originalCreate;
  }

  const body = await response.json();
  assert.equal(response.status, 500);
  assert.notEqual(body.error.code, "PLATFORM_ORDER_ALREADY_RECORDED");
  assert.equal(database.state.orders.length, 0);
  assert.equal(database.state.shopeeFoodOrders.length, 0);
});

test("P-SF01 E2: P2002 without meta.target from another operation stays generic (500)", async () => {
  const database = createFixture();
  // platformOrderId BARU (bukan duplikat): P2002 tanpa meta.target dari
  // operasi lain tidak boleh dipetakan menjadi konflik platform.
  const originalCreate = database.prisma.orderStatusHistory.create;
  database.prisma.orderStatusHistory.create = async () => {
    const error = new Error("unique conflict");
    error.code = "P2002"; // tanpa meta.target
    throw error;
  };

  let response;
  try {
    response = await postOrder(
      database.app,
      database.accessToken,
      "outlet-a",
      shopeePayload({ platformOrderId: "SHOPEE-P2002-UNIQUE" }),
    );
  } finally {
    database.prisma.orderStatusHistory.create = originalCreate;
  }

  const body = await response.json();
  assert.equal(response.status, 500);
  assert.notEqual(body.error.code, "PLATFORM_ORDER_ALREADY_RECORDED");
  assert.equal(database.state.orders.length, 0);
  assert.equal(database.state.shopeeFoodOrders.length, 0);
});

test("split payment requires at least two distinct payment methods", async () => {
  const { app, accessToken, state } = createFixture();

  const response = await postOrder(
    app,
    accessToken,
    "outlet-a",
    orderPayload({
      paymentMethod: "SPLIT",
    }),
  );

  const body = await response.json();

  assert.equal(response.status, 400);
  assert.equal(body.error.code, "VALIDATION_ERROR");
  assert.equal(state.orders.length, 0);
});