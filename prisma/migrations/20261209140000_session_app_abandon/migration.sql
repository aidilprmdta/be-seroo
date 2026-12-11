-- Keputusan Pra-UAT OD-20/21: sesi Manager/Owner yang aplikasinya ditinggalkan
-- lebih dari 15 menit dicabut di server, bukan hanya dikunci di perangkat.
ALTER TABLE "AuthSession"
  ADD COLUMN IF NOT EXISTS "backgroundedAt" TIMESTAMP(3);
