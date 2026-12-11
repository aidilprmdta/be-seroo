import { randomBytes } from "node:crypto";
import { Hono } from "hono";
import { z } from "zod";
import { createAuthenticationMiddleware } from "../auth/middleware.js";
import { hashPassword } from "../auth/password.js";
import { AdminAccountError } from "./errors.js";
import { writeAuditLog } from "../audit/service.js";

const accountSelect = {
  id: true,
  name: true,
  email: true,
  isActive: true,
  memberships: {
    select: {
      role: true,
      outlet: {
        select: {
          id: true,
          name: true,
          code: true,
          isActive: true,
        },
      },
    },
  },
};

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
const passwordResetRoles = ["OWNER_MITRA", "MANAGER", "CREW"];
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

function toAccountDto(user) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    isActive: user.isActive,
    memberships: (user.memberships ?? []).map((membership) => ({
      role: membership.role,
      outlet: {
        id: membership.outlet.id,
        name: membership.outlet.name,
        code: membership.outlet.code,
        isActive: membership.outlet.isActive,
      },
    })),
  };
}

async function requireAdminPusat(prisma, userId) {
  const membership = await prisma.outletMembership.findFirst({
    where: { userId, role: "ADMIN_PUSAT" },
    select: { id: true },
  });
  if (!membership) {
    throw new AdminAccountError(
      "FORBIDDEN",
      403,
      "Hanya Admin Pusat yang dapat mengelola akun.",
    );
  }
}

