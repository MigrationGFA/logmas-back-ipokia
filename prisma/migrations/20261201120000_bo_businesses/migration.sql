-- Business Owner (BO) services and the registered business directory
-- (Dec 1, 2026). BO services bill a registered Business on a fixed
-- treasurer price at a set billing frequency; businesses carry no
-- portal account, so invoices and reminders hang off this record.
-- The business_created audit action is added for the creation log.

-- CreateEnum
CREATE TYPE "BillingFrequency" AS ENUM ('WEEKLY', 'MONTHLY', 'YEARLY');

-- CreateEnum
CREATE TYPE "CacType" AS ENUM ('BN', 'RC', 'IT', 'NONE');

ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'business_created';

-- AlterTable
ALTER TABLE "services" ADD COLUMN "boOnly" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "billingFrequency" "BillingFrequency";

-- AlterTable
ALTER TABLE "applications" ADD COLUMN "businessId" TEXT;

-- CreateTable
CREATE TABLE "businesses" (
    "id" TEXT NOT NULL,
    "businessName" TEXT NOT NULL,
    "contactName" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "email" TEXT,
    "alternatePhone" TEXT,
    "address" TEXT NOT NULL,
    "wardId" TEXT,
    "natureOfBusiness" TEXT NOT NULL,
    "cacType" "CacType" NOT NULL DEFAULT 'NONE',
    "cacNumber" TEXT,
    "tin" TEXT,
    "serviceId" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "lastInvoiceAt" TIMESTAMP(3),
    "lastPaidAt" TIMESTAMP(3),
    "nextDueAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "businesses_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "business_reminder_logs" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "invoiceId" TEXT,
    "channel" TEXT NOT NULL,
    "trigger" TEXT NOT NULL,
    "sentById" TEXT,
    "status" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "business_reminder_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "applications_businessId_idx" ON "applications"("businessId");

-- CreateIndex
CREATE INDEX "businesses_serviceId_idx" ON "businesses"("serviceId");

-- CreateIndex
CREATE INDEX "businesses_createdById_idx" ON "businesses"("createdById");

-- CreateIndex
CREATE INDEX "businesses_phone_idx" ON "businesses"("phone");

-- CreateIndex
CREATE INDEX "business_reminder_logs_businessId_idx" ON "business_reminder_logs"("businessId");

-- AddForeignKey
ALTER TABLE "applications" ADD CONSTRAINT "applications_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "businesses" ADD CONSTRAINT "businesses_wardId_fkey" FOREIGN KEY ("wardId") REFERENCES "wards"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "businesses" ADD CONSTRAINT "businesses_serviceId_fkey" FOREIGN KEY ("serviceId") REFERENCES "services"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "businesses" ADD CONSTRAINT "businesses_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "business_reminder_logs" ADD CONSTRAINT "business_reminder_logs_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "business_reminder_logs" ADD CONSTRAINT "business_reminder_logs_sentById_fkey" FOREIGN KEY ("sentById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
