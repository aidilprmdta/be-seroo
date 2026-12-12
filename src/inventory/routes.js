import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { z } from "zod";
import { createAuthenticationMiddleware } from "../auth/middleware.js";
import { InventoryError } from "./errors.js";
import { createInventoryService } from "./service.js";

const DECIMAL = z
  .string()
  .max(13)
  .regex(/^(0|[1-9]\d{0,8})(\.\d{1,3})?$/);

const stockMovementSchema = z
  .object({
    clientTransactionId: z.string().uuid(),
    inventoryItemId: z.string().min(1).max(64),
    type: z.enum(["IN", "ADJUSTMENT"]),
    direction: z.enum(["INCREASE", "DECREASE"]).optional(),
    quantity: DECIMAL,
    note: z.string().trim().max(500).optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (Number(value.quantity) <= 0) {
      context.addIssue({
        code: "custom",
        message: "Jumlah harus lebih dari nol.",
        path: ["quantity"],
      });
    }
    if (value.type === "ADJUSTMENT") {
      if (!value.direction) {
        context.addIssue({
          code: "custom",
          message: "Arah penyesuaian stok wajib dipilih.",
          path: ["direction"],
        });
      }
      if (!value.note) {
        context.addIssue({
          code: "custom",
          message: "Alasan penyesuaian stok wajib diisi.",
          path: ["note"],
        });
      }
    } else if (value.direction) {
      context.addIssue({
        code: "custom",
        message: "Arah hanya berlaku untuk penyesuaian stok.",
        path: ["direction"],
      });
    }
  });

const wasteSchema = z
  .object({
    clientTransactionId: z.string().uuid(),
    inventoryItemId: z.string().min(1).max(64).optional(),
    itemName: z.string().trim().min(1).max(120),
    category: z.string().trim().min(1).max(80),
    quantity: DECIMAL,
    unit: z.string().trim().min(1).max(24),
    description: z.string().trim().max(500).optional(),
    wasteDate: z.string().datetime({ offset: true }),
  })
  .strict()
  .superRefine((value, context) => {
    if (Number(value.quantity) <= 0) {
      context.addIssue({
        code: "custom",
        message: "Jumlah waste harus lebih dari nol.",
        path: ["quantity"],
      });
    }
  });

const stockRequestItemSchema = z
  .object({
    inventoryItemId: z.string().min(1).max(64),
    quantity: DECIMAL,
  })
  .strict()
  .superRefine((value, context) => {
    if (Number(value.quantity) <= 0) {
      context.addIssue({
        code: "custom",
        message: "Jumlah permintaan harus lebih dari nol.",
        path: ["quantity"],
      });
    }
  });

const stockRequestSchema = z
  .object({
    clientTransactionId: z.string().uuid(),
    items: z.array(stockRequestItemSchema).min(1).max(50),
    note: z.string().trim().max(500).optional(),
  })
  .strict()
  .superRefine((value, context) => {
    const itemIds = value.items.map((item) => item.inventoryItemId);
    if (new Set(itemIds).size !== itemIds.length) {
      context.addIssue({
        code: "custom",
        message: "Item inventaris tidak boleh diduplikasi.",
        path: ["items"],
      });
    }
  });

const stockRequestDecisionSchema = z
  .object({
    status: z.enum(["APPROVED", "REJECTED"]),
    decisionNote: z.string().trim().max(500).optional(),
  })
  .strict();

function assertOutletId(outletId) {
  if (!outletId || outletId.length > 64) {
    throw new InventoryError("VALIDATION_ERROR", 400, "Outlet tidak valid.");
  }
}

async function readJson(c) {
  try {
    return await c.req.json();
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new InventoryError(
        "VALIDATION_ERROR",
        400,
        "Format permintaan tidak valid.",
      );
    }
    throw error;
  }
}

function parseBody(schema, value, message) {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new InventoryError("VALIDATION_ERROR", 400, message);
  }
  return parsed.data;
}

async function requireMembership(prisma, userId, outletId, allowedRoles) {
  const membership = await prisma.outletMembership.findUnique({
    where: { userId_outletId: { userId, outletId } },
    include: { outlet: { select: { isActive: true } } },
  });
  if (
    !membership ||
    !membership.outlet?.isActive ||
    !allowedRoles.includes(membership.role)
  ) {
    throw new InventoryError(
      "FORBIDDEN",
      403,
      "Akses ke outlet atau tindakan ini tidak diizinkan.",
    );
  }
  return membership.role;
}

