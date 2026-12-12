import { Hono } from "hono";
import { z } from "zod";
import { createAuthenticationMiddleware } from "../auth/middleware.js";
import { PosError } from "./errors.js";
import { createShiftHandoverService } from "./service.js";

const handoverSchema = z
  .object({
    currentOutlet: z.string().min(1).max(64),
    nextOutlet: z.string().min(1).max(64),
    crewUserId: z.string().min(1).max(64).optional(),
    crewName: z.string().min(1).max(128).optional(),
    handoverAt: z.string().datetime().optional(),
    summary: z.string().trim().max(500).optional(),
    cashHandover: z.string().trim().max(200).optional(),
    checklistAgenda: z.string().trim().max(500).optional(),
    checklistService: z.string().trim().max(500).optional(),
    notes: z.string().max(500).optional(),
  })
  .strict();

const acceptRejectSchema = z
  .object({
    status: z.enum(["ACCEPTED", "REJECTED"]),
    notes: z.string().max(500).optional(),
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

function parseBody(schema, value) {
  try {
    return schema.parse(value);
  } catch (err) {
    if (err instanceof z.ZodError) throw new PosError("VALIDATION_ERROR", 400, err.issues[0].message);
    throw err;
  }
}

export function createShiftHandoverRoutes({
  prisma,
  accessTokenSecret,
}) {
  const routes = new Hono();
  const authenticate = createAuthenticationMiddleware({ prisma, accessTokenSecret });
  const service = createShiftHandoverService({ prisma });

  routes.post("/:outletId/request", authenticate, async (c) => {
    const outletId = c.req.param("outletId");
    assertOutletId(outletId);
    const auth = c.get("auth");
    await requireOutletMembership(prisma, auth.userId, outletId, ["CREW", "MANAGER", "OWNER", "OWNER_MITRA"]);

    const body = parseBody(handoverSchema, await c.req.json());
    const result = await service.requestHandover({ outletId, userId: auth.userId, body });

    return c.json({ success: true, data: { handover: result.handover } }, result.created ? 201 : 200);
  });

  routes.get("/:outletId/requests", authenticate, async (c) => {
    const outletId = c.req.param("outletId");
    assertOutletId(outletId);
    const auth = c.get("auth");
    await requireOutletMembership(prisma, auth.userId, outletId);

    const handovers = await service.listHandovers({
      outletId,
      status: c.req.query("status"),
    });

    return c.json({ success: true, data: { handovers } });
  });

  routes.get("/:outletId/requests/:handoverId", authenticate, async (c) => {
    const outletId = c.req.param("outletId");
    const handoverId = c.req.param("handoverId");
    assertOutletId(outletId);
    const auth = c.get("auth");
    await requireOutletMembership(prisma, auth.userId, outletId);

    const handover = await service.getHandover({ outletId, handoverId });
    return c.json({ success: true, data: { handover } });
  });

  routes.patch("/:outletId/requests/:handoverId", authenticate, async (c) => {
    const outletId = c.req.param("outletId");
    const handoverId = c.req.param("handoverId");
    assertOutletId(outletId);
    const auth = c.get("auth");
    await requireOutletMembership(prisma, auth.userId, outletId, ["MANAGER", "OWNER", "OWNER_MITRA"]);

    const body = parseBody(acceptRejectSchema, await c.req.json());
    const handover = await service.decideHandover({
      outletId,
      handoverId,
      status: body.status,
      notes: body.notes,
    });

    return c.json({ success: true, data: { handover } });
  });

  return routes;
}
