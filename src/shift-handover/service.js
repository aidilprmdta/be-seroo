import { BaseService } from "../core/BaseService.js";
import { PosError } from "./errors.js";

function handoverDto(handover, { includeDecision = false } = {}) {
  const dto = {
    id: handover.id,
    currentOutlet: handover.outletId,
    nextOutlet: handover.nextOutlet,
    crewName: handover.crewName,
    crewUserId: handover.crewUserId,
    status: handover.status,
    summary: handover.summary,
    cashHandover: handover.cashHandover,
    checklistAgenda: handover.checklistAgenda,
    checklistService: handover.checklistService,
    notes: handover.notes,
    handoverAt: handover.handoverAt?.toISOString() || null,
    createdAt: handover.createdAt.toISOString(),
  };
  if (includeDecision) {
    dto.acceptedAt = handover.acceptedAt?.toISOString() || null;
    dto.rejectedAt = handover.rejectedAt?.toISOString() || null;
  }
  return dto;
}

/**
 * Shift handover lifecycle service.
 */
export class ShiftHandoverService extends BaseService {
  constructor({ prisma }) {
    super(prisma);
  }

  async requestHandover({ outletId, userId, body }) {
    if (body.crewUserId) {
      const crew = await this.prisma.user.findUnique({ where: { id: body.crewUserId } });
      if (!crew) {
        throw new PosError("CREW_NOT_FOUND", 404, "Kru yang dimaksud tidak ditemukan.");
      }
    }

    const existing = await this.prisma.shiftHandover.findFirst({
      where: {
        outletId,
        nextOutlet: body.nextOutlet,
        status: { in: ["PENDING", "ACCEPTED"] },
      },
    });
    if (existing) {
      return { handover: handoverDto(existing), created: false };
    }

    const handover = await this.prisma.shiftHandover.create({
      data: {
        outletId,
        // Schema hanya punya outletId; currentOutlet di request adalah outlet asal yang sama.
        nextOutlet: body.nextOutlet,
        crewUserId: body.crewUserId || userId,
        crewName:
          body.crewName ||
          (await this.prisma.user.findUnique({ where: { id: userId } }).then((user) => user?.name)),
        handoverAt: body.handoverAt || new Date(),
        summary: body.summary,
        cashHandover: body.cashHandover,
        checklistAgenda: body.checklistAgenda,
        checklistService: body.checklistService,
        notes: body.notes,
      },
    });

    return { handover: handoverDto(handover), created: true };
  }

  async listHandovers({ outletId, status } = {}) {
    const where = { outletId };
    if (status) where.status = status;

    const handovers = await this.prisma.shiftHandover.findMany({
      where,
      orderBy: { handoverAt: "desc" },
    });

    return handovers.map((handover) => handoverDto(handover, { includeDecision: true }));
  }

  async getHandover({ outletId, handoverId }) {
    const handover = await this.prisma.shiftHandover.findFirst({
      where: { id: handoverId, outletId },
    });
    if (!handover) {
      throw new PosError("HANDOVER_NOT_FOUND", 404, "Serah terima tidak ditemukan.");
    }
    return handoverDto(handover, { includeDecision: true });
  }

  async decideHandover({ outletId, handoverId, status, notes }) {
    const handover = await this.prisma.shiftHandover.findFirst({
      where: { id: handoverId, outletId },
    });
    if (!handover) {
      throw new PosError("HANDOVER_NOT_FOUND", 404, "Serah terima tidak ditemukan.");
    }
    if (handover.status === "CONFIRMED") {
      throw new PosError("HANDOVER_ALREADY_CONFIRMED", 400, "Serah terima sudah disahkan.");
    }

    const updated = await this.prisma.shiftHandover.update({
      where: { id: handoverId },
      data: {
        status,
        notes:
          status === "REJECTED"
            ? handover.notes
              ? `${handover.notes}; ${notes}`
              : notes
            : handover.notes,
        acceptedAt: status === "ACCEPTED" ? new Date() : null,
        rejectedAt: status === "REJECTED" ? new Date() : null,
        rejectedReason: status === "REJECTED" ? notes : handover.rejectedReason,
      },
    });

    return {
      id: updated.id,
      status: updated.status,
      notes: updated.notes,
      acceptedAt: updated.acceptedAt?.toISOString() || null,
      rejectedAt: updated.rejectedAt?.toISOString() || null,
    };
  }
}

export function createShiftHandoverService(deps) {
  return new ShiftHandoverService(deps);
}
