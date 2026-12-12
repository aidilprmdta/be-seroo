import { Hono } from "hono";
import { createAuthenticationMiddleware } from "../auth/middleware.js";
import { NotificationError } from "./errors.js";
import { createNotificationService } from "./service.js";

function assertOutletId(outletId) {
  if (!outletId || outletId.length > 64) {
    throw new NotificationError("VALIDATION_ERROR", 400, "Outlet tidak valid.");
  }
}

async function requireMembership(prisma, userId, outletId) {
  const membership = await prisma.outletMembership.findUnique({
    where: { userId_outletId: { userId, outletId } },
    include: { outlet: { select: { isActive: true } } },
  });
  if (!membership || !membership.outlet?.isActive) {
    throw new NotificationError(
      "FORBIDDEN",
      403,
      "Akses ke notifikasi outlet ini tidak diizinkan.",
    );
  }
  return membership.role;
}

export function createNotificationRoutes({
  prisma,
  accessTokenSecret,
  now = () => new Date(),
  authenticationMiddleware,
}) {
  const routes = new Hono();
  const authenticate =
    authenticationMiddleware ??
    createAuthenticationMiddleware({ prisma, accessTokenSecret, now });
  const service = createNotificationService({ prisma });

  routes.get("/:outletId/notifications", authenticate, async (c) => {
    const outletId = c.req.param("outletId");
    assertOutletId(outletId);
    const auth = c.get("auth");
    const role = await requireMembership(prisma, auth.userId, outletId);

    const data = await service.listNotifications({
      outletId,
      userId: auth.userId,
      role,
      generatedAt: now(),
    });

    return c.json({ success: true, data });
  });

  return routes;
}
