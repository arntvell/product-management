-- CreateEnum
CREATE TYPE "EosSaleState" AS ENUM ('DRAFT', 'ACTIVE', 'ENDING', 'ENDED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "EosRoundState" AS ENUM ('DRAFT', 'SCHEDULED', 'LIVE', 'DONE');

-- CreateTable
CREATE TABLE "EosSale" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "endsAt" TIMESTAMP(3),
    "rounding" INTEGER NOT NULL DEFAULT 10,
    "channels" TEXT[],
    "tagsAdd" TEXT[],
    "state" "EosSaleState" NOT NULL DEFAULT 'DRAFT',
    "sitooPricelistId" INTEGER,
    "sitooVoucherId" INTEGER,
    "sitooTag" TEXT,
    "sitooResult" TEXT,
    "syncRequested" BOOLEAN NOT NULL DEFAULT false,
    "claimedUntil" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),
    "lastResult" TEXT,
    "candidatesAt" TIMESTAMP(3),
    "createdBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EosSale_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EosRound" (
    "id" TEXT NOT NULL,
    "saleId" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "name" TEXT,
    "startsAt" TIMESTAMP(3),
    "state" "EosRoundState" NOT NULL DEFAULT 'DRAFT',
    "startedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EosRound_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EosItem" (
    "id" TEXT NOT NULL,
    "saleId" TEXT NOT NULL,
    "colorwayId" TEXT NOT NULL,
    "colorwaySku" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "brand" TEXT NOT NULL,
    "season" TEXT,
    "category" TEXT,
    "imageRef" TEXT,
    "fullPrice" DECIMAL(14,2),
    "shopifyProductId" TEXT,
    "reason" TEXT NOT NULL,
    "storeStock" INTEGER NOT NULL DEFAULT 0,
    "warehouseStock" INTEGER NOT NULL DEFAULT 0,
    "soldStores" INTEGER NOT NULL DEFAULT 0,
    "soldOnline" INTEGER NOT NULL DEFAULT 0,
    "excluded" BOOLEAN NOT NULL DEFAULT false,
    "stale" BOOLEAN NOT NULL DEFAULT false,
    "appliedPercent" INTEGER,
    "pushState" TEXT,
    "pushNote" TEXT,
    "tagsAdded" TEXT[],
    "pushedAt" TIMESTAMP(3),

    CONSTRAINT "EosItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EosDiscount" (
    "id" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "roundId" TEXT NOT NULL,
    "percentOff" INTEGER NOT NULL,
    "updatedBy" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EosDiscount_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EosVariant" (
    "id" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "sku" TEXT NOT NULL,
    "shopifyVariantId" TEXT,
    "origPrice" DECIMAL(14,2),
    "origCompareAt" DECIMAL(14,2),
    "salePrice" DECIMAL(14,2),
    "pendingPrice" DECIMAL(14,2),
    "pendingRestore" BOOLEAN NOT NULL DEFAULT false,
    "sitooSalePrice" DECIMAL(14,2),

    CONSTRAINT "EosVariant_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "EosSale_state_idx" ON "EosSale"("state");

-- CreateIndex
CREATE UNIQUE INDEX "EosRound_saleId_number_key" ON "EosRound"("saleId", "number");

-- CreateIndex
CREATE INDEX "EosItem_saleId_brand_idx" ON "EosItem"("saleId", "brand");

-- CreateIndex
CREATE UNIQUE INDEX "EosItem_saleId_colorwayId_key" ON "EosItem"("saleId", "colorwayId");

-- CreateIndex
CREATE INDEX "EosDiscount_roundId_idx" ON "EosDiscount"("roundId");

-- CreateIndex
CREATE UNIQUE INDEX "EosDiscount_itemId_roundId_key" ON "EosDiscount"("itemId", "roundId");

-- CreateIndex
CREATE INDEX "EosVariant_sku_idx" ON "EosVariant"("sku");

-- CreateIndex
CREATE UNIQUE INDEX "EosVariant_itemId_sku_key" ON "EosVariant"("itemId", "sku");

-- AddForeignKey
ALTER TABLE "EosRound" ADD CONSTRAINT "EosRound_saleId_fkey" FOREIGN KEY ("saleId") REFERENCES "EosSale"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EosItem" ADD CONSTRAINT "EosItem_saleId_fkey" FOREIGN KEY ("saleId") REFERENCES "EosSale"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EosDiscount" ADD CONSTRAINT "EosDiscount_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "EosItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EosDiscount" ADD CONSTRAINT "EosDiscount_roundId_fkey" FOREIGN KEY ("roundId") REFERENCES "EosRound"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EosVariant" ADD CONSTRAINT "EosVariant_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "EosItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

