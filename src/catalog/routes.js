import { Hono } from "hono";
import { createAuthenticationMiddleware } from "../auth/middleware.js";
import { CatalogAdminError } from "./errors.js";
import {
  listAdminCatalog,
  createProduct,
  updateProduct,
  createVariant,
  updateVariant,
  createAddOn,
  updateAddOn,
} from "./service.js";

async function requireAdminPusat(prisma, userId) {
  const adminMembership = await prisma.outletMembership.findFirst({
    where: {
      userId,
      role: "ADMIN_PUSAT",
    },
  });

  if (!adminMembership) {
    throw new CatalogAdminError(
      "FORBIDDEN",
      403,
      "Hanya Admin Pusat / Brand Owner yang berwenang mengatur katalog menu dan harga.",
    );
  }
}

// Admin Pusat mengelola produk global (outletId null). Owner Mitra hanya boleh
// mengelola menu outlet yang dia miliki, jadi scope-nya { outletId }.
async function resolveCatalogScope(prisma, userId, requestedOutletId) {
  const adminMembership = await prisma.outletMembership.findFirst({
    where: { userId, role: "ADMIN_PUSAT" },
  });
  if (adminMembership) {
    return { isAdminPusat: true, outletId: undefined };
  }

  const ownerMembership = await prisma.outletMembership.findFirst({
    where: { userId, role: { in: ["OWNER_MITRA", "OWNER"] } },
  });
  if (!ownerMembership) {
    throw new CatalogAdminError(
      "FORBIDDEN",
      403,
      "Hanya Admin Pusat / Brand Owner atau Owner Mitra outlet yang berwenang mengatur menu dan harga.",
    );
  }

  if (
    !requestedOutletId ||
    typeof requestedOutletId !== "string" ||
    requestedOutletId.length > 64
  ) {
    throw new CatalogAdminError(
      "VALIDATION_ERROR",
      400,
      "Pilih outlet terlebih dahulu untuk mengelola menu outlet.",
    );
  }

  const scopedMembership = await prisma.outletMembership.findFirst({
    where: {
      userId,
      outletId: requestedOutletId,
      role: { in: ["OWNER_MITRA", "OWNER"] },
    },
  });
  if (!scopedMembership) {
    throw new CatalogAdminError(
      "FORBIDDEN",
      403,
      "Anda tidak berwenang mengatur menu untuk outlet ini.",
    );
  }

  return { isAdminPusat: false, outletId: requestedOutletId };
}

async function readJson(c) {
  try {
    const raw = await c.req.json();
    if (typeof raw === "string") {
      try {
        return JSON.parse(raw);
      } catch {
        return raw;
      }
    }
    return raw;
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new CatalogAdminError("VALIDATION_ERROR", 400, "Format permintaan JSON tidak valid.");
    }
    throw error;
  }
}

export function createCatalogAdminRoutes({
  prisma,
  accessTokenSecret,
  now = () => new Date(),
  authenticationMiddleware,
}) {
  const routes = new Hono();
  const authenticate =
    authenticationMiddleware ??
    createAuthenticationMiddleware({ prisma, accessTokenSecret, now });

  // List catalog items: Admin Pusat (semua) / Owner Mitra (global + outletnya)
  routes.get("/products", authenticate, async (c) => {
    const auth = c.get("auth");
    const scope = await resolveCatalogScope(prisma, auth.userId, c.req.query("outletId"));
    const data = await listAdminCatalog(prisma, { outletId: scope.outletId });
    return c.json({ success: true, data });
  });

  // Create product
  routes.post("/products", authenticate, async (c) => {
    const auth = c.get("auth");
    const body = await readJson(c);
    const scope = await resolveCatalogScope(prisma, auth.userId, body.outletId);
    const product = await createProduct(prisma, {
      ...body,
      actorUserId: auth.userId,
      outletId: scope.isAdminPusat ? null : scope.outletId,
    });
    return c.json({ success: true, data: { product } }, 201);
  });

  // Update product
  routes.patch("/products/:id", authenticate, async (c) => {
    const auth = c.get("auth");
    const productId = c.req.param("id");
    const body = await readJson(c);
    const scope = await resolveCatalogScope(prisma, auth.userId, body.outletId);
    const product = await updateProduct(prisma, productId, body, {
      outletId: scope.outletId,
    });
    return c.json({ success: true, data: { product } });
  });

  // Create variant for an existing product
  routes.post("/variants", authenticate, async (c) => {
    const caller = c.get("auth");
    const body = await readJson(c);
    const scope = await resolveCatalogScope(prisma, caller.userId, body.outletId);
    const variant = await createVariant(prisma, body, { outletId: scope.outletId });
    return c.json({ success: true, data: { variant } }, 201);
  });

  // Update variant price / status
  routes.patch("/variants/:id", authenticate, async (c) => {
    const auth = c.get("auth");
    const variantId = c.req.param("id");
    const body = await readJson(c);
    const scope = await resolveCatalogScope(prisma, auth.userId, body.outletId);
    const variant = await updateVariant(prisma, variantId, body, {
      outletId: scope.outletId,
    });
    return c.json({ success: true, data: { variant } });
  });

  // Create add-on
  routes.post("/add-ons", authenticate, async (c) => {
    const auth = c.get("auth");
    await requireAdminPusat(prisma, auth.userId);
    const body = await readJson(c);
    const addOn = await createAddOn(prisma, body);
    return c.json({ success: true, data: { addOn } }, 201);
  });

  // Update add-on price / status
  routes.patch("/add-ons/:id", authenticate, async (c) => {
    const auth = c.get("auth");
    await requireAdminPusat(prisma, auth.userId);
    const addOnId = c.req.param("id");
    const body = await readJson(c);
    const addOn = await updateAddOn(prisma, addOnId, body);
    return c.json({ success: true, data: { addOn } });
  });

  return routes;
}

