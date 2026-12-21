-- AlterTable
ALTER TABLE "EosSale" ADD COLUMN     "elasticity" DECIMAL(4,2) NOT NULL DEFAULT 2;

-- AlterTable
ALTER TABLE "EosItem" ADD COLUMN     "currentPercent" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "gender" TEXT;

