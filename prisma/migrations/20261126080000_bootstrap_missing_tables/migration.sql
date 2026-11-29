-- Bootstrap untuk tiga tabel dan tiga enum yang tidak pernah dibuat migration mana pun.
-- Urutan: setelah 20261117100000 (VALIDATE constraints), sebelum 20261126090000
-- (yang membuat unique index ShopeeFoodOrder_platformOrderId_key).
--
-- Mode:
--   A. Objek belum ada  -> dibuat dengan DDL yang cocok dengan schema.prisma dan
--      katalog database development.
--   B. Objek sudah ada  -> diverifikasi secara semantik (kolom, tipe, nullability,
--      default, index, constraint, label enum) terhadap definisi yang sama.
--   C. Objek ada tetapi berbeda/parsial -> RAISE EXCEPTION tanpa DROP/ALTER otomatis.
--
-- Unique index "ShopeeFoodOrder_platformOrderId_key" TIDAK dibuat di sini;
-- itu tetap tanggung jawab 20261126090000_shopee_platform_order_unique.

-- 1) Enum

DO $$
DECLARE
  actual text;
  expected text := 'PENDING,PICKED,DELIVERED,SETTLED,CANCELLED';
BEGIN
  IF to_regtype('"ShopeeFoodStatus"') IS NULL THEN
    CREATE TYPE "ShopeeFoodStatus" AS ENUM (
      'PENDING', 'PICKED', 'DELIVERED', 'SETTLED', 'CANCELLED'
    );
  ELSE
    SELECT string_agg(e.enumlabel, ',' ORDER BY e.enumsortorder)
      INTO actual
      FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
     WHERE t.typname = 'ShopeeFoodStatus'
       AND t.typnamespace = 'public'::regnamespace;
    IF actual IS DISTINCT FROM expected THEN
      RAISE EXCEPTION 'bootstrap: enum "ShopeeFoodStatus" mismatch (expected=%, actual=%)', expected, actual;
    END IF;
  END IF;
END $$;

DO $$
DECLARE
  actual text;
  expected text := 'PENDING,ACCEPTED,REJECTED,CONFIRMED';
BEGIN
  IF to_regtype('"ShiftHandoverStatus"') IS NULL THEN
    CREATE TYPE "ShiftHandoverStatus" AS ENUM (
      'PENDING', 'ACCEPTED', 'REJECTED', 'CONFIRMED'
    );
  ELSE
    SELECT string_agg(e.enumlabel, ',' ORDER BY e.enumsortorder)
      INTO actual
      FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
     WHERE t.typname = 'ShiftHandoverStatus'
       AND t.typnamespace = 'public'::regnamespace;
    IF actual IS DISTINCT FROM expected THEN
      RAISE EXCEPTION 'bootstrap: enum "ShiftHandoverStatus" mismatch (expected=%, actual=%)', expected, actual;
    END IF;
  END IF;
END $$;

DO $$
DECLARE
  actual text;
  expected text := 'PENDING,APPROVED,REJECTED,COMPLETED';
BEGIN
  IF to_regtype('"StockTransferStatus"') IS NULL THEN
    CREATE TYPE "StockTransferStatus" AS ENUM (
      'PENDING', 'APPROVED', 'REJECTED', 'COMPLETED'
    );
  ELSE
    SELECT string_agg(e.enumlabel, ',' ORDER BY e.enumsortorder)
      INTO actual
      FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
     WHERE t.typname = 'StockTransferStatus'
       AND t.typnamespace = 'public'::regnamespace;
    IF actual IS DISTINCT FROM expected THEN
      RAISE EXCEPTION 'bootstrap: enum "StockTransferStatus" mismatch (expected=%, actual=%)', expected, actual;
    END IF;
  END IF;
END $$;


-- 2) Tabel "ShopeeFoodOrder"

DO $$
DECLARE
  actual_cols text;
  expected_cols text := $sig$id:text:text:NO:|outletId:text:text:NO:|orderId:text:text:YES:|platformOrderId:text:text:NO:|platformStatus:USER-DEFINED:ShopeeFoodStatus:NO:'PENDING'::"ShopeeFoodStatus"|driverName:text:text:YES:|driverPhone:text:text:YES:|shipperName:text:text:YES:|shipperPhone:text:text:YES:|deliveryAddress:text:text:YES:|estimatedArrival:timestamp without time zone:timestamp:YES:|totalAmount:numeric:numeric:NO:|items:text:text:YES:|paymentMethod:USER-DEFINED:PaymentMethod:NO:'CASH'::"PaymentMethod"|paymentStatus:USER-DEFINED:PaymentStatus:NO:'RECORDED'::"PaymentStatus"|notes:text:text:YES:|pickedAt:timestamp without time zone:timestamp:YES:|deliveredAt:timestamp without time zone:timestamp:YES:|settledAt:timestamp without time zone:timestamp:YES:|cancelledAt:timestamp without time zone:timestamp:YES:|cancelledReason:text:text:YES:|createdAt:timestamp without time zone:timestamp:NO:CURRENT_TIMESTAMP|updatedAt:timestamp without time zone:timestamp:NO:$sig$;
  expected_idx record;
  expected_con record;
