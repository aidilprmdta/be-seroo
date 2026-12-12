import { Hono } from "hono";
import { createAuthenticationMiddleware } from "../auth/middleware.js";
import { PosError } from "./errors.js";
import { createReceiptService } from "./service.js";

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

export function createReceiptRoutes({
  prisma,
  accessTokenSecret,
}) {
  const routes = new Hono();
  const authenticate = createAuthenticationMiddleware({ prisma, accessTokenSecret });
  const service = createReceiptService({ prisma });

  routes.get("/:outletId/reports/cash-flow", authenticate, async (c) => {
    const outletId = c.req.param("outletId");
    assertOutletId(outletId);
    const auth = c.get("auth");
    await requireOutletMembership(prisma, auth.userId, outletId, ["MANAGER", "OWNER", "OWNER_MITRA"]);

    const data = await service.getCashFlow({
      outletId,
      format: c.req.query("format") || "CSV",
      startDate: c.req.query("startDate"),
      endDate: c.req.query("endDate"),
    });

    return c.json({ success: true, data });
  });

  return routes;
}
