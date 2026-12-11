// scripts/smoke-endpoints.mjs
// Smoke semua endpoint terhadap PostgreSQL NYATA (bukan mock) pada DB uji lokal.
// Jalankan: node scripts/smoke-endpoints.mjs   (wajib TEST_DATABASE_URL=sero_staging_fresh_verify@127.0.0.1:5433)
// Data fixture memakai prefix unik dan dibersihkan di akhir.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { PrismaClient } from "@prisma/client";

import { createApp } from "../src/app.js";
import { createAccessToken } from "../src/auth/tokens.js";
import { hashPassword } from "../src/auth/password.js";
import { resolveTestDatabase } from "../tests/helpers/pg-test-guard.js";

resolveTestDatabase(process.env);
const SECRET = "test-access-secret-at-least-32-characters";
const now = new Date();
const s = randomUUID().replaceAll("-", "").slice(0, 8);

const results = [];
// Mendukung dua bentuk: record("GET", "/path", status, expect) dan
// record("GET /path", status, expect[, note]).
function record(methodOrLabel, path, status, expect, note = "") {
  let method;
  let url;
  let actual;
  let expected;
  let noteText;
  if (typeof path === "number") {
    const label = String(methodOrLabel);
    const idx = label.indexOf(" ");
    method = idx === -1 ? "CALL" : label.slice(0, idx);
    url = idx === -1 ? label : label.slice(idx + 1);
    actual = path;
    expected = status;
    noteText = typeof expect === "string" ? expect : "";
  } else {
    method = methodOrLabel;
    url = path;
    actual = status;
    expected = expect;
    noteText = note ?? "";
  }
  const ok = Array.isArray(expected) ? expected.includes(actual) : actual === expected;
  results.push({ method, path: url, status: actual, expect: expected, ok, note: noteText });
  const flag = ok ? "PASS" : "FAIL";
  console.log(`${flag} ${method.padEnd(6)} ${url.padEnd(60)} ${actual} (expect ${expected}) ${noteText}`);
  return ok;
}

const ids = {
  admin: `sm-admin-${s}`,
  manager: `sm-mgr-${s}`,
  crew: `sm-crew-${s}`,
  owner: `sm-own-${s}`,
  outletA: `sm-out-a-${s}`,
  outletB: `sm-out-b-${s}`,
  sessAdmin: `sm-sa-${s}`,
  sessManager: `sm-sm-${s}`,
  sessCrew: `sm-sc-${s}`,
  sessOwner: `sm-so-${s}`,
  sessTemp: `sm-st-${s}`,
  temp: `sm-temp-${s}`,
  category: `sm-cat-${s}`,
};

const prisma = new PrismaClient({
  datasources: { db: { url: process.env.TEST_DATABASE_URL } },
});

const token = (userId, sessionId) =>
  createAccessToken({ userId, sessionId, secret: SECRET, now });

const app = createApp({ prisma, authConfig: { accessTokenSecret: SECRET }, logger: { info() {}, error() {} } });

