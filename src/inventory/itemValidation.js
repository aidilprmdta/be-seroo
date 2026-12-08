// itemValidation.js — validasi murni master bahan baku (InventoryItem).
import { z } from "zod";
import { InventoryError } from "./errors.js";

const name = z.string().trim().min(2).max(120);
const unit = z.string().trim().min(1).max(24);

const createSchema = z.object({ name, unit }).strict();
const updateSchema = z
  .object({ name: name.optional(), unit: unit.optional(), isActive: z.boolean().optional() })
  .strict();

function parse(schema, body) {
  try {
    return schema.parse(body);
  } catch (err) {
    if (err instanceof z.ZodError) {
      throw new InventoryError("VALIDATION_ERROR", 400, err.issues[0].message);
    }
    throw err;
  }
}

export function parseCreateItem(body) {
  const payload = parse(createSchema, body);
  if (Object.keys(payload).length === 0) {
    throw new InventoryError("VALIDATION_ERROR", 400, "Nama dan satuan bahan wajib diisi.");
  }
  return payload;
}

export function parseUpdateItem(body) {
  const payload = parse(updateSchema, body);
  if (Object.keys(payload).length === 0) {
    throw new InventoryError("VALIDATION_ERROR", 400, "Tidak ada perubahan yang dikirim.");
  }
  return payload;
}
