// pos-payment-state.test.js — aturan transisi pembayaran "belum diterima" (tanpa DB).
import assert from "node:assert/strict";
import test from "node:test";
import {
  resolvePaymentNotReceived,
  resolveQrisVerification,
} from "../src/pos/paymentState.js";

const qrisPending = [
  { id: "pay-1", paymentMethod: "QRIS", paymentStatus: "PENDING_RECONCILIATION" },
  { id: "pay-2", paymentMethod: "CASH", paymentStatus: "LUNAS" },
];

test("order PENDING_RECONCILIATION boleh ditandai, hanya baris QRIS pending yang dikembalikan", () => {
  const lines = resolvePaymentNotReceived({
    status: "COMPLETED",
    paymentStatus: "PENDING_RECONCILIATION",
    payments: qrisPending,
  });
  assert.deepEqual(lines.map((line) => line.id), ["pay-1"]);
});

test("order yang sudah LUNAS ditolak PAYMENT_ALREADY_VERIFIED", () => {
  assert.throws(
    () =>
      resolvePaymentNotReceived({
        status: "COMPLETED",
        paymentStatus: "LUNAS",
        payments: qrisPending,
      }),
    (err) => err.code === "PAYMENT_ALREADY_VERIFIED" && err.status === 400,
  );
});

test("order yang dibatalkan ditolak ORDER_CANCELLED", () => {
  assert.throws(
    () =>
      resolvePaymentNotReceived({
        status: "CANCELLED",
        paymentStatus: "PENDING_RECONCILIATION",
        payments: qrisPending,
      }),
    (err) => err.code === "ORDER_CANCELLED" && err.status === 409,
  );
});

test("resolveQrisVerification menerima baris QRIS pending maupun BELUM_LUNAS", () => {
  const pending = resolveQrisVerification({
    paymentMethod: "QRIS",
    paymentStatus: "PENDING_RECONCILIATION",
    payments: [{ id: "p1", paymentMethod: "QRIS", paymentStatus: "PENDING_RECONCILIATION" }],
  });
  assert.deepEqual(pending.map((line) => line.id), ["p1"]);

  // Verifikasi ulang setelah Crew menandai "belum diterima".
  const recheck = resolveQrisVerification({
    paymentMethod: "QRIS",
    paymentStatus: "BELUM_LUNAS",
    payments: [{ id: "p1", paymentMethod: "QRIS", paymentStatus: "BELUM_LUNAS" }],
  });
  assert.deepEqual(recheck.map((line) => line.id), ["p1"]);
});

test("resolveQrisVerification menolak order lunas dan metode non-QRIS", () => {
  assert.throws(
    () =>
      resolveQrisVerification({
        paymentMethod: "QRIS",
        paymentStatus: "LUNAS",
        payments: [{ id: "p1", paymentMethod: "QRIS", paymentStatus: "LUNAS" }],
      }),
    (err) => err.code === "PAYMENT_ALREADY_VERIFIED",
  );

  assert.throws(
    () =>
      resolveQrisVerification({
        paymentMethod: "CASH",
        paymentStatus: "PENDING_RECONCILIATION",
        payments: [{ id: "p1", paymentMethod: "CASH", paymentStatus: "LUNAS" }],
      }),
    (err) => err.code === "INVALID_PAYMENT_METHOD",
  );
});

test("resolveQrisVerification menolak campuran baris yang tidak konsisten", () => {
  assert.throws(
    () =>
      resolveQrisVerification({
        paymentMethod: "SPLIT",
        paymentStatus: "PENDING_RECONCILIATION",
        payments: [
          { id: "p1", paymentMethod: "CASH", paymentStatus: "PENDING_RECONCILIATION" },
          { id: "p2", paymentMethod: "QRIS", paymentStatus: "PENDING_RECONCILIATION" },
        ],
      }),
    (err) => err.code === "PAYMENT_STATE_CONFLICT",
  );
});

test("status pembayaran lain ditolak PAYMENT_STATE_CONFLICT", () => {
  for (const paymentStatus of ["RECORDED", "BELUM_LUNAS", "REFUNDED"]) {
    assert.throws(
      () => resolvePaymentNotReceived({ status: "COMPLETED", paymentStatus, payments: [] }),
      (err) => err.code === "PAYMENT_STATE_CONFLICT" && err.status === 409,
    );
  }
});