function assertPasswordResetTarget(account) {
  const roles = (account.memberships ?? []).map((membership) => membership.role);
  if (
    roles.length === 0 ||
    roles.some((role) => !passwordResetRoles.includes(role))
  ) {
    throw new AdminAccountError(
      "PASSWORD_RESET_NOT_ALLOWED",
      403,
      "Reset password hanya tersedia untuk Owner Mitra, Manager, atau Crew.",
    );
  }
}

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

  routes.get("/accounts", authenticate, async (c) => {
    const auth = c.get("auth");
    await requireAdminPusat(prisma, auth.userId);
    const { page, pageSize } = parseOrThrow(
      accountListQuerySchema,
      c.req.query(),
      "Nomor halaman atau ukuran halaman tidak valid.",
    );
    const [users, total] = await Promise.all([
      prisma.user.findMany({
        select: accountSelect,
        orderBy: [{ name: "asc" }, { id: "asc" }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      prisma.user.count(),
    ]);

    return c.json({
      success: true,
      data: {
        accounts: users.map(toAccountDto),
        page,
        pageSize,
        total,
        hasNextPage: page * pageSize < total,
      },
    });
  });

  routes.get("/outlets", authenticate, async (c) => {
    const auth = c.get("auth");
    await requireAdminPusat(prisma, auth.userId);
    const { includeInactive } = parseOrThrow(
      outletListQuerySchema,
      c.req.query(),
      "Filter outlet tidak valid.",
    );
    const [outlets, memberships] = await Promise.all([
      prisma.outlet.findMany({
        where: includeInactive === "true" ? {} : { isActive: true },
        select: { id: true, name: true, code: true, isActive: true },
        orderBy: { name: "asc" },
      }),
      // Figma 134:1292: KPI Membership per outlet. Dihitung di klien query supaya
      // tidak menambah query agregat pada mock prisma di test.
      prisma.outletMembership.findMany({ select: { outletId: true } }),
    ]);
    const membershipByOutlet = new Map();
    for (const membership of memberships) {
      membershipByOutlet.set(
        membership.outletId,
        (membershipByOutlet.get(membership.outletId) ?? 0) + 1,
      );
    }

    return c.json({
      success: true,
      data: {
        outlets: outlets.map((outlet) => ({
          ...outlet,
          membershipCount: membershipByOutlet.get(outlet.id) ?? 0,
        })),
      },
    });
  });

  routes.post("/accounts", authenticate, async (c) => {
    const auth = c.get("auth");
    await requireAdminPusat(prisma, auth.userId);
    const input = parseOrThrow(
      createAccountSchema,
      await readJson(c),
      "Nama, email, password, role, atau outlet tidak valid.",
    );

    const selectedOutlet = await prisma.outlet.findUnique({
      where: { id: input.outletId },
      select: { id: true, isActive: true },
    });
    if (!selectedOutlet) {
      throw new AdminAccountError("NOT_FOUND", 404, "Outlet tidak ditemukan.");
    }
    if (!selectedOutlet.isActive) {
      throw new AdminAccountError(
        "OUTLET_INACTIVE",
        409,
        "Akun hanya dapat ditetapkan ke outlet aktif.",
      );
    }

    const passwordHash = await hashPasswordFn(input.password);
    let account;
    try {
      account = await prisma.$transaction(async (tx) => {
        const outlet = await tx.outlet.findUnique({
          where: { id: input.outletId },
          select: { id: true, isActive: true },
        });
        if (!outlet) {
          throw new AdminAccountError("NOT_FOUND", 404, "Outlet tidak ditemukan.");
        }
        if (!outlet.isActive) {
          throw new AdminAccountError(
            "OUTLET_INACTIVE",
            409,
            "Akun hanya dapat ditetapkan ke outlet aktif.",
          );
        }
        return tx.user.create({
          data: {
            name: input.name,
            email: input.email,
            passwordHash,
            isActive: true,
            memberships: {
              create: {
                role: input.role,
                outlet: { connect: { id: input.outletId } },
              },
            },
          },
          select: accountSelect,
        });
      });
    } catch (error) {
      if (error?.code === "P2002") {
        throw new AdminAccountError(
          "EMAIL_ALREADY_EXISTS",
          409,
          "Email sudah digunakan oleh akun lain.",
        );
      }
      throw error;
    }

    await writeAuditLog(prisma, {
      actorUserId: auth.userId,
      sessionId: auth.sessionId,
      outletId: input.outletId,
      action: "ACCOUNT_CREATED",
      resourceType: "User",
      resourceId: account.id,
      metadata: { role: input.role, email: input.email },
    });

    return c.json({ success: true, data: { account: toAccountDto(account) } }, 201);
  });

  routes.patch("/accounts/:userId", authenticate, async (c) => {
    const auth = c.get("auth");
    await requireAdminPusat(prisma, auth.userId);
    const userId = c.req.param("userId");
    if (!userId || userId.length > 64) {
      throw new AdminAccountError("VALIDATION_ERROR", 400, "ID akun tidak valid.");
    }

    const input = parseOrThrow(
      updateAccountSchema,
      await readJson(c),
      "Data perubahan akun tidak valid.",
    );

    const currentAccount = await prisma.user.findUnique({
      where: { id: userId },
      select: accountSelect,
    });
    if (!currentAccount) {
      throw new AdminAccountError("NOT_FOUND", 404, "Akun tidak ditemukan.");
    }

    const isTargetAdmin = currentAccount.memberships.some(
      (membership) => membership.role === "ADMIN_PUSAT",
    );
    if (isTargetAdmin && input.memberships !== undefined) {
      throw new AdminAccountError(
        "ADMIN_ACCOUNT_PROTECTED",
        403,
        "Akses outlet akun Admin Pusat tidak dapat diubah dari manajemen akun.",
      );
    }

    if (input.memberships !== undefined) {
      const outletIds = input.memberships.map((m) => m.outletId);
      if (new Set(outletIds).size !== outletIds.length) {
        throw new AdminAccountError(
          "VALIDATION_ERROR",
          400,
          "Outlet tidak boleh duplikat pada satu akun.",
        );
      }

      const foundOutlets = await prisma.outlet.findMany({
        where: { id: { in: outletIds } },
        select: { id: true, isActive: true },
      });
      const outletMap = new Map(foundOutlets.map((o) => [o.id, o]));
      for (const m of input.memberships) {
        const outlet = outletMap.get(m.outletId);
        if (!outlet) {
          throw new AdminAccountError("NOT_FOUND", 404, "Outlet tidak ditemukan.");
        }
        if (!outlet.isActive) {
          throw new AdminAccountError(
            "OUTLET_INACTIVE",
            409,
            "Akun hanya dapat ditetapkan ke outlet aktif.",
          );
        }
      }
    }

    let updatedAccount;
    try {
      updatedAccount = await prisma.$transaction(async (tx) => {
        if (input.name !== undefined || input.email !== undefined) {
          await tx.user.update({
            where: { id: userId },
            data: {
              ...(input.name !== undefined ? { name: input.name } : {}),
              ...(input.email !== undefined ? { email: input.email } : {}),
            },
          });
        }

        if (input.memberships !== undefined) {
          await tx.outletMembership.deleteMany({
            where: { userId },
          });
          await tx.outletMembership.createMany({
            data: input.memberships.map((m) => ({
              userId,
              outletId: m.outletId,
              role: m.role,
            })),
          });
        }

        return tx.user.findUnique({
          where: { id: userId },
          select: accountSelect,
        });
      });
    } catch (error) {
      if (error?.code === "P2002") {
        throw new AdminAccountError(
          "EMAIL_ALREADY_EXISTS",
          409,
          "Email sudah digunakan oleh akun lain.",
        );
      }
      throw error;
    }

    await writeAuditLog(prisma, {
      actorUserId: auth.userId,
      sessionId: auth.sessionId,
      action: "ACCOUNT_UPDATED",
      resourceType: "User",
      resourceId: userId,
      metadata: {
        updatedName: input.name !== undefined,
        updatedEmail: input.email !== undefined,
        membershipCount: input.memberships?.length,
      },
    });

    return c.json({
      success: true,
      data: { account: toAccountDto(updatedAccount) },
    });
  });

  routes.patch("/accounts/:userId/status", authenticate, async (c) => {
    const auth = c.get("auth");
    await requireAdminPusat(prisma, auth.userId);
    const userId = c.req.param("userId");
    if (!userId || userId.length > 64) {
      throw new AdminAccountError("VALIDATION_ERROR", 400, "ID akun tidak valid.");
    }
    const { isActive } = parseOrThrow(
      accountStatusSchema,
      await readJson(c),
      "Status akun tidak valid.",
    );

    if (!isActive && userId === auth.userId) {
      throw new AdminAccountError(
        "SELF_DEACTIVATION_NOT_ALLOWED",
        409,
        "Admin Pusat tidak dapat menonaktifkan akunnya sendiri.",
      );
    }

    const currentAccount = await prisma.user.findUnique({
      where: { id: userId },
      select: accountSelect,
    });
    if (!currentAccount) {
      throw new AdminAccountError("NOT_FOUND", 404, "Akun tidak ditemukan.");
    }
    if (
      !isActive &&
      currentAccount.memberships.some(
        (membership) => membership.role === "ADMIN_PUSAT",
      )
    ) {
      throw new AdminAccountError(
        "ADMIN_ACCOUNT_PROTECTED",
        403,
        "Akun Admin Pusat tidak dapat dinonaktifkan melalui manajemen akun.",
      );
    }

    const account = await prisma.$transaction(async (tx) => {
      const current = await tx.user.findUnique({
        where: { id: userId },
        select: accountSelect,
      });
      if (!current) {
        throw new AdminAccountError("NOT_FOUND", 404, "Akun tidak ditemukan.");
      }
      if (
        !isActive &&
        current.memberships.some(
          (membership) => membership.role === "ADMIN_PUSAT",
        )
      ) {
        throw new AdminAccountError(
          "ADMIN_ACCOUNT_PROTECTED",
          403,
          "Akun Admin Pusat tidak dapat dinonaktifkan melalui manajemen akun.",
        );
      }
      if (current.isActive === isActive) {
        return current;
      }

      const updated = await tx.user.update({
        where: { id: userId },
        data: { isActive },
        select: accountSelect,
      });
      if (!isActive) {
        await tx.authSession.updateMany({
          where: { userId, revokedAt: null },
          data: { revokedAt: now() },
        });
      }
      return updated;
    });

    await writeAuditLog(prisma, {
      actorUserId: auth.userId,
      sessionId: auth.sessionId,
      // Event status akun tidak punya konteks outlet eksplisit; jangan menebak
      // dari urutan membership agar audit Manager tidak salah atribusi.
      outletId: null,
      action: isActive ? "ACCOUNT_ACTIVATED" : "ACCOUNT_DEACTIVATED",
      resourceType: "User",
      resourceId: userId,
      metadata: { isActive },
    });

    return c.json({ success: true, data: { account: toAccountDto(account) } });
  });

  routes.post("/accounts/:userId/reset-password", authenticate, async (c) => {
    const auth = c.get("auth");
    await requireAdminPusat(prisma, auth.userId);
    const userId = c.req.param("userId");
    if (!userId || userId.length > 64) {
      throw new AdminAccountError("VALIDATION_ERROR", 400, "ID akun tidak valid.");
    }
    const { reason } = parseOrThrow(
      passwordResetSchema,
      await readJson(c),
      "Alasan reset password wajib diisi (4-500 karakter).",
    );
    if (userId === auth.userId) {
      throw new AdminAccountError(
        "SELF_PASSWORD_RESET_NOT_ALLOWED",
        409,
        "Gunakan fitur perubahan password pada Profil untuk akun sendiri.",
      );
    }

    const currentAccount = await prisma.user.findUnique({
      where: { id: userId },
      select: accountSelect,
    });
    if (!currentAccount) {
      throw new AdminAccountError("NOT_FOUND", 404, "Akun tidak ditemukan.");
    }
    assertPasswordResetTarget(currentAccount);

    const temporaryPassword = randomBytes(18).toString("base64url");
    const passwordHash = await hashPasswordFn(temporaryPassword);
    const resetAt = now();

    await prisma.$transaction(async (tx) => {
      await requireAdminPusat(tx, auth.userId);
      const current = await tx.user.findUnique({
        where: { id: userId },
        select: accountSelect,
      });
      if (!current) {
        throw new AdminAccountError("NOT_FOUND", 404, "Akun tidak ditemukan.");
      }
      assertPasswordResetTarget(current);

      const sessions = await tx.authSession.findMany({
        where: { userId },
        select: { id: true },
      });
      const sessionIds = sessions.map((session) => session.id);

      await tx.user.update({
        where: { id: userId },
        data: { passwordHash, mustChangePassword: true },
      });
      await tx.authSession.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: resetAt },
      });
      if (sessionIds.length > 0) {
        await tx.refreshToken.updateMany({
          where: { sessionId: { in: sessionIds }, revokedAt: null },
          data: { revokedAt: resetAt },
        });
      }
      await tx.userPasswordAudit.create({
        data: {
          actorUserId: auth.userId,
          targetUserId: userId,
          activity: "ADMIN_RESET",
          createdAt: resetAt,
        },
      });
    });

    await writeAuditLog(prisma, {
      actorUserId: auth.userId,
      sessionId: auth.sessionId,
      // Reset password bersifat akun, bukan outlet; outletId sengaja null.
      outletId: null,
      action: "PASSWORD_RESET",
      resourceType: "User",
      resourceId: userId,
      metadata: { mustChangePassword: true, reason },
    });

    return c.json({
      success: true,
      data: {
        userId,
        temporaryPassword,
        mustChangePassword: true,
      },
    });
  });

  return routes;
}
