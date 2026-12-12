import { Hono } from "hono";
import { z } from "zod";
import { createAuthenticationMiddleware } from "../auth/middleware.js";
import { hashPassword } from "../auth/password.js";
import { AdminAccountError } from "./errors.js";
import { createAccountService } from "./service.js";

const createAccountSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    email: z.string().trim().toLowerCase().email().max(254),
    password: z.string().min(12).max(128),
    role: z.enum(["OWNER_MITRA", "MANAGER", "CREW"]),
    outletId: z.string().trim().min(1).max(64),
  })
  .strict();

const outletListQuerySchema = z.object({
  includeInactive: z.enum(["true", "false"]).optional(),
}).strict();

const accountStatusSchema = z.object({ isActive: z.boolean() }).strict();
const membershipItemSchema = z
  .object({
    outletId: z.string().trim().min(1).max(64),
    role: z.enum(["OWNER_MITRA", "MANAGER", "CREW"]),
  })
  .strict();

const updateAccountSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    email: z.string().trim().toLowerCase().email().max(254).optional(),
    memberships: z.array(membershipItemSchema).min(1).max(50).optional(),
  })
  .strict()
  .refine(
    (data) =>
      data.name !== undefined ||
      data.email !== undefined ||
      data.memberships !== undefined,
  );

// Figma 80:163: reset password wajib menyertakan alasan, tercatat di audit log.
const passwordResetSchema = z
  .object({
    reason: z.string().trim().min(4, "Alasan minimal 4 karakter").max(500),
  })
  .strict();

const accountListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(10000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
});

async function readJson(c) {
  try {
    const raw = await c.req.json();
    if (typeof raw === "string") {
      try {
        return JSON.parse(raw);
      } catch {
        return raw;
      }
    }
    return raw;
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new AdminAccountError(
        "VALIDATION_ERROR",
        400,
        "Format permintaan JSON tidak valid.",
      );
    }
    throw error;
  }
}

function parseOrThrow(schema, value, message) {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new AdminAccountError("VALIDATION_ERROR", 400, message);
  }
  return result.data;
}

export function createAdminAccountRoutes({
  prisma,
  accessTokenSecret,
  now = () => new Date(),
  hashPasswordFn = hashPassword,
  authenticationMiddleware,
}) {
  const routes = new Hono();
  const authenticate =
    authenticationMiddleware ??
    createAuthenticationMiddleware({ prisma, accessTokenSecret, now });
  const service = createAccountService({ prisma, now, hashPasswordFn });

  routes.get("/accounts", authenticate, async (c) => {
    const auth = c.get("auth");

    await service.assertAdmin(auth.userId);
    const { page, pageSize } = parseOrThrow(
      accountListQuerySchema,
      c.req.query(),
      "Nomor halaman atau ukuran halaman tidak valid.",
    );

    const data = await service.listAccounts({ userId: auth.userId, page, pageSize });
    return c.json({ success: true, data });
  });

  routes.get("/outlets", authenticate, async (c) => {
    const auth = c.get("auth");

    await service.assertAdmin(auth.userId);
    const { includeInactive } = parseOrThrow(
      outletListQuerySchema,
      c.req.query(),
      "Filter outlet tidak valid.",
    );

    const outlets = await service.listOutlets({ userId: auth.userId, includeInactive });
    return c.json({ success: true, data: { outlets } });
  });

  routes.post("/accounts", authenticate, async (c) => {
    const auth = c.get("auth");

    await service.assertAdmin(auth.userId);
    const input = parseOrThrow(
      createAccountSchema,
      await readJson(c),
      "Nama, email, password, role, atau outlet tidak valid.",
    );

    const account = await service.createAccount({
      actorUserId: auth.userId,
      sessionId: auth.sessionId,
      input,
    });

    return c.json({ success: true, data: { account } }, 201);
  });

  routes.patch("/accounts/:userId", authenticate, async (c) => {
    const auth = c.get("auth");

    await service.assertAdmin(auth.userId);
    const userId = c.req.param("userId");
    if (!userId || userId.length > 64) {
      throw new AdminAccountError("VALIDATION_ERROR", 400, "ID akun tidak valid.");
    }

    const input = parseOrThrow(
      updateAccountSchema,
      await readJson(c),
      "Data perubahan akun tidak valid.",
    );

    const account = await service.updateAccount({
      actorUserId: auth.userId,
      sessionId: auth.sessionId,
      userId,
      input,
    });

    return c.json({ success: true, data: { account } });
  });

  routes.patch("/accounts/:userId/status", authenticate, async (c) => {
    const auth = c.get("auth");

    await service.assertAdmin(auth.userId);
    const userId = c.req.param("userId");
    if (!userId || userId.length > 64) {
      throw new AdminAccountError("VALIDATION_ERROR", 400, "ID akun tidak valid.");
    }
    const { isActive } = parseOrThrow(
      accountStatusSchema,
      await readJson(c),
      "Status akun tidak valid.",
    );

    const account = await service.setStatus({
      actorUserId: auth.userId,
      sessionId: auth.sessionId,
      userId,
      isActive,
    });

    return c.json({ success: true, data: { account } });
  });

  routes.post("/accounts/:userId/reset-password", authenticate, async (c) => {
    const auth = c.get("auth");

    await service.assertAdmin(auth.userId);
    const userId = c.req.param("userId");
    if (!userId || userId.length > 64) {
      throw new AdminAccountError("VALIDATION_ERROR", 400, "ID akun tidak valid.");
    }
    const { reason } = parseOrThrow(
      passwordResetSchema,
      await readJson(c),
      "Alasan reset password wajib diisi (4-500 karakter).",
    );

    const data = await service.resetPassword({
      actorUserId: auth.userId,
      sessionId: auth.sessionId,
      userId,
      reason,
    });

    return c.json({ success: true, data });
  });

  return routes;
}
