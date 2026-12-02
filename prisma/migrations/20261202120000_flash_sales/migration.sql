◇ injected env (38) from .env.local // tip: ◈ encrypted .env [www.dotenvx.com]
-- CreateEnum
CREATE TYPE "FlashSaleState" AS ENUM ('DRAFT', 'SCHEDULED', 'STARTING', 'LIVE', 'ENDING', 'ENDED', 'CANCELLED');

-- CreateTable
CREATE TABLE "FlashSale" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "percentOff" INTEGER NOT NULL,
    "rounding" INTEGER NOT NULL DEFAULT 10,
    "channels" TEXT[],
    "selection" JSONB NOT NULL,
    "tagsAdd" TEXT[],
    "tagsRemove" TEXT[],
    "state" "FlashSaleState" NOT NULL DEFAULT 'DRAFT',
    "sitooPricelistId" INTEGER,
    "sitooVoucherId" INTEGER,
    "sitooTag" TEXT,
    "sitooResult" TEXT,
    "claimedUntil" TIMESTAMP(3),
    "startedAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),
    "lastResult" TEXT,
    "createdBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FlashSale_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FlashSaleProduct" (
    "id" TEXT NOT NULL,
    "saleId" TEXT NOT NULL,
    "shopifyProductId" TEXT,
    "groupKey" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "handle" TEXT,
    "tagsAdded" TEXT[],
    "tagsRemoved" TEXT[],
    "state" TEXT NOT NULL DEFAULT 'PENDING',
    "note" TEXT,

    CONSTRAINT "FlashSaleProduct_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FlashSaleVariant" (
    "id" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "sku" TEXT NOT NULL,
    "shopifyVariantId" TEXT,
    "origPrice" DECIMAL(14,2),
    "origCompareAt" DECIMAL(14,2),
    "salePrice" DECIMAL(14,2),
    "sitooPrice" DECIMAL(14,2),
    "sitooSalePrice" DECIMAL(14,2),

    CONSTRAINT "FlashSaleVariant_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "FlashSale_state_startsAt_idx" ON "FlashSale"("state", "startsAt");

-- CreateIndex
CREATE INDEX "FlashSale_state_endsAt_idx" ON "FlashSale"("state", "endsAt");

-- CreateIndex
CREATE UNIQUE INDEX "FlashSaleProduct_saleId_groupKey_key" ON "FlashSaleProduct"("saleId", "groupKey");

-- CreateIndex
CREATE INDEX "FlashSaleVariant_productId_idx" ON "FlashSaleVariant"("productId");

-- CreateIndex
CREATE INDEX "FlashSaleVariant_sku_idx" ON "FlashSaleVariant"("sku");

-- AddForeignKey
ALTER TABLE "FlashSaleProduct" ADD CONSTRAINT "FlashSaleProduct_saleId_fkey" FOREIGN KEY ("saleId") REFERENCES "FlashSale"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FlashSaleVariant" ADD CONSTRAINT "FlashSaleVariant_productId_fkey" FOREIGN KEY ("productId") REFERENCES "FlashSaleProduct"("id") ON DELETE CASCADE ON UPDATE CASCADE;