BEGIN
  IF to_regclass('public."ShopeeFoodOrder"') IS NULL THEN
    CREATE TABLE "ShopeeFoodOrder" (
      "id" TEXT NOT NULL,
      "outletId" TEXT NOT NULL,
      "orderId" TEXT,
      "platformOrderId" TEXT NOT NULL,
      "platformStatus" "ShopeeFoodStatus" NOT NULL DEFAULT 'PENDING',
      "driverName" TEXT,
      "driverPhone" TEXT,
      "shipperName" TEXT,
      "shipperPhone" TEXT,
      "deliveryAddress" TEXT,
      "estimatedArrival" TIMESTAMP(3),
      "totalAmount" DECIMAL(12,2) NOT NULL,
      "items" TEXT,
      "paymentMethod" "PaymentMethod" NOT NULL DEFAULT 'CASH',
      "paymentStatus" "PaymentStatus" NOT NULL DEFAULT 'RECORDED',
      "notes" TEXT,
      "pickedAt" TIMESTAMP(3),
      "deliveredAt" TIMESTAMP(3),
      "settledAt" TIMESTAMP(3),
      "cancelledAt" TIMESTAMP(3),
      "cancelledReason" TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP(3) NOT NULL,
      CONSTRAINT "ShopeeFoodOrder_pkey" PRIMARY KEY ("id")
    );
    CREATE UNIQUE INDEX "ShopeeFoodOrder_Order" ON "ShopeeFoodOrder"("orderId");
    CREATE INDEX "ShopeeFoodOrder_outletId_platformStatus_idx" ON "ShopeeFoodOrder"("outletId", "platformStatus");
    CREATE INDEX "ShopeeFoodOrder_outletId_createdAt_idx" ON "ShopeeFoodOrder"("outletId", "createdAt");
    ALTER TABLE "ShopeeFoodOrder" ADD CONSTRAINT "ShopeeFoodOrder_outletId_fkey"
      FOREIGN KEY ("outletId") REFERENCES "Outlet"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
    ALTER TABLE "ShopeeFoodOrder" ADD CONSTRAINT "ShopeeFoodOrder_orderId_fkey"
      FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  ELSE
    SELECT string_agg(c.column_name || ':' || c.data_type || ':' || c.udt_name || ':' || c.is_nullable || ':' || coalesce(c.column_default, ''), '|' ORDER BY c.ordinal_position)
      INTO actual_cols
      FROM information_schema.columns c
     WHERE c.table_schema = 'public' AND c.table_name = 'ShopeeFoodOrder';
    IF actual_cols IS DISTINCT FROM expected_cols THEN
      RAISE EXCEPTION 'bootstrap: "ShopeeFoodOrder" columns mismatch (expected=%, actual=%)', expected_cols, actual_cols;
    END IF;
  END IF;

  FOR expected_idx IN
    SELECT * FROM (VALUES
      ('ShopeeFoodOrder_Order', 'CREATE UNIQUE INDEX "ShopeeFoodOrder_Order" ON public."ShopeeFoodOrder" USING btree ("orderId")'),
      ('ShopeeFoodOrder_outletId_platformStatus_idx', 'CREATE INDEX "ShopeeFoodOrder_outletId_platformStatus_idx" ON public."ShopeeFoodOrder" USING btree ("outletId", "platformStatus")'),
      ('ShopeeFoodOrder_outletId_createdAt_idx', 'CREATE INDEX "ShopeeFoodOrder_outletId_createdAt_idx" ON public."ShopeeFoodOrder" USING btree ("outletId", "createdAt")')
    ) AS v(name, def)
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_indexes
       WHERE schemaname = 'public' AND tablename = 'ShopeeFoodOrder'
         AND indexname = expected_idx.name
         AND regexp_replace(indexdef, '\s+', ' ', 'g') = expected_idx.def
    ) THEN
      RAISE EXCEPTION 'bootstrap: "ShopeeFoodOrder" index % missing or different', expected_idx.name;
    END IF;
  END LOOP;

  FOR expected_con IN
    SELECT * FROM (VALUES
      ('ShopeeFoodOrder_pkey', 'PRIMARY KEY (id)'),
      ('ShopeeFoodOrder_outletId_fkey', 'FOREIGN KEY ("outletId") REFERENCES "Outlet"(id) ON UPDATE CASCADE ON DELETE RESTRICT'),
      ('ShopeeFoodOrder_orderId_fkey', 'FOREIGN KEY ("orderId") REFERENCES "Order"(id) ON UPDATE CASCADE ON DELETE CASCADE')
    ) AS v(name, def)
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
       WHERE conrelid = 'public."ShopeeFoodOrder"'::regclass
         AND conname = expected_con.name
         AND pg_get_constraintdef(oid) = expected_con.def
    ) THEN
      RAISE EXCEPTION 'bootstrap: "ShopeeFoodOrder" constraint % missing or different', expected_con.name;
    END IF;
  END LOOP;