export function createInventoryRoutes({
  prisma,
  accessTokenSecret,
  now = () => new Date(),
  movementIdFactory = randomUUID,
}) {
  const routes = new Hono();
  const authenticate = createAuthenticationMiddleware({
    prisma,
    accessTokenSecret,
    now,
  });
  const service = createInventoryService({ prisma, now, movementIdFactory });

  routes.get("/:outletId/stocks", authenticate, async (c) => {
    const outletId = c.req.param("outletId");
    assertOutletId(outletId);
    const auth = c.get("auth");
    await requireMembership(prisma, auth.userId, outletId, [
      "CREW",
      "MANAGER",
      "OWNER",
      "OWNER_MITRA",
      "ADMIN_PUSAT",
    ]);

    const stocks = await service.listStocks({ outletId });
    return c.json({ success: true, data: { outletId, stocks } });
  });

  routes.get("/:outletId/stocks/alerts", authenticate, async (c) => {
    const outletId = c.req.param("outletId");
    assertOutletId(outletId);
    const auth = c.get("auth");
    await requireMembership(prisma, auth.userId, outletId, [
      "CREW",
      "MANAGER",
      "OWNER",
      "OWNER_MITRA",
      "ADMIN_PUSAT",
    ]);

    const alerts = await service.listStockAlerts({ outletId });
    return c.json({ success: true, data: { outletId, ...alerts } });
  });

  routes.get("/:outletId/stock-movements", authenticate, async (c) => {
    const outletId = c.req.param("outletId");
    assertOutletId(outletId);
    const auth = c.get("auth");
    await requireMembership(prisma, auth.userId, outletId, [
      "CREW",
      "MANAGER",
      "OWNER",
      "OWNER_MITRA",
      "ADMIN_PUSAT",
    ]);

    const movements = await service.listMovements({ outletId });
    return c.json({ success: true, data: { outletId, movements } });
  });

  routes.post("/:outletId/stock-movements", authenticate, async (c) => {
    const outletId = c.req.param("outletId");
    assertOutletId(outletId);
    const auth = c.get("auth");
    await requireMembership(prisma, auth.userId, outletId, ["MANAGER"]);
    const payload = parseBody(
      stockMovementSchema,
      await readJson(c),
      "Periksa kembali data stok dan alasan penyesuaian.",
    );
    const result = await service.recordMovement({
      outletId,
      userId: auth.userId,
      sessionId: auth.sessionId,
      payload,
    });

    return c.json(
      {
        success: true,
        data: {
          movement: result.movement,
          replayed: result.replayed,
        },
      },
      result.replayed ? 200 : 201,
    );
  });

routes.get("/:outletId/stock-requests", authenticate, async (c) => {
    const outletId = c.req.param("outletId");
    assertOutletId(outletId);
    const auth = c.get("auth");
    const role = await requireMembership(prisma, auth.userId, outletId, [
      "CREW",
      "MANAGER",
    ]);

    const requests = await service.listStockRequests({
      outletId,
      userId: auth.userId,
      role,
    });
    return c.json({ success: true, data: { outletId, requests } });
  });

  routes.post("/:outletId/stock-requests", authenticate, async (c) => {
    const outletId = c.req.param("outletId");
    assertOutletId(outletId);
    const auth = c.get("auth");
    await requireMembership(prisma, auth.userId, outletId, ["CREW", "MANAGER"]);
    const payload = parseBody(
      stockRequestSchema,
      await readJson(c),
      "Periksa kembali item dan jumlah permintaan stok.",
    );
    const result = await service.createStockRequest({
      outletId,
      userId: auth.userId,
      sessionId: auth.sessionId,
      payload,
    });

    return c.json(
      {
        success: true,
        data: {
          request: result.request,
          replayed: result.replayed,
        },
      },
      result.replayed ? 200 : 201,
    );
  });

  routes.patch(
    "/:outletId/stock-requests/:requestId",
    authenticate,
    async (c) => {
      const outletId = c.req.param("outletId");
      const requestId = c.req.param("requestId");
      assertOutletId(outletId);
      if (!requestId || requestId.length > 64) {
        throw new InventoryError(
          "VALIDATION_ERROR",
          400,
          "Permintaan stok tidak valid.",
        );
      }
      const auth = c.get("auth");
      await requireMembership(prisma, auth.userId, outletId, ["MANAGER"]);
      const payload = parseBody(
        stockRequestDecisionSchema,
        await readJson(c),
        "Pilih persetujuan atau penolakan yang valid.",
      );
      const result = await service.decideStockRequest({
        outletId,
        requestId,
        userId: auth.userId,
        sessionId: auth.sessionId,
        payload,
      });
      return c.json({
        success: true,
        data: {
          request: result.request,
          replayed: result.replayed,
        },
      });
    },
  );

  routes.get("/:outletId/waste", authenticate, async (c) => {
    const outletId = c.req.param("outletId");
    assertOutletId(outletId);
    const auth = c.get("auth");
    const role = await requireMembership(prisma, auth.userId, outletId, [
      "CREW",
      "MANAGER",
      "OWNER",
      "OWNER_MITRA",
      "ADMIN_PUSAT",
    ]);

    const waste = await service.listWaste({
      outletId,
      userId: auth.userId,
      role,
    });
    return c.json({ success: true, data: { outletId, waste } });
  });

  routes.post("/:outletId/waste", authenticate, async (c) => {
    const outletId = c.req.param("outletId");
    assertOutletId(outletId);
    const auth = c.get("auth");
    await requireMembership(prisma, auth.userId, outletId, ["CREW", "MANAGER"]);
    const payload = parseBody(
      wasteSchema,
      await readJson(c),
      "Periksa kembali data pencatatan waste.",
    );
    const result = await service.recordWaste({
      outletId,
      userId: auth.userId,
      sessionId: auth.sessionId,
      payload,
    });

    return c.json(
      {
        success: true,
        data: { waste: result.waste, replayed: result.replayed },
      },
      result.replayed ? 200 : 201,
    );
  });

  return routes;
}

