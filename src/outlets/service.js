import { BaseService } from "../core/BaseService.js";
import { AppError } from "../core/AppError.js";
import { writeAuditLog } from "../audit/service.js";
import { OutletAccessError } from "./accessErrors.js";

export class OutletAdminError extends AppError {}

const protectedMembershipRoles = ["OWNER_MITRA", "OWNER", "ADMIN_PUSAT"];

function outletDto(outlet) {
  return {
    id: outlet.id,
    code: outlet.code,
    name: outlet.name,
    address: outlet.address,
    isActive: outlet.isActive,
    createdAt: outlet.createdAt.toISOString(),
    updatedAt: outlet.updatedAt.toISOString(),
  };
}

function membershipDto(membership) {
  return {
    membershipId: membership.id,
    userId: membership.user.id,
    name: membership.user.name,
    email: membership.user.email,
    role: membership.role,
  };
}

/**
 * Outlet management and outlet access (membership) service.
 */
export class OutletService extends BaseService {
  constructor({ prisma }) {
    super(prisma);
  }

  async #requireOwnerOrAdmin(userId, outletId) {
    // Check if user is ADMIN_PUSAT
    const adminMembership = await this.prisma.outletMembership.findFirst({
      where: { userId, role: "ADMIN_PUSAT" },
    });
    if (adminMembership) {
      return "ADMIN_PUSAT";
    }

    // Check if user is OWNER_MITRA / OWNER of this specific outlet
    const ownerMembership = await this.prisma.outletMembership.findUnique({
      where: {
        userId_outletId: { userId, outletId },
      },
      include: {
        outlet: { select: { isActive: true } },
      },
    });

    if (
      !ownerMembership ||
      !ownerMembership.outlet?.isActive ||
      !["OWNER_MITRA", "OWNER"].includes(ownerMembership.role)
    ) {
      throw new OutletAccessError(
        "FORBIDDEN",
        403,
        "Hanya Owner Mitra dari outlet ini atau Admin Pusat yang berwenang mengelola akses staf.",
      );
    }