END $$;

-- 3) Tabel "ShiftHandover"
-- Catatan: empat kolom (summary, cashHandover, checklistAgenda, checklistService)
-- sengaja TIDAK dibuat di sini karena migration 20261126100000 menambahkannya.
-- Bila kolom itu sudah ada (database hasil db push), keberadaannya diverifikasi
-- sebagai TEXT nullable, bukan dianggap konflik.

DO $$
DECLARE
  actual_cols text;
  expected_cols text := $sig$id:text:text:NO:|outletId:text:text:NO:|crewId:text:text:YES:|crewName:text:text:YES:|crewUserId:text:text:YES:|nextOutlet:text:text:NO:|handoverAt:timestamp without time zone:timestamp:NO:CURRENT_TIMESTAMP|status:USER-DEFINED:ShiftHandoverStatus:NO:'PENDING'::"ShiftHandoverStatus"|notes:text:text:YES:|acceptedAt:timestamp without time zone:timestamp:YES:|rejectedAt:timestamp without time zone:timestamp:YES:|rejectedReason:text:text:YES:|acceptedByUserId:text:text:YES:|createdAt:timestamp without time zone:timestamp:NO:CURRENT_TIMESTAMP|updatedAt:timestamp without time zone:timestamp:NO:$sig$;
  actual_late_cols text;
  expected_late_cols text := 'summary:text:YES|cashHandover:text:YES|checklistAgenda:text:YES|checklistService:text:YES';
  expected_idx record;
  expected_con record;
