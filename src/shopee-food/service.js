import { BaseService } from "../core/BaseService.js";
import { PosError } from "./errors.js";

function paymentNotifications(order) {
  return (
    order.payments?.map((payment) => ({
      id: payment.id,
      type: payment.paymentMethod,
      amount: payment.amount,
      status: payment.paymentStatus,
    })) || []
  );
}

/**
 * ShopeeFood delivery order tracking service.
 */
export class ShopeeFoodService extends BaseService {
  constructor({ prisma }) {
    super(prisma);
  }

  async listOrders({ outletId, platformStatus } = {}) {
    const orders = await this.prisma.shopeeFoodOrder.findMany({
      where: { outletId, ...(platformStatus ? { platformStatus } : {}) },
      orderBy: { createdAt: "desc" },
      include: { order: true },
    });

    return orders.map((order) => ({
      id: order.id,
      orderId: order.orderId,
      platformOrderId: order.platformOrderId,
      platformStatus: order.platformStatus,
      driverName: order.driverName,
      driverPhone: order.driverPhone,
      shipperName: order.shipperName,
      shipperPhone: order.shipperPhone,
      deliveryAddress: order.deliveryAddress,
      estimatedArrival: order.estimatedArrival?.toISOString() || null,
      totalAmount: order.totalAmount.toString(),
      items: order.items,
      paymentMethod: order.paymentMethod,
      paymentStatus: order.paymentStatus,
      createdAt: order.createdAt.toISOString(),
      notifications: paymentNotifications(order.order),
    }));
  }

  async getOrder({ outletId, orderId }) {
    const order = await this.prisma.shopeeFoodOrder.findFirst({
      where: { id: orderId, outletId },
      include: { order: true },
    });
    if (!order) {
      throw new PosError("ORDER_NOT_FOUND", 404, "Pesanan tidak ditemukan.");
    }

    return {
      id: order.id,
      orderId: order.orderId,
      platformOrderId: order.platformOrderId,
      platformStatus: order.platformStatus,
      driverName: order.driverName,
      driverPhone: order.driverPhone,
      shipperName: order.shipperName,
      shipperPhone: order.shipperPhone,
      deliveryAddress: order.deliveryAddress,
      estimatedArrival: order.estimatedArrival?.toISOString() || null,
      totalAmount: order.totalAmount.toString(),
      items: order.items,
      paymentMethod: order.paymentMethod,
      paymentStatus: order.paymentStatus,
      notes: order.notes,
      pickedAt: order.pickedAt?.toISOString() || null,
      deliveredAt: order.deliveredAt?.toISOString() || null,
      settledAt: order.settledAt?.toISOString() || null,
      createdAt: order.createdAt.toISOString(),
      notifications: paymentNotifications(order.order),
    };
  }

  async updateStatus({ outletId, orderId, platformStatus, notes }) {
    const order = await this.prisma.shopeeFoodOrder.findFirst({
      where: { id: orderId, outletId },
    });
    if (!order) {
      throw new PosError("ORDER_NOT_FOUND", 404, "Pesanan tidak ditemukan.");
    }

    const updated = await this.prisma.shopeeFoodOrder.update({
      where: { id: orderId },
      data: {
        platformStatus,
        notes,
        pickedAt: platformStatus === "PICKED" ? new Date() : null,
        deliveredAt: platformStatus === "DELIVERED" ? new Date() : null,
        settledAt: platformStatus === "SETTLED" ? new Date() : null,
        cancelledAt: platformStatus === "CANCELLED" ? new Date() : null,
      },
    });

    return {
      id: updated.id,
      platformStatus: updated.platformStatus,
      notes: updated.notes,
      pickedAt: updated.pickedAt?.toISOString() || null,
      deliveredAt: updated.deliveredAt?.toISOString() || null,
      settledAt: updated.settledAt?.toISOString() || null,
      cancelledAt: updated.cancelledAt?.toISOString() || null,
    };
  }
}

export function createShopeeFoodService(deps) {
  return new ShopeeFoodService(deps);
}
