import { Hono } from "hono";
import { createAuthenticationMiddleware } from "../auth/middleware.js";
import { OutletAccessError } from "./accessErrors.js";
import { createOutletService } from "./service.js";

function assertOutletId(outletId) {
  if (!outletId || outletId.length > 64) {
    throw new OutletAccessError("VALIDATION_ERROR", 400, "Outlet tidak valid.");
  }
}

async function readJson(c) {
  try {
    return await c.req.json();
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new OutletAccessError("VALIDATION_ERROR", 400, "Format JSON tidak valid.");
    }
    throw error;
  }
}

export function createOutletAccessRoutes({
  prisma,
  accessTokenSecret,
  now = () => new Date(),
  authenticationMiddleware,
}) {
  const routes = new Hono();
  const authenticate =
    authenticationMiddleware ??
    createAuthenticationMiddleware({ prisma, accessTokenSecret, now });
  const service = createOutletService({ prisma });

  // List outlets available to the authenticated user.
  routes.get("/", authenticate, async (c) => {
    const { userId } = c.get("auth");
    const outlets = await service.listOutlets({ userId });
    return c.json({ success: true, data: { outlets } });
  });

  // Get one outlet only when it is inside the authenticated user's scope.
  routes.get("/:outletId", authenticate, async (c) => {
    const outletId = c.req.param("outletId");
    assertOutletId(outletId);
    const { userId } = c.get("auth");

    const outlet = await service.getOutlet({ userId, outletId });
    return c.json({ success: true, data: { outlet } });
  });

  // List members of outlet
  routes.get("/:outletId/members", authenticate, async (c) => {
    const outletId = c.req.param("outletId");
    assertOutletId(outletId);
    const { userId } = c.get("auth");

    const members = await service.listMembers({ userId, outletId });
    return c.json({ success: true, data: { outletId, members } });
  });

  // Assign user to outlet
  routes.post("/:outletId/members", authenticate, async (c) => {
    const outletId = c.req.param("outletId");
    assertOutletId(outletId);
    const { userId } = c.get("auth");
    const body = await readJson(c);

    const membership = await service.assignMember({ userId, outletId, body });
    return c.json({ success: true, data: { membership } }, 201);
  });

  // Revoke user membership from outlet
  routes.delete("/:outletId/members/:userId", authenticate, async (c) => {
    const outletId = c.req.param("outletId");
    const targetUserId = c.req.param("userId");
    assertOutletId(outletId);
    const { userId } = c.get("auth");

    const result = await service.revokeMember({ userId, outletId, targetUserId });
    return c.json({ success: true, data: result });
  });

  return routes;
}
