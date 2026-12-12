import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { BaseService } from "../core/BaseService.js";
import { writeAuditLog } from "../audit/service.js";
import { LossReportError } from "./errors.js";

const REPORT_INCLUDE = {
  reportedBy: { select: { id: true, name: true } },
  reviewedBy: { select: { id: true, name: true } },
  inventoryItem: { select: { id: true, name: true, unit: true } },
};

function lossReportDto(report) {
  return {
    id: report.id,
    outletId: report.outletId,
    inventoryItemId: report.inventoryItemId,
    itemName: report.itemName,
    quantity: report.quantity.toString(),
    unit: report.unit,
    reason: report.reason,
    description: report.description ?? null,
    status: report.status,
    reviewNote: report.reviewNote ?? null,
    reviewedAt: report.reviewedAt
      ? (report.reviewedAt instanceof Date
          ? report.reviewedAt.toISOString()
          : new Date(report.reviewedAt).toISOString())
      : null,
    createdAt: report.createdAt instanceof Date
      ? report.createdAt.toISOString()
      : new Date(report.createdAt).toISOString(),
    reportedBy: report.reportedBy ?? null,
    reviewedBy: report.reviewedBy ?? null,
    inventoryItem: report.inventoryItem ?? null,
  };
}

/**
 * Loss report lifecycle service (create, list, review).
 */
export class LossReportService extends BaseService {
  #now;

  constructor({ prisma, now = () => new Date() }) {
    super(prisma);
    this.#now = now;
  }

  async createReport({ outletId, userId, role, payload }) {
    // Verifikasi inventoryItem aktif dan terdaftar di outlet ini
    const outletStock = await this.prisma.outletStock.findUnique({
      where: {
        outletId_inventoryItemId: {
          outletId,
          inventoryItemId: payload.inventoryItemId,
        },
      },
      include: {
        inventoryItem: { select: { id: true, name: true, unit: true, isActive: true } },
      },
    });
    if (!outletStock || !outletStock.inventoryItem?.isActive) {
      throw new LossReportError(
        "INVENTORY_ITEM_NOT_FOUND",
        404,
        "Item inventaris tidak ditemukan di outlet ini.",
      );
    }

    const item = outletStock.inventoryItem;
    const report = await this.prisma.lossReport.create({
      data: {
        outletId,
        reportedById: userId,
        inventoryItemId: item.id,
        itemName: item.name,
        quantity: new Prisma.Decimal(payload.quantity),
        unit: item.unit,
        reason: payload.reason,
        description: payload.description ?? null,
        status: "PENDING",
        createdAt: this.#now(),
      },
      include: REPORT_INCLUDE,
    });

    await writeAuditLog(this.prisma, {
      actorUserId: userId,
      outletId,
      action: "LOSS_REPORT_CREATED",
      resourceType: "LossReport",
      resourceId: report.id,
      outcome: "SUCCESS",
      metadata: {
        inventoryItemId: item.id,
        itemName: item.name,
        quantity: payload.quantity,
        unit: item.unit,
        reason: payload.reason,
        role,
      },
    });

    return lossReportDto(report);
  }

  async listReports({ outletId, userId, role, statusFilter }) {
    const whereStatus =
      statusFilter && ["PENDING", "CONFIRMED", "REJECTED"].includes(statusFilter)
        ? { status: statusFilter }
        : {};

    // Crew hanya melihat laporannya sendiri; Manager/Owner melihat semua
    const whoFilter = role === "CREW" ? { reportedById: userId } : {};

    const reports = await this.prisma.lossReport.findMany({
      where: { outletId, ...whoFilter, ...whereStatus },
      include: REPORT_INCLUDE,
      orderBy: [{ createdAt: "desc" }],
    });

    const summary = { PENDING: 0, CONFIRMED: 0, REJECTED: 0 };
    for (const report of reports) {
      summary[report.status] = (summary[report.status] ?? 0) + 1;
    }

    // Sort: PENDING di atas, lalu createdAt desc
    const sorted = [
      ...reports.filter((report) => report.status === "PENDING"),
      ...reports.filter((report) => report.status !== "PENDING"),
    ];

    return { reports: sorted.map(lossReportDto), summary };
  }