async function call(method, path, { token: t, body } = {}) {
  const res = await app.request(path, {
    method,
    headers: {
      ...(t ? { authorization: `Bearer ${t}` } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  let json = null;
  try { json = await res.json(); } catch { json = null; }
  return { status: res.status, json };
}

async function seed() {
  const sharedHash = await hashPassword("password-awal-123");
  const users = [
    { id: ids.admin, name: "SM Admin", role: null },
    { id: ids.manager, name: "SM Manager", role: "MANAGER" },
    { id: ids.crew, name: "SM Crew", role: "CREW" },
    { id: ids.owner, name: "SM Owner", role: "OWNER_MITRA" },
    { id: ids.temp, name: "SM Temp", role: null },
  ];
  for (const u of users) {
    await prisma.user.create({
      data: { id: u.id, name: u.name, email: `${u.id}@seroo.test`, passwordHash: sharedHash },
    });
  }
  await prisma.outlet.create({ data: { id: ids.outletA, code: `SMA${s}`, name: "SM Outlet A" } });
  await prisma.outlet.create({ data: { id: ids.outletB, code: `SMB${s}`, name: "SM Outlet B" } });

  await prisma.outletMembership.create({ data: { userId: ids.admin, outletId: ids.outletA, role: "ADMIN_PUSAT" } });
  await prisma.outletMembership.create({ data: { userId: ids.manager, outletId: ids.outletA, role: "MANAGER" } });
  await prisma.outletMembership.create({ data: { userId: ids.crew, outletId: ids.outletA, role: "CREW" } });
  await prisma.outletMembership.create({ data: { userId: ids.owner, outletId: ids.outletA, role: "OWNER_MITRA" } });

  for (const [userId, sessionId] of [
    [ids.admin, ids.sessAdmin], [ids.manager, ids.sessManager],
    [ids.crew, ids.sessCrew], [ids.owner, ids.sessOwner],
    [ids.temp, ids.sessTemp],
  ]) {
    await prisma.authSession.create({
      data: { id: sessionId, userId, expiresAt: new Date(now.getTime() + 3600000), lastSeenAt: now },
    });
  }
  await prisma.expenseCategory.create({ data: { id: ids.category, name: `SM Cat ${s}` } });
  await prisma.outletMembership.create({ data: { userId: ids.crew, outletId: ids.outletB, role: "CREW" } });
}
async function phaseAuthAndOutlets() {
  const tAdmin = token(ids.admin, ids.sessAdmin);
  const tManager = token(ids.manager, ids.sessManager);
  const tCrew = token(ids.crew, ids.sessCrew);
  const tOwner = token(ids.owner, ids.sessOwner);

  for (const p of ["/health", "/healthz", "/health/ready", "/readyz"]) {
    const r = await call("GET", p);
    record("GET", p, r.status, 200);
  }

  let r = await call("GET", "/api/v1/auth/me", { token: tCrew });
  record("GET", "/api/v1/auth/me", r.status, 200);
  r = await call("GET", "/api/v1/auth/me");
  record("GET", "/api/v1/auth/me (tanpa token)", r.status, 401);
  r = await call("POST", "/api/v1/auth/session-status", { token: tManager, body: { state: "BACKGROUND" } });
  record("POST", "/api/v1/auth/session-status BACKGROUND", r.status, 200);
  r = await call("POST", "/api/v1/auth/session-status", { token: tManager, body: { state: "FOREGROUND" } });
  record("POST", "/api/v1/auth/session-status FOREGROUND", r.status, 200);
  r = await call("POST", "/api/v1/auth/session-status", { token: tManager, body: { state: "X" } });
  record("POST", "/api/v1/auth/session-status invalid", r.status, 400);
  r = await call("POST", "/api/v1/auth/login", { body: { email: `${ids.temp}@seroo.test`, password: "password-awal-123" } });
  record("POST /api/v1/auth/login (benar)", r.status, 200);
  r = await call("POST", "/api/v1/auth/login", { body: { email: `${ids.temp}@seroo.test`, password: "wrong-password" } });
  record("POST /api/v1/auth/login (salah)", r.status, 401);

  r = await call("POST", "/api/v1/auth/login", { body: { email: `${ids.temp}@seroo.test`, password: "password-awal-123" } });
  record("POST /auth/login (temp)", r.status, 200);
  const refreshA = r.json?.data?.refreshToken;
  r = await call("POST", "/api/v1/auth/refresh", { body: { refreshToken: refreshA } });
  record("POST /api/v1/auth/refresh (rotasi)", r.status, 200);
  const refreshB = r.json?.data?.refreshToken;
  r = await call("POST", "/api/v1/auth/refresh", { body: { refreshToken: refreshA } });
  record("POST /api/v1/auth/refresh (token lama ditolak)", r.status, [400, 401]);
  r = await call("POST", "/api/v1/auth/logout", { body: { refreshToken: refreshB } });
  record("POST /api/v1/auth/logout", r.status, 200);
  r = await call("POST", "/api/v1/auth/login", { body: { email: `${ids.temp}@seroo.test`, password: "password-awal-123" } });
  record("POST /auth/login (temp, sesi baru)", r.status, 200);
  const tempAccess = r.json?.data?.accessToken;
  r = await call("POST", "/api/v1/auth/logout-all", { token: tempAccess });
  record("POST /api/v1/auth/logout-all", r.status, 200);

  r = await call("POST", "/api/v1/auth/change-password", { token: tOwner, body: { currentPassword: "password-awal-123", newPassword: "password-baru-456" } });
  record("POST /api/v1/auth/change-password", r.status, 200);
  r = await call("POST", "/api/v1/auth/login", { body: { email: `${ids.owner}@seroo.test`, password: "password-baru-456" } });
  record("POST /api/v1/auth/login (password baru)", r.status, 200);

  r = await call("GET", "/api/v1/outlets", { token: tCrew });
  record("GET", "/api/v1/outlets", r.status, 200);
  r = await call("GET", `/api/v1/outlets/${ids.outletB}`, { token: tCrew });
  record("GET", "/api/v1/outlets/:id (member)", r.status, 200);
  r = await call("GET", `/api/v1/outlets/${ids.outletB}`, { token: tManager });
  record("GET /api/v1/outlets/:id (bukan member)", r.status, 404);
  r = await call("GET", `/api/v1/outlets/${ids.outletA}/members`, { token: tManager });
  record("GET /:outletId/members (Manager)", r.status, 403);
  r = await call("GET", `/api/v1/outlets/${ids.outletA}/members`, { token: tOwner });
  record("GET /:outletId/members (Owner Mitra)", r.status, 200);
  r = await call("POST", `/api/v1/outlets/${ids.outletA}/members`, { token: tOwner, body: { userId: ids.crew, role: "CREW" } });
  record("POST /:outletId/members (Owner Mitra)", r.status, [200, 201, 409]);
  r = await call("DELETE", `/api/v1/outlets/${ids.outletA}/members/${ids.temp}`, { token: tOwner });
  record("DELETE /:outletId/members/:userId", r.status, [200, 204, 404]);
  r = await call("POST", "/api/v1/admin/outlets", { token: tAdmin, body: { code: `SMX${s}`, name: "SM Outlet X" } });
  record("POST", "/api/v1/admin/outlets", r.status, [200, 201]);
  const newOutletId = r.json?.data?.outlet?.id;
  if (newOutletId) {
    r = await call("PATCH", `/api/v1/admin/outlets/${newOutletId}`, { token: tAdmin, body: { name: "SM Outlet X2", isActive: false } });
    record("PATCH", "/api/v1/admin/outlets/:id", r.status, 200);
    await prisma.outlet.deleteMany({ where: { id: newOutletId } });
  }
  r = await call("POST", "/api/v1/admin/outlets", { token: tManager, body: { code: `SMY${s}`, name: "Forbidden" } });
  record("POST", "/api/v1/admin/outlets (Manager)", r.status, 403);

  return { tAdmin, tManager, tCrew, tOwner };
}


async function phaseAccountsAndAudit({ tAdmin, tManager }) {
  let r = await call("GET", "/api/v1/admin/accounts", { token: tAdmin });
  record("GET", "/api/v1/admin/accounts", r.status, 200);
  r = await call("GET", "/api/v1/admin/outlets", { token: tAdmin });
  record("GET", "/api/v1/admin/outlets", r.status, 200);
  r = await call("POST", "/api/v1/admin/accounts", { token: tAdmin, body: { name: "SM Crew New", email: `sm-new-${s}@seroo.test`, password: "password-awal-123", role: "CREW", outletId: ids.outletA } });
  record("POST", "/api/v1/admin/accounts", r.status, 201);
  const newUserId = r.json?.data?.account?.id;
  r = await call("PATCH", `/api/v1/admin/accounts/${newUserId}/status`, { token: tAdmin, body: { isActive: false } });
  record("PATCH", "/api/v1/admin/accounts/:id/status", r.status, 200);
  r = await call("PATCH", `/api/v1/admin/accounts/${newUserId}/status`, { token: tAdmin, body: { isActive: true } });
  record("PATCH", "/api/v1/admin/accounts/:id/status (aktif lagi)", r.status, 200);
  r = await call("PATCH", `/api/v1/admin/accounts/${newUserId}`, { token: tAdmin, body: { name: "SM Crew Renamed" } });
  record("PATCH", "/api/v1/admin/accounts/:id", r.status, 200);
  r = await call("POST", `/api/v1/admin/accounts/${newUserId}/reset-password`, { token: tAdmin, body: { reason: "Uji smoke reset password" } });
  record("POST", "/api/v1/admin/accounts/:id/reset-password", r.status, 200);
  r = await call("POST", `/api/v1/admin/accounts/${newUserId}/reset-password`, { token: tAdmin, body: {} });
  record("POST reset-password (tanpa reason)", r.status, 400);

  r = await call("GET", "/api/v1/admin/audit-logs", { token: tAdmin });
  record("GET", "/api/v1/admin/audit-logs", r.status, 200);
  r = await call("GET", `/api/v1/outlets/${ids.outletA}/audit-logs`, { token: tManager });
  record("GET", "/api/v1/outlets/:id/audit-logs", r.status, 200);
  r = await call("GET", "/api/v1/admin/audit-logs", { token: tManager });
  record("GET", "/api/v1/admin/audit-logs (Manager)", r.status, 403);
}

async function phaseCatalog({ tAdmin, tManager }) {
  let r = await call("POST", "/api/v1/admin/catalog/products", { token: tAdmin, body: { name: `SM Teh ${s}`, category: "Minuman", variants: [{ name: "Regular", price: "12000" }, { name: "Large", price: "15000" }] } });
  record("POST", "/api/v1/admin/catalog/products", r.status, 201);
  const product = r.json?.data?.product;
  const variantRegular = product?.variants?.[0];
  const variantLarge = product?.variants?.[1];

  r = await call("GET", "/api/v1/admin/catalog/products", { token: tAdmin });
  record("GET", "/api/v1/admin/catalog/products", r.status, 200);
  r = await call("PATCH", `/api/v1/admin/catalog/products/${product?.id}`, { token: tAdmin, body: { category: "Signature" } });
  record("PATCH", "/api/v1/admin/catalog/products/:id", r.status, 200);
  r = await call("POST", "/api/v1/admin/catalog/variants", { token: tAdmin, body: { productId: product?.id, name: "Jumbo", price: "18000" } });
  record("POST", "/api/v1/admin/catalog/variants", r.status, 201);
  r = await call("PATCH", `/api/v1/admin/catalog/variants/${variantLarge?.id}`, { token: tAdmin, body: { price: "16000" } });
  record("PATCH", "/api/v1/admin/catalog/variants/:id", r.status, 200);
  r = await call("POST", "/api/v1/admin/catalog/add-ons", { token: tAdmin, body: { name: `SM Boba ${s}`, price: "3000" } });
  record("POST", "/api/v1/admin/catalog/add-ons", r.status, 201);
  const addOn = r.json?.data?.addOn;
  r = await call("PATCH", `/api/v1/admin/catalog/add-ons/${addOn?.id}`, { token: tAdmin, body: { price: "3500" } });
  record("PATCH", "/api/v1/admin/catalog/add-ons/:id", r.status, 200);
  r = await call("POST", "/api/v1/admin/catalog/products", { token: tManager, body: { name: "X", variants: [] } });
  record("POST catalog (Manager)", r.status, 403);

  return { product, variantRegular, variantLarge, addOn };
}
async function phaseInventoryAndRecipes({ tAdmin, tManager, tCrew }, { product, variantRegular }) {
  let r = await call("GET", "/api/v1/inventory-items", { token: tCrew });
  record("GET", "/api/v1/inventory-items", r.status, 200);
  r = await call("POST", "/api/v1/inventory-items", { token: tAdmin, body: { name: `SM Teh Base ${s}`, unit: "gram" } });
  record("POST", "/api/v1/inventory-items", r.status, 201);
  const item = r.json?.data?.item;
  r = await call("PATCH", `/api/v1/inventory-items/${item?.id}`, { token: tAdmin, body: { name: `SM Teh Base ${s}v2` } });
  record("PATCH", "/api/v1/inventory-items/:id", r.status, 200);
  r = await call("POST", "/api/v1/inventory-items", { token: tAdmin, body: { name: `SM Hapus ${s}`, unit: "gr" } });
  const deletableItem = r.json?.data?.item;
  r = await call("DELETE", `/api/v1/inventory-items/${deletableItem?.id}`, { token: tAdmin });
  record("DELETE", "/api/v1/inventory-items/:id", r.status, 200);
  r = await call("POST", "/api/v1/inventory-items", { token: tManager, body: { name: "Nope", unit: "gr" } });
  record("POST /api/v1/inventory-items (Manager)", r.status, 403);

  r = await call("GET", "/api/v1/recipes/ingredients", { token: tAdmin });
  record("GET", "/api/v1/recipes/ingredients", r.status, 200);
  r = await call("GET", "/api/v1/recipes", { token: tAdmin });
  record("GET", "/api/v1/recipes", r.status, 200);
  r = await call("GET", `/api/v1/recipes/variants/${variantRegular?.id}`, { token: tAdmin });
  record("GET", "/api/v1/recipes/variants/:id", r.status, 200);
  r = await call("PUT", `/api/v1/recipes/variants/${variantRegular?.id}`, { token: tAdmin, body: { items: [{ inventoryItemId: item?.id, quantity: "100" }] } });
  record("PUT /api/v1/recipes/variants/:id", r.status, [200, 201]);
  r = await call("POST", "/api/v1/recipes", { token: tAdmin, body: { productVariantId: variantRegular?.id, inventoryItemId: item?.id, quantity: "120" } });
  record("POST /api/v1/recipes", r.status, [200, 201]);
  const recipeItemId = r.json?.data?.recipe?.id;
  if (recipeItemId) {
    r = await call("DELETE", `/api/v1/recipes/${recipeItemId}`, { token: tAdmin });
    record("DELETE /api/v1/recipes/:id", r.status, 200);
    // Kembalikan resep agar pemotongan stok tetap teruji.
    await call("PUT", `/api/v1/recipes/variants/${variantRegular?.id}`, { token: tAdmin, body: { items: [{ inventoryItemId: item?.id, quantity: "100" }] } });
  }

  r = await call("GET", `/api/v1/outlets/${ids.outletA}/catalog/products/availability`, { token: tManager });
  record("GET /catalog/products/availability", r.status, 200);
  r = await call("PATCH", `/api/v1/outlets/${ids.outletA}/catalog/products/${product?.id}/availability`, { token: tManager, body: { isAvailable: true } });
  record("PATCH /catalog/products/:id/availability", r.status, 200);

  r = await call("POST", `/api/v1/outlets/${ids.outletA}/stock-movements`, { token: tManager, body: { clientTransactionId: randomUUID(), inventoryItemId: item?.id, type: "IN", quantity: "1000", note: "stok awal" } });
  record("POST /:outletId/stock-movements (IN)", r.status, [200, 201]);
  r = await call("DELETE", `/api/v1/inventory-items/${item?.id}`, { token: tAdmin });
  record("DELETE inventory item (terpakai)", r.status, 409, r.json?.error?.code ?? "");
  r = await call("GET", `/api/v1/outlets/${ids.outletA}/stocks`, { token: tCrew });
  record("GET /:outletId/stocks", r.status, 200);
  r = await call("GET", `/api/v1/outlets/${ids.outletA}/stocks/alerts`, { token: tManager });
  record("GET /:outletId/stocks/alerts", r.status, 200);
  r = await call("GET", `/api/v1/outlets/${ids.outletA}/stock-movements`, { token: tManager });
  record("GET /:outletId/stock-movements", r.status, 200);

  return { item };
}

async function phasePos({ tManager, tCrew }, { variantRegular, variantLarge, addOn }) {
  let r = await call("GET", `/api/v1/outlets/${ids.outletA}/catalog`, { token: tCrew });
  record("GET /:outletId/catalog", r.status, 200);
  r = await call("GET", `/api/v1/outlets/${ids.outletB}/catalog`, { token: tManager });
  record("GET catalog (bukan member)", r.status, [403, 404]);

  const item = { productVariantId: variantRegular?.id, quantity: 1, expectedVariantPrice: "12000", addOns: [{ addOnId: addOn?.id, quantity: 1, expectedUnitPrice: "3500" }] };

  // CASH + kembalian dari alokasi tunai
  r = await call("POST", `/api/v1/outlets/${ids.outletA}/orders`, { token: tCrew, body: { clientTransactionId: randomUUID(), recordedOffline: false, paymentMethod: "CASH", payments: [{ paymentMethod: "CASH", amount: "15500" }], cashReceived: "20000", items: [item] } });
  record("POST /orders CASH", r.status, 201, `change=${r.json?.data?.change}`);
  const cashOrder = r.json?.data?.order;

  // QRIS pending lalu verify dengan RRN
  r = await call("POST", `/api/v1/outlets/${ids.outletA}/orders`, { token: tCrew, body: { clientTransactionId: randomUUID(), recordedOffline: false, paymentMethod: "QRIS", payments: [{ paymentMethod: "QRIS", amount: "15500" }], items: [item] } });
  record("POST /orders QRIS", r.status, 201);
  const qrisOrder = r.json?.data?.order;
  r = await call("POST", `/api/v1/outlets/${ids.outletA}/orders/${qrisOrder?.id}/verify-qris`, { token: tCrew, body: { referenceNumber: "123456789012" } });
  record("POST /orders/:id/verify-qris (RRN)", r.status, 200, `ref=${r.json?.data?.order?.payments?.[0]?.referenceNumber}`);
  r = await call("POST", `/api/v1/outlets/${ids.outletA}/orders/${qrisOrder?.id}/verify-qris`, { token: tCrew, body: {} });
  record("POST verify-qris (tanpa RRN)", r.status, 400);

  // SPLIT + cashReceived dari alokasi tunai
  r = await call("POST", `/api/v1/outlets/${ids.outletA}/orders`, { token: tCrew, body: { clientTransactionId: randomUUID(), recordedOffline: false, paymentMethod: "SPLIT", payments: [{ paymentMethod: "CASH", amount: "5000" }, { paymentMethod: "QRIS", amount: "10500" }], cashReceived: "30000", items: [item] } });
  record("POST /orders SPLIT", r.status, 201, `change=${r.json?.data?.change}`);
  const splitOrder = r.json?.data?.order;

  r = await call("POST", `/api/v1/outlets/${ids.outletA}/orders`, { token: tCrew, body: { clientTransactionId: randomUUID(), recordedOffline: false, paymentMethod: "SPLIT", payments: [{ paymentMethod: "CASH", amount: "5000" }], cashReceived: "1000", items: [item] } });
  record("POST /orders SPLIT (cashReceived < alokasi)", r.status, 400);

  // Idempotency
  const cid = randomUUID();
  r = await call("POST", `/api/v1/outlets/${ids.outletA}/orders`, { token: tCrew, body: { clientTransactionId: cid, recordedOffline: false, paymentMethod: "CASH", payments: [{ paymentMethod: "CASH", amount: "15500" }], items: [item] } });
  record("POST /orders (idempotency 1)", r.status, 201);
  r = await call("POST", `/api/v1/outlets/${ids.outletA}/orders`, { token: tCrew, body: { clientTransactionId: cid, recordedOffline: false, paymentMethod: "CASH", payments: [{ paymentMethod: "CASH", amount: "15500" }], items: [item] } });
  record("POST /orders (idempotency replay)", r.status, 200, `replayed=${r.json?.data?.replayed}`);

  // Insufficient stock
  const beforeStock = await prisma.outletStock.findUnique({ where: { outletId_inventoryItemId: { outletId: ids.outletA, inventoryItemId: (await prisma.inventoryItem.findFirst({ where: { name: { contains: `SM Teh Base ${s}` } } }))?.id } } });
  r = await call("POST", `/api/v1/outlets/${ids.outletA}/orders`, { token: tCrew, body: { clientTransactionId: randomUUID(), recordedOffline: false, paymentMethod: "CASH", payments: [{ paymentMethod: "CASH", amount: "1534500" }], items: [{ ...item, quantity: 99 }] } });
  record("POST /orders (stok kurang)", r.status, 409, r.json?.error?.code);

  r = await call("POST", `/api/v1/outlets/${ids.outletA}/orders`, { token: tCrew, body: { clientTransactionId: randomUUID(), recordedOffline: false, paymentMethod: "SHOPEEFOOD_IN_APP", platformOrderId: `SM-SP-${s}`, items: [item] } });
  record("POST /orders SHOPEEFOOD", r.status, [200, 201], r.json?.error?.code ?? "");

  // payment-unconfirmed + item cancel pada order QRIS pending (2 item agar 1 bisa dibatalkan)
  const itemLarge = { productVariantId: variantLarge?.id, quantity: 1, expectedVariantPrice: "16000", addOns: [] };
  r = await call("POST", `/api/v1/outlets/${ids.outletA}/orders`, { token: tCrew, body: { clientTransactionId: randomUUID(), recordedOffline: false, paymentMethod: "QRIS", payments: [{ paymentMethod: "QRIS", amount: "31500" }], items: [item, itemLarge] } });
  record("POST /orders QRIS (pending, 2 item)", r.status, 201);
  const pendingOrder = r.json?.data?.order;
  r = await call("POST", `/api/v1/outlets/${ids.outletA}/orders/${pendingOrder?.id}/payment-unconfirmed`, { token: tCrew, body: { notes: "belum masuk mutasi" } });
  record("POST /orders/:id/payment-unconfirmed", r.status, 200, `paymentStatus=${r.json?.data?.order?.paymentStatus}`);
  const pendingItemId = pendingOrder?.items?.[0]?.id;
  r = await call("POST", `/api/v1/outlets/${ids.outletA}/orders/${pendingOrder?.id}/items/${pendingItemId}/cancel`, { token: tManager, body: { reason: "Item salah input" } });
  record("POST /orders/:id/items/:itemId/cancel", r.status, 200);
  r = await call("POST", `/api/v1/outlets/${ids.outletA}/orders/${pendingOrder?.id}/items/${pendingItemId}/cancel`, { token: tCrew, body: { reason: "Crew tidak boleh" } });
  record("POST item cancel (Crew)", r.status, 403);

  r = await call("GET", `/api/v1/outlets/${ids.outletA}/orders`, { token: tCrew });
  record("GET /:outletId/orders", r.status, 200);
  r = await call("GET", `/api/v1/outlets/${ids.outletA}/orders/${cashOrder?.id}`, { token: tCrew });
  record("GET /:outletId/orders/:id", r.status, 200);
  r = await call("GET", `/api/v1/outlets/${ids.outletB}/orders/${cashOrder?.id}`, { token: tCrew });
  record("GET order lain outlet", r.status, 404);

  // Cancel (Manager) -> refund
  r = await call("POST", `/api/v1/outlets/${ids.outletA}/orders/${splitOrder?.id}/cancel`, { token: tManager, body: { reason: "Uji smoke pembatalan", recordWaste: true } });
  record("POST /orders/:id/cancel", r.status, 200, `paymentStatus=${r.json?.data?.order?.paymentStatus}`);
  r = await call("POST", `/api/v1/outlets/${ids.outletA}/orders/${cashOrder?.id}/cancel`, { token: tCrew, body: { reason: "Crew tidak boleh" } });
  record("POST cancel (Crew)", r.status, 403);

  return { cashOrder, qrisOrder, splitOrder, beforeStock };
}

async function phaseInventoryOps({ tManager, tCrew, itemId }) {
  let r = await call("POST", `/api/v1/outlets/${ids.outletA}/waste`, { token: tCrew, body: { clientTransactionId: randomUUID(), itemName: "Teh tumpah", category: "MINUMAN", quantity: "1", unit: "cup", wasteDate: now.toISOString() } });
  record("POST /:outletId/waste", r.status, [200, 201]);
  r = await call("GET", `/api/v1/outlets/${ids.outletA}/waste`, { token: tCrew });
  record("GET /:outletId/waste", r.status, 200);

  r = await call("POST", `/api/v1/outlets/${ids.outletA}/stock-requests`, { token: tCrew, body: { clientTransactionId: randomUUID(), items: [{ inventoryItemId: itemId, quantity: "50" }], note: "permintaan uji" } });
  record("POST /:outletId/stock-requests", r.status, [200, 201]);
  const reqId = r.json?.data?.request?.id;
  r = await call("GET", `/api/v1/outlets/${ids.outletA}/stock-requests`, { token: tManager });
  record("GET /:outletId/stock-requests", r.status, 200);
  if (reqId) {
    r = await call("PATCH", `/api/v1/outlets/${ids.outletA}/stock-requests/${reqId}`, { token: tManager, body: { status: "APPROVED", decisionNote: "disetujui uji" } });
    record("PATCH /:outletId/stock-requests/:id", r.status, 200);
  }

  r = await call("POST", `/api/v1/outlets/${ids.outletA}/loss-reports`, { token: tCrew, body: { inventoryItemId: itemId, quantity: "5", reason: "Hilang uji" } });
  record("POST /:outletId/loss-reports", r.status, [200, 201]);
  const lossId = r.json?.data?.report?.id;
  r = await call("GET", `/api/v1/outlets/${ids.outletA}/loss-reports`, { token: tManager });
  record("GET /:outletId/loss-reports", r.status, 200);
  if (lossId) {
    r = await call("PATCH", `/api/v1/outlets/${ids.outletA}/loss-reports/${lossId}/review`, { token: tManager, body: { status: "CONFIRMED", reviewNote: "dikonfirmasi uji" } });
    record("PATCH /:outletId/loss-reports/:id/review", r.status, 200);
  }
}

async function phaseExpensesAndReports({ tManager, tCrew }) {
  let r = await call("GET", "/api/v1/expense-categories", { token: tManager });
  record("GET /api/v1/expense-categories", r.status, 200);
  const base = { categoryId: ids.category, amount: "20000", expenseDate: now.toISOString(), description: "Beli susu" };
  r = await call("POST", `/api/v1/outlets/${ids.outletA}/expenses`, { token: tManager, body: { ...base, clientTransactionId: randomUUID(), fundingSource: "DARI_LACI_KASIR" } });
  record("POST /:outletId/expenses (laci)", r.status, 201, `funding=${r.json?.data?.expense?.fundingSource}`);
  const expenseId = r.json?.data?.expense?.id;
  r = await call("POST", `/api/v1/outlets/${ids.outletA}/expenses`, { token: tManager, body: { ...base, clientTransactionId: randomUUID(), amount: "50000", fundingSource: "TRANSFER_BANK_OWNER" } });
  record("POST /:outletId/expenses (transfer)", r.status, 201, `funding=${r.json?.data?.expense?.fundingSource}`);
  r = await call("POST", `/api/v1/outlets/${ids.outletA}/expenses`, { token: tCrew, body: { ...base, clientTransactionId: randomUUID() } });
  record("POST expenses (Crew)", r.status, 403);
  r = await call("GET", `/api/v1/outlets/${ids.outletA}/expenses`, { token: tManager });
  record("GET /:outletId/expenses", r.status, 200);
  if (expenseId) {
    r = await call("GET", `/api/v1/outlets/${ids.outletA}/expenses/${expenseId}/audit`, { token: tManager });
    record("GET /expenses/:id/audit", r.status, 200);
    r = await call("PATCH", `/api/v1/outlets/${ids.outletA}/expenses/${expenseId}`, { token: tManager, body: { clientTransactionId: randomUUID(), amount: "21000", reason: "koreksi uji" } });
    record("PATCH /expenses/:id", r.status, 200);
    r = await call("POST", `/api/v1/outlets/${ids.outletA}/expenses/${expenseId}/cancel`, { token: tManager, body: { clientTransactionId: randomUUID(), reason: "batal uji" } });
    record("POST /expenses/:id/cancel", r.status, 200);
  }

  const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Jakarta" });
  r = await call("GET", `/api/v1/outlets/${ids.outletA}/reports/daily?date=${today}`, { token: tManager });
  record("GET /reports/daily", r.status, 200);
  r = await call("GET", `/api/v1/outlets/${ids.outletA}/reports/monthly?month=${today.slice(0, 7)}`, { token: tManager });
  record("GET /reports/monthly", r.status, 200);
  for (const f of ["csv", "html", "pdf", "xlsx"]) {
    r = await call("GET", `/api/v1/outlets/${ids.outletA}/reports/export/${f}?type=DAILY&periodKey=${today}`, { token: tManager });
    record(`GET /reports/export/${f}`, r.status, 200);
  }
  r = await call("GET", `/api/v1/outlets/${ids.outletA}/reports/cash-flow?startDate=${today}&endDate=${today}`, { token: tManager });
  record("GET /reports/cash-flow", r.status, 200);
  const sm = r.json?.data?.report?.summary;
  if (sm) {
    assert.equal(sm.totalSalesAmount, sm.collectedSalesAmount + sm.refundedPaymentsAmount, "invariant refund");
    assert.equal(sm.netCashAmount, sm.cashSalesAmount - sm.cashExpensesAmount, "netCash = cash - laci");
    console.log(`PASS invariant refund & netCash (total=${sm.totalSalesAmount} collected=${sm.collectedSalesAmount} refunded=${sm.refundedPaymentsAmount} net=${sm.netCashAmount})`);
  }
  r = await call("GET", `/api/v1/admin/reports/outlets?month=${today.slice(0, 7)}`, { token: token(ids.admin, ids.sessAdmin) });
  record("GET /api/v1/admin/reports/outlets", r.status, 200);
  r = await call("GET", `/api/v1/outlets/${ids.outletA}/dashboard`, { token: tManager });
  record("GET /:outletId/dashboard", r.status, 200);
  r = await call("GET", `/api/v1/outlets/${ids.outletA}/notifications`, { token: tCrew });
  record("GET /:outletId/notifications", r.status, 200);
}

async function phaseClosingAndHandover({ tManager, tCrew, tOwner }, { qrisOrder }) {
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Jakarta" });
  let r = await call("POST", `/api/v1/outlets/${ids.outletA}/cash-openings`, { token: tManager, body: { periodKey: today, openingCash: "100000", notes: "kas awal uji" } });
  record("POST /:outletId/cash-openings", r.status, [200, 201]);
  r = await call("GET", `/api/v1/outlets/${ids.outletA}/cash-openings/${today}`, { token: tManager });
  record("GET /:outletId/cash-openings/:periodKey", r.status, 200);

  r = await call("GET", `/api/v1/outlets/${ids.outletA}/closings/preview?type=DAILY&periodKey=${today}`, { token: tManager });
  record("GET /closings/preview", r.status, 200, `expected=${r.json?.data?.cashReconciliationPreview?.expectedCash}`);

  const preview = r.json?.data?.cashReconciliationPreview;
  const actual = preview?.expectedCash ?? "0.00";
  r = await call("POST", `/api/v1/outlets/${ids.outletA}/closings`, { token: tManager, body: { clientTransactionId: randomUUID(), closingType: "DAILY", periodKey: today, actualCash: actual, notes: "closing uji" } });
  record("POST /:outletId/closings", r.status, [200, 201], r.json?.error?.code ?? "");
  const closingId = r.json?.data?.closing?.id;

  r = await call("GET", `/api/v1/outlets/${ids.outletA}/closings`, { token: tManager });
  record("GET /:outletId/closings", r.status, 200);

  // Blokir transaksi setelah closing
  r = await call("POST", `/api/v1/outlets/${ids.outletA}/orders`, { token: tCrew, body: { clientTransactionId: randomUUID(), recordedOffline: false, paymentMethod: "CASH", payments: [{ paymentMethod: "CASH", amount: "12000" }], items: [{ productVariantId: qrisOrder?.items?.[0]?.productVariantId, quantity: 1, expectedVariantPrice: "12000", addOns: [] }] } });
  record("POST /orders setelah closing", r.status, 400, r.json?.error?.code ?? "");

  if (closingId) {
    r = await call("PATCH", `/api/v1/outlets/${ids.outletA}/closings/${closingId}/cash-difference`, { token: tManager, body: { status: "SUDAH_DIKETAHUI", note: "selisih diperiksa" } });
    record("PATCH /closings/:id/cash-difference", r.status, 200);
    r = await call("POST", `/api/v1/outlets/${ids.outletA}/closings/reopen`, { token: tManager, body: { clientTransactionId: randomUUID(), closingType: "DAILY", periodKey: today, reason: "reopen uji" } });
    record("POST /closings/reopen", r.status, [200, 201], r.json?.error?.code ?? "");
  }

  // Shift handover
  r = await call("POST", `/api/v1/outlets/${ids.outletA}/request`, { token: tCrew, body: { currentOutlet: ids.outletA, nextOutlet: ids.outletB, crewName: "SM Crew", summary: "serah terima uji" } });
  record("POST /:outletId/request (handover)", r.status, [200, 201], r.json?.error?.code ?? "");
  const handoverId = r.json?.data?.handover?.id ?? r.json?.data?.request?.id;
  r = await call("GET", `/api/v1/outlets/${ids.outletA}/requests`, { token: tManager });
  record("GET /:outletId/requests", r.status, 200);
  if (handoverId) {
    r = await call("GET", `/api/v1/outlets/${ids.outletA}/requests/${handoverId}`, { token: tManager });
    record("GET /:outletId/requests/:id", r.status, 200);
    r = await call("PATCH", `/api/v1/outlets/${ids.outletA}/requests/${handoverId}`, { token: tManager, body: { status: "ACCEPTED", notes: "diterima uji" } });
    record("PATCH /:outletId/requests/:id", r.status, 200);
  }

  // ShopeeFood
  r = await call("GET", `/api/v1/outlets/${ids.outletA}/shopee-orders`, { token: tManager });
  record("GET /:outletId/shopee-orders", r.status, 200);
  const sp = await prisma.shopeeFoodOrder.findFirst({
    where: { outletId: ids.outletA },
    select: { id: true },
  });
  if (sp) {
    // FINDING: handler POS GET /:outletId/orders/:orderId didaftarkan lebih dulu
    // (app.js:160 vs 286), sehingga detail ShopeeFood tidak pernah tercapai.
    r = await call("GET", `/api/v1/outlets/${ids.outletA}/orders/${sp.id}`, { token: tManager });
    record("GET /:outletId/orders/:id (shopee detail)", r.status, 404, "FINDING: route POS menang; detail ShopeeFood unreachable");
    r = await call("PATCH", `/api/v1/outlets/${ids.outletA}/orders/${sp.id}/status`, { token: tManager, body: { platformStatus: "PICKED" } });
    record("PATCH /:outletId/orders/:id/status", r.status, 200, r.json?.error?.code ?? "");
  } else {
    record("GET /:outletId/orders/:id (shopee detail)", 0, 404, "order shopee tidak ditemukan");
  }

  // Receipt export (order) + RBAC Owner read-only
  r = await call("GET", `/api/v1/outlets/${ids.outletA}/reports/daily?date=${today}`, { token: tOwner });
  record("GET /reports/daily (Owner)", r.status, 200);
  r = await call("POST", `/api/v1/outlets/${ids.outletA}/expenses`, { token: tOwner, body: { clientTransactionId: randomUUID(), categoryId: ids.category, amount: "1000", expenseDate: now.toISOString() } });
  record("POST expenses (Owner read-only)", r.status, 403);
}

async function cleanup() {
  // Berbasis prefix unik script ini agar idempoten dan membersihkan sisa run yang gagal.
  const smOutlets = await prisma.outlet.findMany({ where: { code: { startsWith: "SM" } }, select: { id: true } });
  const outletIds = smOutlets.map((o) => o.id);
  const smProducts = await prisma.product.findMany({ where: { name: { startsWith: `SM Teh ${s}` } }, select: { id: true } });
  const smItems = await prisma.inventoryItem.findMany({ where: { name: { startsWith: `SM Teh Base ${s}` } }, select: { id: true } });
  const smUsers = await prisma.user.findMany({ where: { email: { startsWith: "sm-" } }, select: { id: true } });
  const userIds = smUsers.map((u) => u.id);

  if (outletIds.length > 0) {
    await prisma.wasteRecord.deleteMany({ where: { outletId: { in: outletIds } } });
    await prisma.stockMovement.deleteMany({ where: { outletId: { in: outletIds } } });
    await prisma.lossReport.deleteMany({ where: { outletId: { in: outletIds } } });
    await prisma.outletStockRequestItem.deleteMany({ where: { request: { outletId: { in: outletIds } } } });
    await prisma.outletStockRequest.deleteMany({ where: { outletId: { in: outletIds } } });
    await prisma.outletStock.deleteMany({ where: { outletId: { in: outletIds } } });
    await prisma.shiftHandover.deleteMany({ where: { outletId: { in: outletIds } } });
    await prisma.closingAudit.deleteMany({ where: { outletId: { in: outletIds } } });
    await prisma.closingHistory.deleteMany({ where: { closing: { outletId: { in: outletIds } } } });
    await prisma.closingRecord.deleteMany({ where: { outletId: { in: outletIds } } });
    await prisma.cashOpening.deleteMany({ where: { outletId: { in: outletIds } } });
    await prisma.order.deleteMany({ where: { outletId: { in: outletIds } } });
    await prisma.expenseAudit.deleteMany({ where: { outletId: { in: outletIds } } });
    await prisma.expense.deleteMany({ where: { outletId: { in: outletIds } } });
    await prisma.auditLog.deleteMany({ where: { outletId: { in: outletIds } } });
    await prisma.outletProductAvailability.deleteMany({ where: { outletId: { in: outletIds } } });
    await prisma.outletMembership.deleteMany({ where: { outletId: { in: outletIds } } });
    await prisma.outlet.deleteMany({ where: { id: { in: outletIds } } });
  }
  if (smProducts.length > 0) {
    await prisma.recipeItem.deleteMany({ where: { productVariant: { productId: { in: smProducts.map((p) => p.id) } } } });
    await prisma.productVariant.deleteMany({ where: { productId: { in: smProducts.map((p) => p.id) } } });
    await prisma.product.deleteMany({ where: { id: { in: smProducts.map((p) => p.id) } } });
  }
  if (smItems.length > 0) {
    await prisma.inventoryItem.deleteMany({ where: { id: { in: smItems.map((i) => i.id) } } });
  }
  await prisma.addOn.deleteMany({ where: { name: { startsWith: `SM Boba ${s}` } } });
  await prisma.expenseCategory.deleteMany({ where: { name: { startsWith: "SM Cat " } } });
  if (userIds.length > 0) {
    await prisma.userPasswordAudit.deleteMany({
      where: { OR: [{ actorUserId: { in: userIds } }, { targetUserId: { in: userIds } }] },
    });
    await prisma.refreshToken.deleteMany({ where: { session: { userId: { in: userIds } } } });
    await prisma.authSession.deleteMany({ where: { userId: { in: userIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  }
}

async function main() {
  await prisma.$connect();
  await cleanup();
  await seed();
  try {
    const actors = await phaseAuthAndOutlets();
    await phaseAccountsAndAudit(actors);
    const catalog = await phaseCatalog(actors);
    const { item } = await phaseInventoryAndRecipes(actors, catalog);
    const pos = await phasePos(actors, catalog);
    await phaseInventoryOps({ ...actors, itemId: item?.id });
    await phaseExpensesAndReports(actors);
    await phaseClosingAndHandover(actors, { qrisOrder: pos.qrisOrder });
  } finally {
    await cleanup();
  }

  const failed = results.filter((r) => !r.ok);
  const byStatus = {};
  for (const r of results) byStatus[r.status] = (byStatus[r.status] || 0) + 1;
  writeFileSync(`${process.env.TEMP}\\smoke-endpoints-result.json`, JSON.stringify({ total: results.length, failed, byStatus }, null, 2));
  console.log(`\nTOTAL ${results.length} endpoint check, PASS ${results.length - failed.length}, FAIL ${failed.length}`);
  console.log("status distribution: " + JSON.stringify(byStatus));
  if (failed.length > 0) {
    console.log("FAILED CHECKS:");
    for (const f of failed) console.log(`  ${f.method} ${f.path} -> ${f.status} (expect ${f.expect}) ${f.note}`);
    await prisma.$disconnect();
    process.exit(1);
  }
  await prisma.$disconnect();
}

main().catch(async (e) => {
  console.error("SMOKE CRASH:", e?.message ?? e);
  console.log(`\nTOTAL ${results.length} endpoint check, PASS ${results.filter((r) => r.ok).length}, FAIL ${results.filter((r) => !r.ok).length}`);
  await prisma.$disconnect().catch(() => {});
  process.exit(1);
});

