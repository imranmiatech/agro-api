-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "bkashPaymentId" TEXT,
ADD COLUMN     "bkashTrxId" TEXT;

-- AlterTable
ALTER TABLE "soil_test_requests" ADD COLUMN     "bkashPaymentId" TEXT,
ADD COLUMN     "bkashTrxId" TEXT;

-- AlterTable
ALTER TABLE "transactions" ADD COLUMN     "bkashPaymentId" TEXT,
ADD COLUMN     "bkashTrxId" TEXT,
ADD COLUMN     "paymentGateway" TEXT NOT NULL DEFAULT 'STRIPE',
ADD COLUMN     "payoutMethod" TEXT NOT NULL DEFAULT 'STRIPE',
ADD COLUMN     "payoutReference" TEXT;

-- AlterTable
ALTER TABLE "vendor_profiles" ADD COLUMN     "bkashNumber" TEXT;

-- CreateTable
CREATE TABLE "saved_bkash_accounts" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "accountHolderName" TEXT NOT NULL,
    "phoneNumber" TEXT NOT NULL,
    "maskedPhone" TEXT NOT NULL,
    "accountType" TEXT NOT NULL DEFAULT 'Personal',
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "isVerified" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "saved_bkash_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "saved_bkash_accounts_userId_idx" ON "saved_bkash_accounts"("userId");

-- CreateIndex
CREATE INDEX "orders_bkashPaymentId_idx" ON "orders"("bkashPaymentId");

-- CreateIndex
CREATE INDEX "soil_test_requests_bkashPaymentId_idx" ON "soil_test_requests"("bkashPaymentId");

-- CreateIndex
CREATE UNIQUE INDEX "transactions_bkashPaymentId_key" ON "transactions"("bkashPaymentId");

-- CreateIndex
CREATE INDEX "transactions_paymentGateway_idx" ON "transactions"("paymentGateway");

-- AddForeignKey
ALTER TABLE "saved_bkash_accounts" ADD CONSTRAINT "saved_bkash_accounts_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