  async reviewReport({ outletId, userId, reportId, payload }) {
    // Pastikan laporan ada dan milik outlet ini
    const existing = await this.prisma.lossReport.findUnique({
      where: { id: reportId },
      include: { inventoryItem: { select: { id: true, name: true, unit: true } } },
    });
    if (!existing || existing.outletId !== outletId) {
      throw new LossReportError("NOT_FOUND", 404, "Laporan kehilangan tidak ditemukan.");
    }
    if (existing.status !== "PENDING") {
      throw new LossReportError(
        "ALREADY_PROCESSED",
        409,
        "Laporan ini sudah diproses dan tidak dapat diubah.",
      );
    }

    let updatedReport;

    if (payload.status === "REJECTED") {
      // Reject: atomic transaction untuk update status + audit log
      updatedReport = await this.prisma.$transaction(async (tx) => {
        const result = await tx.lossReport.updateMany({
          where: { id: reportId, status: "PENDING" },
          data: {
            status: "REJECTED",
            reviewedById: userId,
            reviewedAt: this.#now(),
            reviewNote: payload.reviewNote ?? null,
          },
        });
        if (result.count !== 1) {
          throw new LossReportError(
            "ALREADY_PROCESSED",
            409,
            "Laporan ini sudah diproses oleh proses lain.",
          );
        }

        await writeAuditLog(tx, {
          actorUserId: userId,
          outletId,
          action: "LOSS_REPORT_REJECTED",
          resourceType: "LossReport",
          resourceId: reportId,
          outcome: "SUCCESS",
          metadata: {
            inventoryItemId: existing.inventoryItemId,
            itemName: existing.itemName,
            quantity: existing.quantity.toString(),
            reviewNote: payload.reviewNote ?? null,
          },
        });

        return tx.lossReport.findUnique({
          where: { id: reportId },
          include: REPORT_INCLUDE,
        });
      });
    } else {
      // CONFIRMED: atomic transaction — kurangi stok + buat StockMovement LOSS + update report + audit log
      const qty = new Prisma.Decimal(existing.quantity);

      updatedReport = await this.prisma.$transaction(async (tx) => {
        // 1. Kunci laporan dengan atomic conditional update: PENDING -> CONFIRMED
        // Ini mencegah race condition di mana dua request bersamaan memotong stok
        const lockResult = await tx.lossReport.updateMany({
          where: { id: reportId, status: "PENDING" },
          data: {
            status: "CONFIRMED",
            reviewedById: userId,
            reviewedAt: this.#now(),
            reviewNote: payload.reviewNote ?? null,
          },
        });
        if (lockResult.count !== 1) {
          throw new LossReportError(
            "ALREADY_PROCESSED",
            409,
            "Laporan ini sudah diproses oleh proses lain.",
          );
        }

        // 2. Pastikan stok mencukupi dan kurangi stok
        const stockUpdate = await tx.outletStock.updateMany({
          where: {
            outletId,
            inventoryItemId: existing.inventoryItemId,
            quantity: { gte: qty },
          },
          data: { quantity: { decrement: qty } },
        });
        if (stockUpdate.count !== 1) {
          throw new LossReportError(
            "INSUFFICIENT_STOCK",
            409,
            "Stok tidak mencukupi untuk mengonfirmasi laporan kehilangan ini.",
          );
        }

        // 3. Buat StockMovement LOSS — quantity negatif sesuai konvensi inventory/routes.js
        await tx.stockMovement.create({
          data: {
            id: randomUUID(),
            outletId,
            inventoryItemId: existing.inventoryItemId,
            createdById: userId,
            type: "LOSS",
            quantity: qty.mul(-1),
            note: existing.reason,
            lossReportId: reportId,
            createdAt: this.#now(),
          },
        });

        // 4. Catat AuditLog menggunakan client transaksi yang sama
        await writeAuditLog(tx, {
          actorUserId: userId,
          outletId,
          action: "LOSS_REPORT_CONFIRMED",
          resourceType: "LossReport",
          resourceId: reportId,
          outcome: "SUCCESS",
          metadata: {
            inventoryItemId: existing.inventoryItemId,
            itemName: existing.itemName,
            quantity: existing.quantity.toString(),
            reviewNote: payload.reviewNote ?? null,
          },
        });

        return tx.lossReport.findUnique({
          where: { id: reportId },
          include: REPORT_INCLUDE,
        });
      });
    }

    return lossReportDto(updatedReport);
  }
}

export function createLossReportService(deps) {
  return new LossReportService(deps);
}

