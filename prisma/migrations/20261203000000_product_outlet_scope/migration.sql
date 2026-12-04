-- Menu & harga khusus outlet (Owner Mitra) di samping produk global Admin Pusat.
-- Additive: kolom nullable + index + FK. Baris lama otomatis outletId = NULL
-- sehingga tetap berlaku sebagai produk global untuk semua outlet.

-- AlterTable
ALTER TABLE "Product" ADD COLUMN "outletId" TEXT;

-- CreateIndex
CREATE INDEX "Product_outletId_idx" ON "Product"("outletId");

-- AddForeignKey
ALTER TABLE "Product"
  ADD CONSTRAINT "Product_outletId_fkey"
  FOREIGN KEY ("outletId") REFERENCES "Outlet"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