    return ownerMembership.role;
  }

  async #requireAdminPusat(userId) {
    const adminMembership = await this.prisma.outletMembership.findFirst({
      where: { userId, role: "ADMIN_PUSAT" },
    });
    if (!adminMembership) {
      throw new OutletAdminError(
        "FORBIDDEN",
        403,
        "Hanya Admin Pusat yang berwenang mengelola outlet.",
      );
    }
  }

  async listOutlets({ userId }) {
    const adminMembership = await this.prisma.outletMembership.findFirst({
      where: { userId, role: "ADMIN_PUSAT" },
      select: { id: true },
    });

    if (adminMembership) {
      return this.prisma.outlet.findMany({
        where: { isActive: true },
        orderBy: { name: "asc" },
        select: {
          id: true,
          code: true,
          name: true,
          address: true,
          isActive: true,
        },
      });
    }

    const memberships = await this.prisma.outletMembership.findMany({
      where: {
        userId,
        outlet: { isActive: true },
      },
      orderBy: { outlet: { name: "asc" } },
      select: {
        role: true,
        outlet: {
          select: {
            id: true,
            code: true,
            name: true,
            address: true,
            isActive: true,
          },
        },
      },
    });

    return memberships.map((membership) => ({
      ...membership.outlet,
      role: membership.role,
    }));
  }

  async getOutlet({ userId, outletId }) {
    const adminMembership = await this.prisma.outletMembership.findFirst({
      where: { userId, role: "ADMIN_PUSAT" },
      select: { id: true },
    });

    let outlet;
    let role;
    if (adminMembership) {
      outlet = await this.prisma.outlet.findUnique({
        where: { id: outletId },
        select: {
          id: true,
          code: true,
          name: true,
          address: true,
          isActive: true,
        },
      });
    } else {
      const membership = await this.prisma.outletMembership.findUnique({
        where: { userId_outletId: { userId, outletId } },
        include: {
          outlet: {
            select: {
              id: true,
              code: true,
              name: true,
              address: true,
              isActive: true,
            },
          },
        },
      });
      if (membership?.outlet?.isActive) {
        outlet = membership.outlet;
        role = membership.role;
      }
    }

    if (!outlet || !outlet.isActive) {
      throw new OutletAccessError("NOT_FOUND", 404, "Outlet tidak ditemukan.");
    }

    return { ...outlet, ...(role ? { role } : {}) };
  }

  async listMembers({ userId, outletId }) {
    const callerRole = await this.#requireOwnerOrAdmin(userId, outletId);

    const memberships = await this.prisma.outletMembership.findMany({
      where: { outletId },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            isActive: true,
          },
        },
      },
      orderBy: { createdAt: "asc" },
    });

    // Akun pusat bersifat global, bukan staf outlet: Owner Mitra tidak boleh melihatnya.
    const visibleMemberships =
      callerRole === "ADMIN_PUSAT"
        ? memberships
        : memberships.filter((membership) => membership.role !== "ADMIN_PUSAT");

    return visibleMemberships.map((membership) => ({
      membershipId: membership.id,
      userId: membership.user.id,
      name: membership.user.name,
      email: membership.user.email,
      role: membership.role,
      isActive: membership.user.isActive,
      createdAt: membership.createdAt.toISOString(),
    }));
  }

  async assignMember({ userId, outletId, body }) {
    const callerRole = await this.#requireOwnerOrAdmin(userId, outletId);
    const { email, userId: targetUserId, role } = body;

    const allowedRoles = ["CREW", "MANAGER"];
    if (callerRole === "ADMIN_PUSAT") {
      allowedRoles.push("OWNER_MITRA", "OWNER");
    }

    if (!role || !allowedRoles.includes(role)) {
      throw new OutletAccessError(
        "VALIDATION_ERROR",
        400,
        callerRole === "ADMIN_PUSAT"
          ? "Role harus berupa CREW, MANAGER, atau OWNER_MITRA."
          : "Owner Mitra hanya dapat menugaskan role CREW atau MANAGER di outlet miliknya.",
      );
    }

    let user;
    if (targetUserId) {
      user = await this.prisma.user.findUnique({ where: { id: targetUserId } });
    } else if (email) {
      user = await this.prisma.user.findUnique({ where: { email: email.trim().toLowerCase() } });
    }

    if (!user) {
      throw new OutletAccessError("NOT_FOUND", 404, "Pengguna tidak ditemukan.");
    }

    const existingMembership = await this.prisma.outletMembership.findUnique({
      where: {
        userId_outletId: { userId: user.id, outletId },
      },
    });

    if (
      callerRole !== "ADMIN_PUSAT" &&
      existingMembership &&
      protectedMembershipRoles.includes(existingMembership.role)
    ) {
      throw new OutletAccessError(
        "FORBIDDEN",
        403,
        "Owner Mitra tidak dapat mengubah role atau mencabut akses akun Owner atau Admin Pusat.",
      );
    }

    const membership = await this.prisma.outletMembership.upsert({
      where: {
        userId_outletId: { userId: user.id, outletId },
      },
      update: { role },
      create: {
        userId: user.id,
        outletId,
        role,
      },
      include: {
        user: {
          select: { id: true, name: true, email: true },
        },
      },
    });

    return membershipDto(membership);
  }

  async revokeMember({ userId, outletId, targetUserId }) {
    const callerRole = await this.#requireOwnerOrAdmin(userId, outletId);

    const existing = await this.prisma.outletMembership.findUnique({
      where: {
        userId_outletId: { userId: targetUserId, outletId },
      },
    });

    if (!existing) {
      throw new OutletAccessError("NOT_FOUND", 404, "Keanggotaan staf tidak ditemukan di outlet ini.");
    }

    if (protectedMembershipRoles.includes(existing.role) && callerRole !== "ADMIN_PUSAT") {
      throw new OutletAccessError(
        "FORBIDDEN",
        403,
        "Owner Mitra tidak dapat mengubah role atau mencabut akses akun Owner atau Admin Pusat.",
      );
    }

    await this.prisma.outletMembership.delete({
      where: {
        userId_outletId: { userId: targetUserId, outletId },
      },
    });

    return { message: "Akses staf berhasil dicabut dari outlet." };
  }

  async createOutlet({ userId, sessionId, input }) {
    await this.#requireAdminPusat(userId);

    const existing = await this.prisma.outlet.findUnique({ where: { code: input.code } });
    if (existing) {
      throw new OutletAdminError("OUTLET_CODE_EXISTS", 409, "Kode outlet sudah digunakan.");
    }

    const outlet = await this.prisma.outlet.create({
      data: {
        code: input.code,
        name: input.name,
        address: input.address ?? null,
        isActive: input.isActive ?? true,
      },
    });

    // Outlet baru langsung mendapat baris ketersediaan untuk seluruh produk aktif,
    // supaya POS Crew tidak kosong sampai Manager menyalakan menu satu per satu.
    if (this.prisma.outletProductAvailability?.createMany && this.prisma.product?.findMany) {
      const products = await this.prisma.product.findMany({
        where: { isActive: true },
        select: { id: true },
      });
      if (products.length > 0) {
        await this.prisma.outletProductAvailability.createMany({
          data: products.map((product) => ({
            outletId: outlet.id,
            productId: product.id,
            isAvailable: true,
            updatedById: userId,
          })),
          skipDuplicates: true,
        });
      }
    }

    await writeAuditLog(this.prisma, {
      actorUserId: userId,
      sessionId,
      action: "OUTLET_CREATED",
      resourceType: "OUTLET",
      resourceId: outlet.id,
      outcome: "SUCCESS",
      metadata: { code: outlet.code, name: outlet.name },
    });

    return outletDto(outlet);
  }

  async updateOutlet({ userId, sessionId, outletId, input }) {
    await this.#requireAdminPusat(userId);

    const current = await this.prisma.outlet.findUnique({ where: { id: outletId } });
    if (!current) {
      throw new OutletAdminError("OUTLET_NOT_FOUND", 404, "Outlet tidak ditemukan.");
    }

    const outlet = await this.prisma.outlet.update({
      where: { id: outletId },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.address !== undefined ? { address: input.address } : {}),
        ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
      },
    });

    await writeAuditLog(this.prisma, {
      actorUserId: userId,
      sessionId,
      action: input.isActive === false ? "OUTLET_DEACTIVATED" : "OUTLET_UPDATED",
      resourceType: "OUTLET",
      resourceId: outlet.id,
      outcome: "SUCCESS",
      metadata: input,
    });

    return outletDto(outlet);
  }
}

export function createOutletService(deps) {
  return new OutletService(deps);
}

