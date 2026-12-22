-- AlterTable
ALTER TABLE "EosRound" ADD COLUMN     "suggestNote" TEXT,
ADD COLUMN     "suggestedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "EosSuggestion" (
    "id" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "roundId" TEXT NOT NULL,
    "percentOff" INTEGER,
    "reason" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EosSuggestion_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "EosSuggestion_roundId_idx" ON "EosSuggestion"("roundId");

-- CreateIndex
CREATE UNIQUE INDEX "EosSuggestion_itemId_roundId_key" ON "EosSuggestion"("itemId", "roundId");

-- AddForeignKey
ALTER TABLE "EosSuggestion" ADD CONSTRAINT "EosSuggestion_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "EosItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EosSuggestion" ADD CONSTRAINT "EosSuggestion_roundId_fkey" FOREIGN KEY ("roundId") REFERENCES "EosRound"("id") ON DELETE CASCADE ON UPDATE CASCADE;