BEGIN
  IF to_regclass('public."ShiftHandover"') IS NULL THEN
    CREATE TABLE "ShiftHandover" (
      "id" TEXT NOT NULL,
      "outletId" TEXT NOT NULL,
      "crewId" TEXT,
      "crewName" TEXT,
      "crewUserId" TEXT,
      "nextOutlet" TEXT NOT NULL,
      "handoverAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "status" "ShiftHandoverStatus" NOT NULL DEFAULT 'PENDING',
      "notes" TEXT,
      "acceptedAt" TIMESTAMP(3),
      "rejectedAt" TIMESTAMP(3),
      "rejectedReason" TEXT,
      "acceptedByUserId" TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP(3) NOT NULL,
      CONSTRAINT "ShiftHandover_pkey" PRIMARY KEY ("id")
    );
    CREATE INDEX "ShiftHandover_outletId_status_idx" ON "ShiftHandover"("outletId", "status");
    CREATE INDEX "ShiftHandover_nextOutlet_status_idx" ON "ShiftHandover"("nextOutlet", "status");
    ALTER TABLE "ShiftHandover" ADD CONSTRAINT "ShiftHandover_outletId_fkey"
      FOREIGN KEY ("outletId") REFERENCES "Outlet"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
    ALTER TABLE "ShiftHandover" ADD CONSTRAINT "ShiftHandover_crewUserId_fkey"
      FOREIGN KEY ("crewUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  ELSE
    SELECT string_agg(c.column_name || ':' || c.data_type || ':' || c.udt_name || ':' || c.is_nullable || ':' || coalesce(c.column_default, ''), '|' ORDER BY c.ordinal_position)
      INTO actual_cols
      FROM information_schema.columns c
     WHERE c.table_schema = 'public' AND c.table_name = 'ShiftHandover'
       AND c.column_name NOT IN ('summary', 'cashHandover', 'checklistAgenda', 'checklistService');
    IF actual_cols IS DISTINCT FROM expected_cols THEN
      RAISE EXCEPTION 'bootstrap: "ShiftHandover" columns mismatch (expected=%, actual=%)', expected_cols, actual_cols;
    END IF;

    SELECT string_agg(c.column_name || ':' || c.data_type || ':' || c.is_nullable, '|' ORDER BY c.ordinal_position)
      INTO actual_late_cols
      FROM information_schema.columns c
     WHERE c.table_schema = 'public' AND c.table_name = 'ShiftHandover'
       AND c.column_name IN ('summary', 'cashHandover', 'checklistAgenda', 'checklistService');
    IF actual_late_cols IS NOT NULL AND actual_late_cols IS DISTINCT FROM expected_late_cols THEN
      RAISE EXCEPTION 'bootstrap: "ShiftHandover" kolom serah-terima tidak sesuai (expected=%, actual=%)', expected_late_cols, actual_late_cols;
    END IF;
  END IF;

  FOR expected_idx IN
    SELECT * FROM (VALUES
      ('ShiftHandover_outletId_status_idx', 'CREATE INDEX "ShiftHandover_outletId_status_idx" ON public."ShiftHandover" USING btree ("outletId", status)'),
      ('ShiftHandover_nextOutlet_status_idx', 'CREATE INDEX "ShiftHandover_nextOutlet_status_idx" ON public."ShiftHandover" USING btree ("nextOutlet", status)')
    ) AS v(name, def)
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_indexes
       WHERE schemaname = 'public' AND tablename = 'ShiftHandover'
         AND indexname = expected_idx.name
         AND regexp_replace(indexdef, '\s+', ' ', 'g') = expected_idx.def
    ) THEN
      RAISE EXCEPTION 'bootstrap: "ShiftHandover" index % missing or different', expected_idx.name;
    END IF;
  END LOOP;

  FOR expected_con IN
    SELECT * FROM (VALUES
      ('ShiftHandover_pkey', 'PRIMARY KEY (id)'),
      ('ShiftHandover_outletId_fkey', 'FOREIGN KEY ("outletId") REFERENCES "Outlet"(id) ON UPDATE CASCADE ON DELETE RESTRICT'),
      ('ShiftHandover_crewUserId_fkey', 'FOREIGN KEY ("crewUserId") REFERENCES "User"(id) ON UPDATE CASCADE ON DELETE RESTRICT')
    ) AS v(name, def)
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
       WHERE conrelid = 'public."ShiftHandover"'::regclass
         AND conname = expected_con.name
         AND pg_get_constraintdef(oid) = expected_con.def
    ) THEN
      RAISE EXCEPTION 'bootstrap: "ShiftHandover" constraint % missing or different', expected_con.name;
    END IF;
  END LOOP;
END $$;


-- 4) Tabel "OutletStockTransfer"

DO $$
DECLARE
  actual_cols text;
  expected_cols text := $sig$id:text:text:NO:|outletId:text:text:NO:|fromOutletId:text:text:NO:|toOutletId:text:text:NO:|requestedById:text:text:NO:|requestedByName:text:text:YES:|approvedById:text:text:YES:|approvedByName:text:text:YES:|status:USER-DEFINED:StockTransferStatus:NO:'PENDING'::"StockTransferStatus"|itemIds:ARRAY:_text:YES:|quantities:ARRAY:_text:YES:|totalQuantity:integer:int4:YES:|notes:text:text:YES:|requestedAt:timestamp without time zone:timestamp:NO:CURRENT_TIMESTAMP|approvedAt:timestamp without time zone:timestamp:YES:|cancelledAt:timestamp without time zone:timestamp:YES:|cancelledReason:text:text:YES:|createdAt:timestamp without time zone:timestamp:NO:CURRENT_TIMESTAMP|updatedAt:timestamp without time zone:timestamp:NO:$sig$;
  expected_idx record;
  expected_con record;
