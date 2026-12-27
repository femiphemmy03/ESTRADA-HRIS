-- CreateEnum
CREATE TYPE "PayrollMode" AS ENUM ('CALCULATED', 'SHEET');

-- The earlier per-client rates table is replaced by ClientPayrollConfig (no built-in default rates any more).
ALTER TABLE "PayrollSheetRates" DROP CONSTRAINT IF EXISTS "PayrollSheetRates_clientId_fkey";
DROP TABLE IF EXISTS "PayrollSheetRates";

-- AlterTable
ALTER TABLE "PayrollRun" ADD COLUMN     "sheetConfirmedAt" TIMESTAMP(3),
ADD COLUMN     "sheetConfirmedById" TEXT;

-- AlterTable
ALTER TABLE "StatutoryRemittanceLine" ADD COLUMN     "meta" JSONB;

-- CreateTable
CREATE TABLE "ClientPayrollConfig" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "mode" "PayrollMode" NOT NULL DEFAULT 'CALCULATED',
    "employerCode" TEXT,
    "erPensionPct" DOUBLE PRECISION,
    "itfPct" DOUBLE PRECISION,
    "nsitfPct" DOUBLE PRECISION,
    "groupLifePct" DOUBLE PRECISION,
    "mgmtFeePct" DOUBLE PRECISION,
    "invoiceBasis" TEXT NOT NULL DEFAULT 'EMOLUMENT',
    "vatPct" DOUBLE PRECISION,
    "componentSplit" JSONB,
    "updatedById" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ClientPayrollConfig_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ClientPayrollConfig_clientId_key" ON "ClientPayrollConfig"("clientId");

-- AddForeignKey
ALTER TABLE "ClientPayrollConfig" ADD CONSTRAINT "ClientPayrollConfig_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
