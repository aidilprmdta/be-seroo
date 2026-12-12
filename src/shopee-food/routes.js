// ShopeeFood API routes - backend (BE)
// Flow: crew/manager menerima pesanan dari platform eksternal (ShopeeFood/Grab)

import { Hono } from "hono";
import { z } from "zod";
import { createAuthenticationMiddleware } from "../auth/middleware.js";
import { PosError } from "./errors.js";
import { createShopeeFoodService } from "./service.js";

const statusSchema = z
  .object({
    platformStatus: z.enum(["PENDING", "PICKED", "DELIVERED", "SETTLED", "CANCELLED"]),
    notes: z.string().max(255).optional(),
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

export function createShopeeFoodRoutes({
  prisma,
  accessTokenSecret,
  authenticationMiddleware,
}) {
  const routes = new Hono();
  const authenticate =
    authenticationMiddleware ??
    createAuthenticationMiddleware({ prisma, accessTokenSecret });
  const service = createShopeeFoodService({ prisma });

  // LIST shopee orders
  routes.get("/:outletId/shopee-orders", authenticate, async (c) => {
    const outletId = c.req.param("outletId");
    assertOutletId(outletId);
    const auth = c.get("auth");
    await requireOutletMembership(prisma, auth.userId, outletId);

    const orders = await service.listOrders({
      outletId,
      platformStatus: c.req.query("platformStatus"),
    });

    return c.json({ success: true, data: { orders, count: orders.length } });
  });

  // GET detail shopee order — namespace /shopee-orders agar tidak tertimpa
  // route POS GET /:outletId/orders/:orderId.
  routes.get("/:outletId/shopee-orders/:orderId", authenticate, async (c) => {
    const outletId = c.req.param("outletId");
    const orderId = c.req.param("orderId");
    assertOutletId(outletId);
    const auth = c.get("auth");
    await requireOutletMembership(prisma, auth.userId, outletId);

    const order = await service.getOrder({ outletId, orderId });
    return c.json({ success: true, data: { order } });
  });

  // PATCH status shopee order (pickup, delivered, settled, cancelled)
  routes.patch("/:outletId/orders/:orderId/status", authenticate, async (c) => {
    const outletId = c.req.param("outletId");
    const orderId = c.req.param("orderId");
    assertOutletId(outletId);
    const auth = c.get("auth");
    await requireOutletMembership(prisma, auth.userId, outletId);

    let body;
    try {
      body = statusSchema.parse(await c.req.json());
    } catch (err) {
      if (err instanceof z.ZodError) throw new PosError("VALIDATION_ERROR", 400, err.issues[0].message);
      throw err;
    }

    const order = await service.updateStatus({
      outletId,
      orderId,
      platformStatus: body.platformStatus,
      notes: body.notes,
    });

    return c.json({ success: true, data: { order } });
  });

  return routes;
}