BEGIN
  IF to_regclass('public."OutletStockTransfer"') IS NULL THEN
    CREATE TABLE "OutletStockTransfer" (
      "id" TEXT NOT NULL,
      "outletId" TEXT NOT NULL,
      "fromOutletId" TEXT NOT NULL,
      "toOutletId" TEXT NOT NULL,
      "requestedById" TEXT NOT NULL,
      "requestedByName" TEXT,
      "approvedById" TEXT,
      "approvedByName" TEXT,
      "status" "StockTransferStatus" NOT NULL DEFAULT 'PENDING',
      "itemIds" TEXT[],
      "quantities" TEXT[],
      "totalQuantity" INTEGER,
      "notes" TEXT,
      "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "approvedAt" TIMESTAMP(3),
      "cancelledAt" TIMESTAMP(3),
      "cancelledReason" TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP(3) NOT NULL,
      CONSTRAINT "OutletStockTransfer_pkey" PRIMARY KEY ("id")
    );
    CREATE INDEX "OutletStockTransfer_outletId_status_idx" ON "OutletStockTransfer"("outletId", "status");
    CREATE INDEX "OutletStockTransfer_fromOutletId_toOutletId_status_idx" ON "OutletStockTransfer"("fromOutletId", "toOutletId", "status");
    ALTER TABLE "OutletStockTransfer" ADD CONSTRAINT "OutletStockTransfer_outletId_fkey"
      FOREIGN KEY ("outletId") REFERENCES "Outlet"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
    ALTER TABLE "OutletStockTransfer" ADD CONSTRAINT "OutletStockTransfer_FromOutlet"
      FOREIGN KEY ("fromOutletId") REFERENCES "Outlet"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    ALTER TABLE "OutletStockTransfer" ADD CONSTRAINT "OutletStockTransfer_ToOutlet"
      FOREIGN KEY ("toOutletId") REFERENCES "Outlet"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
    ALTER TABLE "OutletStockTransfer" ADD CONSTRAINT "OutletStockTransfer_RequestedBy"
      FOREIGN KEY ("requestedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
    ALTER TABLE "OutletStockTransfer" ADD CONSTRAINT "OutletStockTransfer_ApprovedBy"
      FOREIGN KEY ("approvedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  ELSE
    SELECT string_agg(c.column_name || ':' || c.data_type || ':' || c.udt_name || ':' || c.is_nullable || ':' || coalesce(c.column_default, ''), '|' ORDER BY c.ordinal_position)
      INTO actual_cols
      FROM information_schema.columns c
     WHERE c.table_schema = 'public' AND c.table_name = 'OutletStockTransfer';
    IF actual_cols IS DISTINCT FROM expected_cols THEN
      RAISE EXCEPTION 'bootstrap: "OutletStockTransfer" columns mismatch (expected=%, actual=%)', expected_cols, actual_cols;
    END IF;
  END IF;

  FOR expected_idx IN
    SELECT * FROM (VALUES
      ('OutletStockTransfer_outletId_status_idx', 'CREATE INDEX "OutletStockTransfer_outletId_status_idx" ON public."OutletStockTransfer" USING btree ("outletId", status)'),
      ('OutletStockTransfer_fromOutletId_toOutletId_status_idx', 'CREATE INDEX "OutletStockTransfer_fromOutletId_toOutletId_status_idx" ON public."OutletStockTransfer" USING btree ("fromOutletId", "toOutletId", status)')
    ) AS v(name, def)
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_indexes
       WHERE schemaname = 'public' AND tablename = 'OutletStockTransfer'
         AND indexname = expected_idx.name
         AND regexp_replace(indexdef, '\s+', ' ', 'g') = expected_idx.def
    ) THEN
      RAISE EXCEPTION 'bootstrap: "OutletStockTransfer" index % missing or different', expected_idx.name;
    END IF;
  END LOOP;

  FOR expected_con IN
    SELECT * FROM (VALUES
      ('OutletStockTransfer_pkey', 'PRIMARY KEY (id)'),
      ('OutletStockTransfer_outletId_fkey', 'FOREIGN KEY ("outletId") REFERENCES "Outlet"(id) ON UPDATE CASCADE ON DELETE RESTRICT'),
      ('OutletStockTransfer_FromOutlet', 'FOREIGN KEY ("fromOutletId") REFERENCES "Outlet"(id) ON UPDATE CASCADE ON DELETE CASCADE'),
      ('OutletStockTransfer_ToOutlet', 'FOREIGN KEY ("toOutletId") REFERENCES "Outlet"(id) ON UPDATE CASCADE ON DELETE RESTRICT'),
      ('OutletStockTransfer_RequestedBy', 'FOREIGN KEY ("requestedById") REFERENCES "User"(id) ON UPDATE CASCADE ON DELETE RESTRICT'),
      ('OutletStockTransfer_ApprovedBy', 'FOREIGN KEY ("approvedById") REFERENCES "User"(id) ON UPDATE CASCADE ON DELETE RESTRICT')
    ) AS v(name, def)
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
       WHERE conrelid = 'public."OutletStockTransfer"'::regclass
         AND conname = expected_con.name
         AND pg_get_constraintdef(oid) = expected_con.def
    ) THEN
      RAISE EXCEPTION 'bootstrap: "OutletStockTransfer" constraint % missing or different', expected_con.name;
    END IF;
  END LOOP;
END $$;

