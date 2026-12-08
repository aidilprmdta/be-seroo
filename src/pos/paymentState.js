// paymentState.js — aturan status pembayaran order (dipakai route POS, bisa diuji tanpa DB).
import { PosError } from "./errors.js";

export const PAYMENT_STATE_CONFLICT_MESSAGE =
  "Status pembayaran transaksi ini tidak dapat diverifikasi. Muat ulang daftar; bila tetap sama, hubungi Manager untuk memeriksa transaksi ini.";

// Baris QRIS yang masih boleh diverifikasi: pending rekonsiliasi, atau sudah ditandai belum
// diterima (Crew menemukan bukti bayar setelahnya).
const isVerifiableQrisLine = (payment) =>
  payment.paymentMethod === "QRIS" &&
  (payment.paymentStatus === "PENDING_RECONCILIATION" || payment.paymentStatus === "BELUM_LUNAS");

// Menilai apakah pembayaran QRIS sebuah order boleh diverifikasi. Seluruh keputusan dibuat dari
// data yang dibaca dan dilempar SEBELUM ada penulisan apa pun.
// Mengembalikan baris QRIS yang harus diubah (kosong hanya untuk order QRIS lama tanpa baris
// OrderPayment, yang diverifikasi lewat fallback legacy pada Order saja).
export function resolveQrisVerification(order) {
  const payments = order.payments || [];
  const alreadyVerified = () =>
    new PosError(
      "PAYMENT_ALREADY_VERIFIED",
      400,
      "Pembayaran QRIS untuk transaksi ini sudah terverifikasi.",
    );
  const conflict = () =>
    new PosError("PAYMENT_STATE_CONFLICT", 409, PAYMENT_STATE_CONFLICT_MESSAGE);
  const notQris = () =>
    new PosError("INVALID_PAYMENT_METHOD", 400, "Transaksi ini tidak menggunakan metode QRIS.");

  // Fallback legacy: order QRIS lama tanpa baris pembayaran.
  if (payments.length === 0) {
    if (order.paymentMethod !== "QRIS") {
      throw order.paymentMethod === "SPLIT" ? conflict() : notQris();
    }
    if (order.paymentStatus === "LUNAS") throw alreadyVerified();
    if (
      order.paymentStatus !== "PENDING_RECONCILIATION" &&
      order.paymentStatus !== "BELUM_LUNAS"
    ) {
      throw conflict();
    }
    return [];
  }

  // Kompatibilitas metode: createOrder hanya membuat baris CASH/QRIS dan menurunkan metode order
  // dari himpunan metode baris (semua CASH -> CASH, semua QRIS -> QRIS, campuran -> SPLIT).
  const lineMethods = new Set(payments.map((p) => p.paymentMethod));
  if ([...lineMethods].some((method) => method !== "CASH" && method !== "QRIS")) {
    throw conflict();
  }
  const derivedMethod = lineMethods.size > 1 ? "SPLIT" : [...lineMethods][0];
  if (derivedMethod !== order.paymentMethod) throw conflict();

  const qrisLines = payments.filter((p) => p.paymentMethod === "QRIS");
  if (qrisLines.length === 0) throw notQris();

  const consistent = payments.every(
    (p) => p.paymentStatus === "LUNAS" || isVerifiableQrisLine(p),
  );
  if (!consistent) throw conflict();

  const verifiable = qrisLines.filter(isVerifiableQrisLine);
  if (verifiable.length === 0) {
    if (order.paymentStatus === "LUNAS") throw alreadyVerified();
    throw conflict();
  }
  if (
    order.paymentStatus !== "PENDING_RECONCILIATION" &&
    order.paymentStatus !== "BELUM_LUNAS"
  ) {
    throw conflict();
  }
  return verifiable;
}

// Menilai apakah order boleh ditandai "belum diterima". Keputusan dibuat sebelum penulisan;
// mengembalikan baris QRIS pending yang ikut ditandai.
export function resolvePaymentNotReceived(order) {
  if (order.status === "CANCELLED") {
    throw new PosError(
      "ORDER_CANCELLED",
      409,
      "Transaksi ini sudah dibatalkan. Status pembayaran tidak dapat diubah.",
    );
  }
  if (order.paymentStatus === "LUNAS") {
    throw new PosError(
      "PAYMENT_ALREADY_VERIFIED",
      400,
      "Pembayaran transaksi ini sudah dinyatakan lunas.",
    );
  }
  if (order.paymentStatus !== "PENDING_RECONCILIATION") {
    throw new PosError("PAYMENT_STATE_CONFLICT", 409, PAYMENT_STATE_CONFLICT_MESSAGE);
  }
  return (order.payments || []).filter(
    (p) => p.paymentMethod === "QRIS" && p.paymentStatus === "PENDING_RECONCILIATION",
  );
}
