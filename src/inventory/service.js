import { createHash, randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { BaseService } from "../core/BaseService.js";
import { writeAuditLog } from "../audit/service.js";
import { InventoryError } from "./errors.js";

const STOCK_MOVEMENT_INCLUDE = {
  inventoryItem: { select: { id: true, name: true, unit: true } },
  createdBy: { select: { id: true, name: true } },
};
const WASTE_INCLUDE = {
  inventoryItem: { select: { id: true, name: true, unit: true } },
  createdBy: { select: { id: true, name: true } },
};
const STOCK_REQUEST_INCLUDE = {
  items: {
    select: {
      id: true,
      inventoryItemId: true,
      itemName: true,
      unit: true,
      quantity: true,
    },
    orderBy: { itemName: "asc" },
  },
  requestedBy: { select: { id: true, name: true } },
  processedBy: { select: { id: true, name: true } },
};

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonicalize(value[key])]),
    );
  }
  return value;
}

function hashPayload(payload) {
  return createHash("sha256")
    .update(JSON.stringify(canonicalize(payload)))
    .digest("hex");
}

function movementWhere({ outletId, userId, clientTransactionId }) {
  return {
    outletId_createdById_clientTransactionId: {
      outletId,
      createdById: userId,
      clientTransactionId,
    },
  };
}

function movementDto(movement) {
  return {
    id: movement.id,
    clientTransactionId: movement.clientTransactionId,
    type: movement.type,
    quantity: movement.quantity.toString(),
    note: movement.note,
    createdAt: movement.createdAt.toISOString(),
    inventoryItem: movement.inventoryItem,
    createdBy: movement.createdBy,
  };
}

function wasteDto(record) {
  return {
    id: record.id,
    clientTransactionId: record.clientTransactionId,
    inventoryItemId: record.inventoryItemId,
    itemName: record.itemName,
    category: record.category,
    quantity: record.quantity.toString(),
    unit: record.unit,
    description: record.description,
    wasteDate: record.wasteDate.toISOString(),
    createdAt: record.createdAt.toISOString(),
    createdBy: record.createdBy,
  };
}

function stockRequestDto(request) {
  return {
    id: request.id,
    clientTransactionId: request.clientTransactionId,
    status: request.status,
    note: request.note,
    decisionNote: request.decisionNote,
    processedAt: request.processedAt?.toISOString() ?? null,
    createdAt: request.createdAt.toISOString(),
    requestedBy: request.requestedBy,
    processedBy: request.processedBy,
    items: request.items.map((item) => ({
      id: item.id,
      inventoryItemId: item.inventoryItemId,
      itemName: item.itemName,
      unit: item.unit,
      quantity: item.quantity.toString(),
    })),
  };
}

/**
 * Outlet inventory, waste, and stock request service.
 */
export class InventoryService extends BaseService {
  #now;
  #movementIdFactory;

  constructor({ prisma, now = () => new Date(), movementIdFactory = randomUUID }) {
    super(prisma);
    this.#now = now;
    this.#movementIdFactory = movementIdFactory;
  }

