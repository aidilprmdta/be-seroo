-- Sinkronisasi indeks: hasil `prisma migrate deploy` harus identik dengan
-- prisma/schema.prisma. Selisih ini terdeteksi lewat
-- `prisma migrate diff --from-url <db> --to-schema-datamodel prisma/schema.prisma`
-- pada database kosong yang baru dimigrasi (indeks saja, tanpa perubahan data).
-- `Order_outletId_orderNumber_key` sengaja dipertahankan: dibuat oleh migration
-- init, dideklarasikan ulang di schema (`@@unique([outletId, orderNumber])`),
-- dan menjadi jaminan nomor struk unik per outlet (dipakai di receipt dan
-- StockMovement.referenceCode).
DROP INDEX IF EXISTS "ClosingHistory_closingId_version_key";
DROP INDEX IF EXISTS "Order_crewId_idx";
DROP INDEX IF EXISTS "Order_outletId_createdAt_idx";
DROP INDEX IF EXISTS "OrderItem_orderId_idx";
DROP INDEX IF EXISTS "OrderItemAddOn_orderItemId_idx";
DROP INDEX IF EXISTS "RecipeItem_inventoryItemId_idx";

CREATE INDEX IF NOT EXISTS "CashOpening_outletId_periodKey_idx" ON "CashOpening"("outletId", "periodKey");
CREATE INDEX IF NOT EXISTS "ClosingHistory_closingId_version_idx" ON "ClosingHistory"("closingId", "version");
CREATE INDEX IF NOT EXISTS "ClosingRecord_outletId_closingType_periodKey_idx" ON "ClosingRecord"("outletId", "closingType", "periodKey");

ALTER INDEX IF EXISTS "OutletStockRequest_outletId_requestedById_clientTransactionId_k" RENAME TO "OutletStockRequest_outletId_requestedById_clientTransaction_key";
