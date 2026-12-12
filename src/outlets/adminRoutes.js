// Admin outlet management — hanya Admin Pusat boleh membuat/mengubah outlet.
import { Hono } from "hono";
import { z } from "zod";
import { createAuthenticationMiddleware } from "../auth/middleware.js";
import { OutletAdminError, createOutletService } from "./service.js";

export { OutletAdminError };

const createOutletSchema = z.object({
  code: z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/, "Kode hanya huruf, angka, -, _"),
  name: z.string().trim().min(1).max(120),
  address: z.string().trim().max(255).optional().nullable(),
  isActive: z.boolean().optional(),
});

const updateOutletSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  address: z.string().trim().max(255).optional().nullable(),
  isActive: z.boolean().optional(),
});

async function readJson(c) {
  try {
    return await c.req.json();
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new OutletAdminError("VALIDATION_ERROR", 400, "Format permintaan JSON tidak valid.");
    }
    throw error;
  }
}

export function createOutletAdminRoutes({
  prisma,
  accessTokenSecret,
  now = () => new Date(),
  authenticationMiddleware,
}) {
  const routes = new Hono();
  const authenticate = authenticationMiddleware ?? createAuthenticationMiddleware({
    prisma,
    accessTokenSecret,
    now,
  });
  const service = createOutletService({ prisma });

  routes.post("/outlets", authenticate, async (c) => {
    const auth = c.get("auth");
    const input = createOutletSchema.parse(await readJson(c));

    const outlet = await service.createOutlet({
      userId: auth.userId,
      sessionId: auth.sessionId,
      input,
    });

    return c.json({ success: true, data: { outlet } }, 201);
  });

  routes.patch("/outlets/:outletId", authenticate, async (c) => {
    const auth = c.get("auth");
    const input = updateOutletSchema.parse(await readJson(c));
    const outletId = c.req.param("outletId");

    const outlet = await service.updateOutlet({
      userId: auth.userId,
      sessionId: auth.sessionId,
      outletId,
      input,
    });

    return c.json({ success: true, data: { outlet } });
  });

  return routes;
}