  #assertSamePayload(record, digest, resourceName) {
    if (record.payloadHash !== digest) {
      throw new InventoryError(
        "IDEMPOTENCY_KEY_REUSED",
        409,
        `ID transaksi sudah digunakan dengan isi ${resourceName} yang berbeda.`,
      );
    }
    return record;
  }

  async listStocks({ outletId }) {
    const [items, balances] = await Promise.all([
      this.prisma.inventoryItem.findMany({
        where: { isActive: true },
        select: { id: true, name: true, unit: true },
        orderBy: { name: "asc" },
      }),
      this.prisma.outletStock.findMany({
        where: { outletId, inventoryItem: { isActive: true } },
        select: {
          inventoryItemId: true,
          quantity: true,
          minimumQuantity: true,
          updatedAt: true,
        },
      }),
    ]);
    const balanceByItem = new Map(
      balances.map((balance) => [balance.inventoryItemId, balance]),
    );

    return items.map((item) => {
      const balance = balanceByItem.get(item.id);
      const quantity = balance?.quantity.toString() ?? "0";
      const minimumQuantity = balance?.minimumQuantity?.toString() ?? "0";
      const isLowStock = new Prisma.Decimal(quantity).lte(
        new Prisma.Decimal(minimumQuantity),
      ) && new Prisma.Decimal(minimumQuantity).gt(0);

      return {
        inventoryItemId: item.id,
        name: item.name,
        unit: item.unit,
        quantity,
        minimumQuantity,
        isLowStock,
        updatedAt: balance?.updatedAt.toISOString() ?? null,
      };
    });
  }

  async listStockAlerts({ outletId }) {
    const [items, balances] = await Promise.all([
      this.prisma.inventoryItem.findMany({
        where: { isActive: true },
        select: { id: true, name: true, unit: true },
        orderBy: { name: "asc" },
      }),
      this.prisma.outletStock.findMany({
        where: { outletId, inventoryItem: { isActive: true } },
        select: {
          inventoryItemId: true,
          quantity: true,
          minimumQuantity: true,
          updatedAt: true,
        },
      }),
    ]);

    const balanceByItem = new Map(
      balances.map((balance) => [balance.inventoryItemId, balance]),
    );

    const alerts = [];
    for (const item of items) {
      const balance = balanceByItem.get(item.id);
      const quantity = balance?.quantity ?? new Prisma.Decimal(0);
      const minimumQuantity = balance?.minimumQuantity ?? new Prisma.Decimal(0);

      // Low stock jika minimumQuantity > 0 dan quantity <= minimumQuantity,
      // atau jika quantity <= 0 (stok habis)
      const isOutOfStock = quantity.lte(0);
      const isUnderMinimum = minimumQuantity.gt(0) && quantity.lte(minimumQuantity);

      if (isOutOfStock || isUnderMinimum) {
        alerts.push({
          inventoryItemId: item.id,
          name: item.name,
          unit: item.unit,
          quantity: quantity.toString(),
          minimumQuantity: minimumQuantity.toString(),
          severity: isOutOfStock ? "CRITICAL" : "WARNING",
          message: isOutOfStock
            ? `Stok ${item.name} habis (0 ${item.unit}). Segera lakukan permintaan stok.`
            : `Stok ${item.name} menipis (${quantity.toString()} ${item.unit} <= batas min. ${minimumQuantity.toString()} ${item.unit}).`,
          updatedAt: balance?.updatedAt?.toISOString() ?? null,
        });
      }
    }

    return {
      alertCount: alerts.length,
      hasCriticalAlert: alerts.some((alert) => alert.severity === "CRITICAL"),
      alerts,
    };
  }

  async listMovements({ outletId }) {
    const movements = await this.prisma.stockMovement.findMany({
      where: { outletId },
      include: STOCK_MOVEMENT_INCLUDE,
      orderBy: { createdAt: "desc" },
      take: 100,
    });
    return movements.map(movementDto);
  }

  async recordMovement({ outletId, userId, sessionId, payload }) {
    const digest = hashPayload(payload);
    const uniqueWhere = movementWhere({
      outletId,
      userId,
      clientTransactionId: payload.clientTransactionId,
    });
    const existing = await this.prisma.stockMovement.findUnique({
      where: uniqueWhere,
      include: STOCK_MOVEMENT_INCLUDE,
    });
    const result = existing
      ? { movement: this.#assertSamePayload(existing, digest, "stok"), replayed: true }
      : await this.#createStockMovement({ outletId, userId, payload, digest, uniqueWhere });

    await writeAuditLog(this.prisma, {
      actorUserId: userId,
      sessionId,
      outletId,
      action: result.replayed
        ? "STOCK_MOVEMENT_REPLAYED"
        : payload.type === "ADJUSTMENT"
          ? "STOCK_ADJUSTED"
          : "STOCK_RECEIVED",
      resourceType: "StockMovement",
      resourceId: result.movement.id,
      metadata: {
        clientTransactionId: payload.clientTransactionId,
        inventoryItemId: payload.inventoryItemId,
        type: payload.type,
        direction: payload.direction ?? null,
        quantity: payload.quantity,
        replayed: result.replayed,
      },
    });

    return result;
  }

  async #createStockMovement({ outletId, userId, payload, digest, uniqueWhere }) {
    const delta = new Prisma.Decimal(payload.quantity).mul(
      payload.type === "ADJUSTMENT" && payload.direction === "DECREASE" ? -1 : 1,
    );
    try {
      const movement = await this.prisma.$transaction(async (tx) => {
        const current = await tx.stockMovement.findUnique({
          where: uniqueWhere,
          include: STOCK_MOVEMENT_INCLUDE,
        });
        if (current) return this.#assertSamePayload(current, digest, "stok");

        const item = await tx.inventoryItem.findUnique({
          where: { id: payload.inventoryItemId },
        });
        if (!item || !item.isActive) {
          throw new InventoryError(
            "INVENTORY_ITEM_UNAVAILABLE",
            409,
            "Item inventaris tidak tersedia.",
          );
        }

        await tx.outletStock.upsert({
          where: {
            outletId_inventoryItemId: {
              outletId,
              inventoryItemId: item.id,
            },
          },
          create: { outletId, inventoryItemId: item.id, quantity: new Prisma.Decimal(0) },
          update: {},
        });

        if (delta.lt(0)) {
          const updated = await tx.outletStock.updateMany({
            where: {
              outletId,
              inventoryItemId: item.id,
              quantity: { gte: delta.abs() },
            },
            data: { quantity: { decrement: delta.abs() } },
          });
          if (updated.count !== 1) {
            throw new InventoryError(
              "INSUFFICIENT_STOCK",
              409,
              "Penyesuaian melebihi stok yang tersedia.",
            );
          }
        } else {
          await tx.outletStock.update({
            where: {
              outletId_inventoryItemId: {
                outletId,
                inventoryItemId: item.id,
              },
            },
            data: { quantity: { increment: delta } },
          });
        }

        return tx.stockMovement.create({
          data: {
            id: this.#movementIdFactory(),
            outletId,
            inventoryItemId: item.id,
            createdById: userId,
            clientTransactionId: payload.clientTransactionId,
            payloadHash: digest,
            type: payload.type,
            quantity: delta,
            note: payload.note ?? null,
            createdAt: this.#now(),
          },
          include: STOCK_MOVEMENT_INCLUDE,
        });
      });
      return { movement, replayed: false };
    } catch (error) {
      if (error?.code !== "P2002") throw error;
      const raced = await this.prisma.stockMovement.findUnique({
        where: uniqueWhere,
        include: STOCK_MOVEMENT_INCLUDE,
      });
      if (!raced) throw error;
      return { movement: this.#assertSamePayload(raced, digest, "stok"), replayed: true };
    }
  }

  async listStockRequests({ outletId, userId, role }) {
    const requests = await this.prisma.outletStockRequest.findMany({
      where: {
        outletId,
        ...(role === "CREW" ? { requestedById: userId } : {}),
      },
      include: STOCK_REQUEST_INCLUDE,
      orderBy: { createdAt: "desc" },
      take: 100,
    });
    return requests.map(stockRequestDto);
  }

  async createStockRequest({ outletId, userId, sessionId, payload }) {
    const digest = hashPayload(payload);
    const uniqueWhere = {
      outletId_requestedById_clientTransactionId: {
        outletId,
        requestedById: userId,
        clientTransactionId: payload.clientTransactionId,
      },
    };
    const existing = await this.prisma.outletStockRequest.findUnique({
      where: uniqueWhere,
      include: STOCK_REQUEST_INCLUDE,
    });

    let result;
    if (existing) {
      result = {
        request: this.#assertSamePayload(existing, digest, "permintaan stok"),
        replayed: true,
      };
    } else {
      result = await this.#createOutletStockRequest({ outletId, userId, payload, digest, uniqueWhere });
    }

    await writeAuditLog(this.prisma, {
      actorUserId: userId,
      sessionId,
      outletId,
      action: result.replayed ? "STOCK_REQUEST_REPLAYED" : "STOCK_REQUEST_CREATED",
      resourceType: "OutletStockRequest",
      resourceId: result.request.id,
      metadata: {
        clientTransactionId: payload.clientTransactionId,
        status: result.request.status,
        itemCount: payload.items.length,
        noteProvided: Boolean(payload.note),
        replayed: result.replayed,
      },
    });

    return result;
  }

  async #createOutletStockRequest({ outletId, userId, payload, digest, uniqueWhere }) {
    try {
      const request = await this.prisma.$transaction(async (tx) => {
        const current = await tx.outletStockRequest.findUnique({
          where: uniqueWhere,
          include: STOCK_REQUEST_INCLUDE,
        });
        if (current) {
          return this.#assertSamePayload(current, digest, "permintaan stok");
        }

        const inventoryItems = await tx.inventoryItem.findMany({
          where: {
            id: { in: payload.items.map((item) => item.inventoryItemId) },
            isActive: true,
          },
          select: { id: true, name: true, unit: true },
        });
        const itemById = new Map(inventoryItems.map((item) => [item.id, item]));
        if (payload.items.some((item) => !itemById.has(item.inventoryItemId))) {
          throw new InventoryError(
            "INVENTORY_ITEM_UNAVAILABLE",
            409,
            "Satu atau lebih item inventaris tidak tersedia.",
          );
        }

        return tx.outletStockRequest.create({
          data: {
            outletId,
            requestedById: userId,
            clientTransactionId: payload.clientTransactionId,
            payloadHash: digest,
            note: payload.note ?? null,
            createdAt: this.#now(),
            items: {
              create: payload.items.map((item) => {
                const inventoryItem = itemById.get(item.inventoryItemId);
                return {
                  inventoryItemId: inventoryItem.id,
                  itemName: inventoryItem.name,
                  unit: inventoryItem.unit,
                  quantity: new Prisma.Decimal(item.quantity),
                };
              }),
            },
          },
          include: STOCK_REQUEST_INCLUDE,
        });
      });
      return { request, replayed: false };
    } catch (error) {
      if (error?.code !== "P2002") throw error;
      const raced = await this.prisma.outletStockRequest.findUnique({
        where: uniqueWhere,
        include: STOCK_REQUEST_INCLUDE,
      });
      if (!raced) throw error;
      return {
        request: this.#assertSamePayload(raced, digest, "permintaan stok"),
        replayed: true,
      };
    }
  }

  async decideStockRequest({ outletId, requestId, userId, sessionId, payload }) {
    const result = await this.prisma.$transaction(async (tx) => {
      const current = await tx.outletStockRequest.findFirst({
        where: { id: requestId, outletId },
        include: STOCK_REQUEST_INCLUDE,
      });
      if (!current) {
        throw new InventoryError(
          "NOT_FOUND",
          404,
          "Permintaan stok tidak ditemukan.",
        );
      }
      if (current.status !== "PENDING") {
        if (
          current.status === payload.status &&
          current.processedById === userId &&
          current.decisionNote === (payload.decisionNote ?? null)
        ) {
          return { request: current, replayed: true };
        }
        throw new InventoryError(
          "INVALID_REQUEST_STATE",
          409,
          "Permintaan stok sudah diproses.",
        );
      }

      const processedAt = this.#now();
      const updated = await tx.outletStockRequest.updateMany({
        where: { id: requestId, outletId, status: "PENDING" },
        data: {
          status: payload.status,
          decisionNote: payload.decisionNote ?? null,
          processedById: userId,
          processedAt,
        },
      });
      if (updated.count !== 1) {
        throw new InventoryError(
          "INVALID_REQUEST_STATE",
          409,
          "Permintaan stok sudah diproses.",
        );
      }
      const request = await tx.outletStockRequest.findFirst({
        where: { id: requestId, outletId },
        include: STOCK_REQUEST_INCLUDE,
      });
      return { request, replayed: false };
    });

    await writeAuditLog(this.prisma, {
      actorUserId: userId,
      sessionId,
      outletId,
      action: result.replayed
        ? "STOCK_REQUEST_DECISION_REPLAYED"
        : payload.status === "APPROVED"
          ? "STOCK_REQUEST_APPROVED"
          : "STOCK_REQUEST_REJECTED",
      resourceType: "OutletStockRequest",
      resourceId: requestId,
      metadata: {
        status: payload.status,
        decisionNoteProvided: Boolean(payload.decisionNote),
        replayed: result.replayed,
      },
    });

    return result;
  }

  async listWaste({ outletId, userId, role }) {
    const records = await this.prisma.wasteRecord.findMany({
      where: {
        outletId,
        ...(role === "CREW" ? { createdById: userId } : {}),
      },
      include: WASTE_INCLUDE,
      orderBy: { wasteDate: "desc" },
      take: 100,
    });
    return records.map(wasteDto);
  }

  async recordWaste({ outletId, userId, sessionId, payload }) {
    const digest = hashPayload(payload);
    const uniqueWhere = {
      outletId_createdById_clientTransactionId: {
        outletId,
        createdById: userId,
        clientTransactionId: payload.clientTransactionId,
      },
    };
    const existing = await this.prisma.wasteRecord.findUnique({
      where: uniqueWhere,
      include: WASTE_INCLUDE,
    });

    let result;
    if (existing) {
      result = { waste: this.#assertSamePayload(existing, digest, "waste"), replayed: true };
    } else {
      result = await this.#createWasteRecord({ outletId, userId, payload, digest, uniqueWhere });
    }

    await writeAuditLog(this.prisma, {
      actorUserId: userId,
      sessionId,
      outletId,
      action: result.replayed ? "WASTE_REPLAYED" : "WASTE_RECORDED",
      resourceType: "WasteRecord",
      resourceId: result.waste.id,
      metadata: {
        clientTransactionId: payload.clientTransactionId,
        inventoryItemId: payload.inventoryItemId ?? null,
        category: payload.category,
        quantity: payload.quantity,
        unit: payload.unit,
        replayed: result.replayed,
      },
    });

    return result;
  }

  async #createWasteRecord({ outletId, userId, payload, digest, uniqueWhere }) {
    try {
      const waste = await this.prisma.$transaction(async (tx) => {
        const current = await tx.wasteRecord.findUnique({
          where: uniqueWhere,
          include: WASTE_INCLUDE,
        });
        if (current) return this.#assertSamePayload(current, digest, "waste");

        const inventoryItem = payload.inventoryItemId
          ? await tx.inventoryItem.findUnique({
              where: { id: payload.inventoryItemId },
            })
          : null;
        if (payload.inventoryItemId && (!inventoryItem || !inventoryItem.isActive)) {
          throw new InventoryError(
            "INVENTORY_ITEM_UNAVAILABLE",
            409,
            "Item inventaris tidak tersedia.",
          );
        }

        return tx.wasteRecord.create({
          data: {
            outletId,
            createdById: userId,
            clientTransactionId: payload.clientTransactionId,
            payloadHash: digest,
            inventoryItemId: inventoryItem?.id ?? null,
            itemName: inventoryItem?.name ?? payload.itemName,
            category: payload.category,
            quantity: new Prisma.Decimal(payload.quantity),
            unit: inventoryItem?.unit ?? payload.unit,
            description: payload.description ?? null,
            wasteDate: new Date(payload.wasteDate),
            createdAt: this.#now(),
          },
          include: WASTE_INCLUDE,
        });
      });
      return { waste, replayed: false };
    } catch (error) {
      if (error?.code !== "P2002") throw error;
      const raced = await this.prisma.wasteRecord.findUnique({
        where: uniqueWhere,
        include: WASTE_INCLUDE,
      });
      if (!raced) throw error;
      return { waste: this.#assertSamePayload(raced, digest, "waste"), replayed: true };
    }
  }
}

export function createInventoryService(deps) {
  return new InventoryService(deps);
}




