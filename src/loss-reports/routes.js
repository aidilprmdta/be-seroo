import { Hono } from "hono";
import { z } from "zod";
import { createAuthenticationMiddleware } from "../auth/middleware.js";
import { LossReportError } from "./errors.js";
import { createLossReportService } from "./service.js";

const DECIMAL = z
  .string()
  .max(13)
  .regex(/^(0|[1-9]\d{0,8})(\.\d{1,3})?$/);

const createLossReportSchema = z
  .object({
    inventoryItemId: z.string().min(1).max(64),
    quantity: DECIMAL,
    reason: z.string().trim().min(1).max(200),
    description: z.string().trim().max(500).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (Number(value.quantity) <= 0) {
      ctx.addIssue({
        code: "custom",
        message: "Jumlah kehilangan harus lebih dari nol.",
        path: ["quantity"],
      });
    }
  });

const reviewLossReportSchema = z
  .object({
    status: z.enum(["CONFIRMED", "REJECTED"]),
    reviewNote: z.string().trim().max(500).optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.status === "REJECTED") {
      if (!val.reviewNote || val.reviewNote.trim().length === 0) {
        ctx.addIssue({
          code: "custom",
          message: "Catatan penolakan (reviewNote) wajib diisi.",
          path: ["reviewNote"],
        });
      }
    }
  });

function assertOutletId(outletId) {
  if (!outletId || outletId.length > 64) {
    throw new LossReportError("VALIDATION_ERROR", 400, "Outlet tidak valid.");
  }
}

async function readJson(c) {
  try {
    return await c.req.json();
  } catch (err) {
    if (err instanceof SyntaxError) {
      throw new LossReportError("VALIDATION_ERROR", 400, "Format permintaan tidak valid.");
    }
    throw err;
  }
}

function parseBody(schema, value, message) {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new LossReportError("VALIDATION_ERROR", 400, message);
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
    throw new LossReportError(
      "FORBIDDEN",
      403,
      "Akses ke outlet atau tindakan ini tidak diizinkan.",
    );
  }
  return membership.role;
}

export function createLossReportRoutes({
  prisma,
  accessTokenSecret,
  now = () => new Date(),
  authenticationMiddleware,
}) {
  const app = new Hono();
  const authenticate =
    authenticationMiddleware ??
    createAuthenticationMiddleware({ prisma, accessTokenSecret, now });
  const service = createLossReportService({ prisma, now });

  // POST /:outletId/loss-reports — Crew membuat laporan kehilangan
  app.post("/:outletId/loss-reports", authenticate, async (c) => {
    const { userId } = c.get("auth");
    const outletId = c.req.param("outletId");
    assertOutletId(outletId);

    const role = await requireMembership(prisma, userId, outletId, [
      "CREW",
      "MANAGER",
      "OWNER",
    ]);

    const payload = parseBody(
      createLossReportSchema,
      await readJson(c),
      "Data laporan kehilangan tidak valid.",
    );

    const report = await service.createReport({ outletId, userId, role, payload });
    return c.json({ success: true, data: report }, 201);
  });

  // GET /:outletId/loss-reports — Manager & Crew melihat daftar laporan
  app.get("/:outletId/loss-reports", authenticate, async (c) => {
    const { userId } = c.get("auth");
    const outletId = c.req.param("outletId");
    assertOutletId(outletId);

    const role = await requireMembership(prisma, userId, outletId, [
      "CREW",
      "MANAGER",
      "OWNER",
    ]);

    const result = await service.listReports({
      outletId,
      userId,
      role,
      statusFilter: c.req.query("status"),
    });

    return c.json({
      success: true,
      data: result.reports,
      meta: { summary: result.summary },
    });
  });

  // PATCH /:outletId/loss-reports/:reportId/review — Manager mengonfirmasi/menolak
  app.patch(
    "/:outletId/loss-reports/:reportId/review",
    authenticate,
    async (c) => {
      const { userId } = c.get("auth");
      const outletId = c.req.param("outletId");
      const reportId = c.req.param("reportId");
      assertOutletId(outletId);

      await requireMembership(prisma, userId, outletId, ["MANAGER"]);

      const payload = parseBody(
        reviewLossReportSchema,
        await readJson(c),
        "Data review tidak valid.",
      );

      const report = await service.reviewReport({ outletId, userId, reportId, payload });
      return c.json({ success: true, data: report });
    },
  );

  return app;
}
