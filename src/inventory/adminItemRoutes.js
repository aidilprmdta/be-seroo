// adminItemRoutes.js — master bahan baku (InventoryItem) untuk Admin Pusat.
// Bahan baku global (tidak per outlet); dipakai resep, stok, waste, dan laporan kehilangan.
import { Hono } from "hono";
import { createAuthenticationMiddleware } from "../auth/middleware.js";
import { writeAuditLog } from "../audit/service.js";
import { InventoryError } from "./errors.js";
import { parseCreateItem, parseUpdateItem } from "./itemValidation.js";

// Relasi yang membuat bahan baku tidak boleh dihapus permanen (cukup dinonaktifkan).
// Waste & laporan kehilangan memakai onDelete: SetNull, jadi tanpa penjagaan ini
// riwayat kehilangan tautan item tanpa jejak.
const ITEM_USAGE = [
  ["stocks", "stok outlet"],
  ["movements", "mutasi stok"],
  ["requestItems", "permintaan stok"],
  ["outletRequestItems", "permintaan stok outlet"],
  ["wasteRecords", "catatan waste"],
  ["lossReports", "laporan kehilangan"],
  ["recipeItems", "resep produk"],
];

async function requireAdminPusat(prisma, userId) {
  const membership = await prisma.outletMembership.findFirst({
    where: { userId, role: "ADMIN_PUSAT" },
  });
  if (!membership) {
    throw new InventoryError(
      "FORBIDDEN",
      403,
      "Hanya Admin Pusat yang berwenang mengubah master bahan baku.",
    );
  }
}

async function readJson(c) {
  try {
    return await c.req.json();
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new InventoryError("VALIDATION_ERROR", 400, "Format permintaan JSON tidak valid.");
    }
    throw error;
  }
}

export function createInventoryItemRoutes({
  prisma,
  accessTokenSecret,
  now = () => new Date(),
  authenticationMiddleware,
}) {
  const routes = new Hono();
  const authenticate =
    authenticationMiddleware ??
    createAuthenticationMiddleware({ prisma, accessTokenSecret, now });

  // Daftar bahan baku (semua role terautentikasi boleh membaca).
  routes.get("/", authenticate, async (c) => {
    const items = await prisma.inventoryItem.findMany({ orderBy: { name: "asc" } });
    return c.json({
      success: true,
      data: {
        items: items.map((item) => ({
          id: item.id,
          name: item.name,
          unit: item.unit,
          isActive: item.isActive,
          createdAt: item.createdAt.toISOString(),
        })),
      },
    });
  });

  routes.post("/", authenticate, async (c) => {
    const auth = c.get("auth");
    await requireAdminPusat(prisma, auth.userId);
    const payload = parseCreateItem(await readJson(c));

    const existing = await prisma.inventoryItem.findFirst({
      where: { name: { equals: payload.name, mode: "insensitive" }, isActive: true },
    });
    if (existing) {
      throw new InventoryError("DUPLICATE_ITEM", 409, "Bahan baku dengan nama ini sudah ada.");
    }

    const item = await prisma.inventoryItem.create({
      data: { name: payload.name, unit: payload.unit },
    });

    await writeAuditLog(prisma, {
      actorUserId: auth.userId,
      sessionId: auth.sessionId,
      outletId: null,
      action: "INVENTORY_ITEM_CREATED",
      resourceType: "InventoryItem",
      resourceId: item.id,
      outcome: "SUCCESS",
      metadata: { name: item.name, unit: item.unit },
    });

    return c.json(
      {
        success: true,
        data: {
          item: {
            id: item.id,
            name: item.name,
            unit: item.unit,
            isActive: item.isActive,
            createdAt: item.createdAt.toISOString(),
          },
        },
      },
      201,
    );
  });

  routes.patch("/:itemId", authenticate, async (c) => {
    const auth = c.get("auth");
    await requireAdminPusat(prisma, auth.userId);
    const itemId = c.req.param("itemId");
    const payload = parseUpdateItem(await readJson(c));

    const existing = await prisma.inventoryItem.findUnique({ where: { id: itemId } });
    if (!existing) {
      throw new InventoryError("NOT_FOUND", 404, "Bahan baku tidak ditemukan.");
    }

    const item = await prisma.inventoryItem.update({
      where: { id: itemId },
      data: payload,
    });

    await writeAuditLog(prisma, {
      actorUserId: auth.userId,
      sessionId: auth.sessionId,
      outletId: null,
      action: "INVENTORY_ITEM_UPDATED",
      resourceType: "InventoryItem",
      resourceId: item.id,
      outcome: "SUCCESS",
      metadata: { changes: payload },
    });

    return c.json({
      success: true,
      data: {
        item: {
          id: item.id,
          name: item.name,
          unit: item.unit,
          isActive: item.isActive,
          createdAt: item.createdAt.toISOString(),
        },
      },
    });
  });

  // Hapus permanen hanya untuk bahan yang belum pernah dipakai data operasional.
  routes.delete("/:itemId", authenticate, async (c) => {
    const auth = c.get("auth");
    await requireAdminPusat(prisma, auth.userId);
    const itemId = c.req.param("itemId");

    const existing = await prisma.inventoryItem.findUnique({
      where: { id: itemId },
      include: {
        _count: {
          select: Object.fromEntries(ITEM_USAGE.map(([key]) => [key, true])),
        },
      },
    });
    if (!existing) {
      throw new InventoryError("NOT_FOUND", 404, "Bahan baku tidak ditemukan.");
    }

    const usedBy = ITEM_USAGE.filter(
      ([key]) => (existing._count[key] ?? 0) > 0,
    ).map(([, label]) => label);
    if (usedBy.length > 0) {
      throw new InventoryError(
        "ITEM_IN_USE",
        409,
        `Bahan baku masih dipakai pada ${usedBy.join(", ")}. Nonaktifkan bahan ini agar riwayat tetap utuh.`,
      );
    }

    await prisma.inventoryItem.delete({ where: { id: itemId } });

    await writeAuditLog(prisma, {
      actorUserId: auth.userId,
      sessionId: auth.sessionId,
      outletId: null,
      action: "INVENTORY_ITEM_DELETED",
      resourceType: "InventoryItem",
      resourceId: itemId,
      outcome: "SUCCESS",
      metadata: { name: existing.name, unit: existing.unit },
    });

    return c.json({ success: true, data: { deletedId: itemId } });
  });

  return routes;
}
