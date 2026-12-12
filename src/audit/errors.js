import { AppError } from "../core/AppError.js";

export class AuditError extends AppError {}

export function auditNotFound() {
  return new AuditError("NOT_FOUND", 404, "Catatan audit tidak ditemukan.");
}
