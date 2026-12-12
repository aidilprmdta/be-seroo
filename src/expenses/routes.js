import { Hono } from "hono";
import { z } from "zod";
import { createAuthenticationMiddleware } from "../auth/middleware.js";
import { ExpenseError } from "./errors.js";
import { createExpenseService } from "./service.js";

const moneyString = z
  .string()
  .max(13)
  .regex(/^(0|[1-9]\d{0,9})(\.\d{1,2})?$/);

const createExpenseSchema = z
  .object({
    clientTransactionId: z.string().uuid(),
    categoryId: z.string().min(1).max(64),
    amount: moneyString,
    expenseDate: z.string().datetime({ offset: true }),
    description: z.string().trim().max(500).nullable().optional(),
    fundingSource: z
      .enum(["DARI_LACI_KASIR", "TRANSFER_BANK_OWNER"])
      .optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (Number(value.amount) <= 0) {
      context.addIssue({
        code: "custom",
        message: "Nominal pengeluaran harus lebih dari nol.",
        path: ["amount"],
      });
    }
  });

const correctExpenseSchema = z
  .object({
    clientTransactionId: z.string().uuid(),
    categoryId: z.string().min(1).max(64).optional(),
    amount: moneyString.optional(),
    expenseDate: z.string().datetime({ offset: true }).optional(),
    description: z.string().trim().max(500).nullable().optional(),
    reason: z.string().trim().max(500).optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      value.categoryId === undefined &&
      value.amount === undefined &&
      value.expenseDate === undefined &&
      value.description === undefined
    ) {
      context.addIssue({
        code: "custom",
        message: "Setidaknya satu nilai koreksi harus diisi.",
      });
    }
    if (value.amount !== undefined && Number(value.amount) <= 0) {
      context.addIssue({
        code: "custom",
        message: "Nominal pengeluaran harus lebih dari nol.",
        path: ["amount"],
      });
    }
  });

const cancelExpenseSchema = z
  .object({
    clientTransactionId: z.string().uuid(),
    reason: z.string().trim().max(500).optional(),
  })
  .strict();

function readBody(schema, value, message) {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new ExpenseError("VALIDATION_ERROR", 400, message);
  }
  return parsed.data;
}

async function readJson(c) {
  try {
    return await c.req.json();
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new ExpenseError(
        "VALIDATION_ERROR",
        400,
        "Format permintaan tidak valid.",
      );
    }
    throw error;
  }
}

function assertOutletId(outletId) {
  if (!outletId || outletId.length > 64) {
    throw new ExpenseError("VALIDATION_ERROR", 400, "Outlet tidak valid.");
  }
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
    throw new ExpenseError(
      "FORBIDDEN",
      403,
      "Akses ke outlet atau tindakan ini tidak diizinkan.",
    );
  }
  return membership.role;
}

export function createExpenseRoutes({
  prisma,
  accessTokenSecret,
  now = () => new Date(),
}) {
  const routes = new Hono();
  const authenticate = createAuthenticationMiddleware({
    prisma,
    accessTokenSecret,
    now,
  });
  const service = createExpenseService({ prisma, now });

  routes.get("/expense-categories", authenticate, async (c) => {
    const categories = await service.listCategories();
    return c.json({ success: true, data: { categories } });
  });

  routes.get("/outlets/:outletId/expenses", authenticate, async (c) => {
    const outletId = c.req.param("outletId");
    assertOutletId(outletId);
    const auth = c.get("auth");
    await requireMembership(prisma, auth.userId, outletId, [
      "MANAGER",
      "OWNER",
      "OWNER_MITRA",
      "ADMIN_PUSAT",
    ]);

    const expenses = await service.listExpenses({ outletId });
    return c.json({ success: true, data: { outletId, expenses } });
  });

  routes.post("/outlets/:outletId/expenses", authenticate, async (c) => {
    const outletId = c.req.param("outletId");
    assertOutletId(outletId);
    const auth = c.get("auth");
    await requireMembership(prisma, auth.userId, outletId, ["MANAGER"]);
    const payload = readBody(
      createExpenseSchema,
      await readJson(c),
      "Periksa kembali kategori, nominal, dan tanggal pengeluaran.",
    );

    const result = await service.recordExpense({
      outletId,
      userId: auth.userId,
      sessionId: auth.sessionId,
      payload,
    });

    return c.json({ success: true, data: result }, result.replayed ? 200 : 201);
  });

  routes.get(
    "/outlets/:outletId/expenses/:expenseId/audit",
    authenticate,
    async (c) => {
      const outletId = c.req.param("outletId");
      const expenseId = c.req.param("expenseId");
      assertOutletId(outletId);
      const auth = c.get("auth");
      await requireMembership(prisma, auth.userId, outletId, [
        "MANAGER",
        "OWNER",
        "OWNER_MITRA",
        "ADMIN_PUSAT",
      ]);

      const audits = await service.getAudit({ outletId, expenseId });
      return c.json({ success: true, data: { expenseId, audits } });
    },
  );

  routes.patch(
    "/outlets/:outletId/expenses/:expenseId",
    authenticate,
    async (c) => {
      const outletId = c.req.param("outletId");
      const expenseId = c.req.param("expenseId");
      assertOutletId(outletId);
      const auth = c.get("auth");
      await requireMembership(prisma, auth.userId, outletId, ["MANAGER"]);
      const payload = readBody(
        correctExpenseSchema,
        await readJson(c),
        "Periksa kembali nilai koreksi pengeluaran.",
      );

      const result = await service.correctExpense({
        outletId,
        expenseId,
        userId: auth.userId,
        sessionId: auth.sessionId,
        payload,
      });

      return c.json({ success: true, data: result });
    },
  );

  routes.post(
    "/outlets/:outletId/expenses/:expenseId/cancel",
    authenticate,
    async (c) => {
      const outletId = c.req.param("outletId");
      const expenseId = c.req.param("expenseId");
      assertOutletId(outletId);
      const auth = c.get("auth");
      await requireMembership(prisma, auth.userId, outletId, ["MANAGER"]);
      const payload = readBody(
        cancelExpenseSchema,
        await readJson(c),
        "Periksa kembali data pembatalan pengeluaran.",
      );

      const result = await service.cancelExpense({
        outletId,
        expenseId,
        userId: auth.userId,
        sessionId: auth.sessionId,
        payload,
      });

      return c.json({ success: true, data: result });
    },
  );

  return routes;
}

