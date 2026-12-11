-- Keputusan Pra-UAT 07: hanya pengeluaran yang diambil dari laci kasir yang
-- memotong expected cash saat closing. Pengeluaran via transfer bank Owner
-- tetap tercatat sebagai biaya outlet, tetapi tidak menyentuh laci.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'ExpenseFundingSource') THEN
    CREATE TYPE "ExpenseFundingSource" AS ENUM ('DARI_LACI_KASIR', 'TRANSFER_BANK_OWNER');
  END IF;
END $$;

ALTER TABLE "Expense"
  ADD COLUMN IF NOT EXISTS "fundingSource" "ExpenseFundingSource" NOT NULL DEFAULT 'DARI_LACI_KASIR';

-- Keputusan Pra-UAT 03: verifikasi QRIS wajib menyertakan nomor referensi (RRN).
ALTER TABLE "OrderPayment"
  ADD COLUMN IF NOT EXISTS "referenceNumber" TEXT;
