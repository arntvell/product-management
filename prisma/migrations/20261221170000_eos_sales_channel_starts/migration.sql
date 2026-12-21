-- AlterTable
ALTER TABLE "EosSale" ADD COLUMN     "onlineRound" INTEGER,
ADD COLUMN     "storesRound" INTEGER;

-- AlterTable
ALTER TABLE "EosRound" ADD COLUMN     "storesStartsAt" TIMESTAMP(3);

