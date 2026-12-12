import { randomBytes } from "node:crypto";
import { BaseService } from "../core/BaseService.js";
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

const passwordResetRoles = ["OWNER_MITRA", "MANAGER", "CREW"];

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

/**
 * Admin Pusat account management service (accounts, outlet assignments, status, reset).
 */
export class AccountService extends BaseService {
  #now;
  #hashPasswordFn;

  constructor({ prisma, now = () => new Date(), hashPasswordFn = hashPassword }) {
    super(prisma);
    this.#now = now;
    this.#hashPasswordFn = hashPasswordFn;
  }

  async assertAdmin(userId) {
    // Route-level pre-check keeps 403-before-validation order; method-level
    // checks below remain defense in depth.
    await this.#requireAdminPusat(this.prisma, userId);
  }

  async #requireAdminPusat(client, userId) {
    const membership = await client.outletMembership.findFirst({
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

  #assertPasswordResetTarget(account) {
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

  async listAccounts({ userId, page, pageSize }) {
    await this.#requireAdminPusat(this.prisma, userId);

    const [users, total] = await Promise.all([
      this.prisma.user.findMany({
        select: accountSelect,
        orderBy: [{ name: "asc" }, { id: "asc" }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.prisma.user.count(),
    ]);

    return {
      accounts: users.map(toAccountDto),
      page,
      pageSize,
      total,
      hasNextPage: page * pageSize < total,
    };
  }

  async listOutlets({ userId, includeInactive }) {
    await this.#requireAdminPusat(this.prisma, userId);

    const [outlets, memberships] = await Promise.all([
      this.prisma.outlet.findMany({
        where: includeInactive === "true" ? {} : { isActive: true },
        select: { id: true, name: true, code: true, isActive: true },
        orderBy: { name: "asc" },
      }),
      // Figma 134:1292: KPI Membership per outlet. Dihitung di klien query supaya
      // tidak menambah query agregat pada mock prisma di test.
      this.prisma.outletMembership.findMany({ select: { outletId: true } }),
    ]);

    const membershipByOutlet = new Map();
    for (const membership of memberships) {
      membershipByOutlet.set(
        membership.outletId,
        (membershipByOutlet.get(membership.outletId) ?? 0) + 1,
      );
    }

    return outlets.map((outlet) => ({
      ...outlet,
      membershipCount: membershipByOutlet.get(outlet.id) ?? 0,
    }));
  }

  async createAccount({ actorUserId, sessionId, input }) {
    await this.#requireAdminPusat(this.prisma, actorUserId);

    const selectedOutlet = await this.prisma.outlet.findUnique({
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

    const passwordHash = await this.#hashPasswordFn(input.password);
    let account;
    try {
      account = await this.prisma.$transaction(async (tx) => {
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

    await writeAuditLog(this.prisma, {
      actorUserId,
      sessionId,
      outletId: input.outletId,
      action: "ACCOUNT_CREATED",
      resourceType: "User",
      resourceId: account.id,
      metadata: { role: input.role, email: input.email },
    });

    return toAccountDto(account);
  }

  async updateAccount({ actorUserId, sessionId, userId, input }) {
    await this.#requireAdminPusat(this.prisma, actorUserId);

    const currentAccount = await this.prisma.user.findUnique({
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
      const outletIds = input.memberships.map((membership) => membership.outletId);
      if (new Set(outletIds).size !== outletIds.length) {
        throw new AdminAccountError(
          "VALIDATION_ERROR",
          400,
          "Outlet tidak boleh duplikat pada satu akun.",
        );
      }

      const foundOutlets = await this.prisma.outlet.findMany({
        where: { id: { in: outletIds } },
        select: { id: true, isActive: true },
      });
      const outletMap = new Map(foundOutlets.map((outlet) => [outlet.id, outlet]));
      for (const membership of input.memberships) {
        const outlet = outletMap.get(membership.outletId);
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
      updatedAccount = await this.prisma.$transaction(async (tx) => {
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
            data: input.memberships.map((membership) => ({
              userId,
              outletId: membership.outletId,
              role: membership.role,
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

    await writeAuditLog(this.prisma, {
      actorUserId,
      sessionId,
      action: "ACCOUNT_UPDATED",
      resourceType: "User",
      resourceId: userId,
      metadata: {
        updatedName: input.name !== undefined,
        updatedEmail: input.email !== undefined,
        membershipCount: input.memberships?.length,
      },
    });

    return toAccountDto(updatedAccount);
  }

  async setStatus({ actorUserId, sessionId, userId, isActive }) {
    await this.#requireAdminPusat(this.prisma, actorUserId);

    if (!isActive && userId === actorUserId) {
      throw new AdminAccountError(
        "SELF_DEACTIVATION_NOT_ALLOWED",
        409,
        "Admin Pusat tidak dapat menonaktifkan akunnya sendiri.",
      );
    }

    const currentAccount = await this.prisma.user.findUnique({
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

    const account = await this.prisma.$transaction(async (tx) => {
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
          data: { revokedAt: this.#now() },
        });
      }
      return updated;
    });

    await writeAuditLog(this.prisma, {
      actorUserId,
      sessionId,
      // Event status akun tidak punya konteks outlet eksplisit; jangan menebak
      // dari urutan membership agar audit Manager tidak salah atribusi.
      outletId: null,
      action: isActive ? "ACCOUNT_ACTIVATED" : "ACCOUNT_DEACTIVATED",
      resourceType: "User",
      resourceId: userId,
      metadata: { isActive },
    });

    return toAccountDto(account);
  }

  async resetPassword({ actorUserId, sessionId, userId, reason }) {
    await this.#requireAdminPusat(this.prisma, actorUserId);

    if (userId === actorUserId) {
      throw new AdminAccountError(
        "SELF_PASSWORD_RESET_NOT_ALLOWED",
        409,
        "Gunakan fitur perubahan password pada Profil untuk akun sendiri.",
      );
    }

    const currentAccount = await this.prisma.user.findUnique({
      where: { id: userId },
      select: accountSelect,
    });
    if (!currentAccount) {
      throw new AdminAccountError("NOT_FOUND", 404, "Akun tidak ditemukan.");
    }
    this.#assertPasswordResetTarget(currentAccount);

    const temporaryPassword = randomBytes(18).toString("base64url");
    const passwordHash = await this.#hashPasswordFn(temporaryPassword);
    const resetAt = this.#now();

    await this.prisma.$transaction(async (tx) => {
      await this.#requireAdminPusat(tx, actorUserId);
      const current = await tx.user.findUnique({
        where: { id: userId },
        select: accountSelect,
      });
      if (!current) {
        throw new AdminAccountError("NOT_FOUND", 404, "Akun tidak ditemukan.");
      }
      this.#assertPasswordResetTarget(current);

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
          actorUserId,
          targetUserId: userId,
          activity: "ADMIN_RESET",
          createdAt: resetAt,
        },
      });
    });

    await writeAuditLog(this.prisma, {
      actorUserId,
      sessionId,
      // Reset password bersifat akun, bukan outlet; outletId sengaja null.
      outletId: null,
      action: "PASSWORD_RESET",
      resourceType: "User",
      resourceId: userId,
      metadata: { mustChangePassword: true, reason },
    });

    return {
      userId,
      temporaryPassword,
      mustChangePassword: true,
    };
  }
}

export function createAccountService(deps) {
  return new AccountService(deps);
}


