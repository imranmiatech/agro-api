import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { StripeService } from './stripe.service.js';
import { BkashService } from './bkash.service.js';
import { MailService } from '../mail/mail.service.js';
import { NotificationService } from '../notification/notification.service.js';
import { SaveCardDto } from './dto/save-card.dto.js';
import { SaveBkashAccountDto } from './dto/save-bkash-account.dto.js';
import { CreatePaymentDto } from './dto/create-payment.dto.js';
import {
  CreateBkashPaymentDto,
  RefundBkashPaymentDto,
} from './dto/bkash-payment.dto.js';
import { UpdateCommissionDto } from './dto/update-commission.dto.js';
import {
  NotificationType,
  OrderStatus,
  PaymentStatus,
  PayoutStatus,
  Role,
} from '../generated/prisma/enums.js';
import type { AuthenticatedUser } from '../auth/guards/jwt-auth.guard.js';

@Injectable()
export class BillingService implements OnModuleInit {
  private readonly logger = new Logger(BillingService.name);
  private payoutInterval: NodeJS.Timeout | null = null;
  private readonly inFlightBkashExecutions = new Map<string, Promise<any>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly stripeService: StripeService,
    private readonly bkashService: BkashService,
    private readonly mailService: MailService,
    private readonly notificationService: NotificationService,
  ) {}

  onModuleInit() {
    // Initial check for any pending payouts that matured while the server was restarting
    this.processPendingPayoutsCron().catch((err) =>
      this.logger.error(`Initial pending payout sweep error: ${err.message}`),
    );

    // Periodic sweep every 60 seconds for due 10-minute vendor payouts
    this.payoutInterval = setInterval(() => {
      this.processPendingPayoutsCron().catch((err) =>
        this.logger.error(`Periodic pending payout sweep error: ${err.message}`),
      );
    }, 60 * 1000);
  }

  /**
   * Retrieves current platform commission percentage from database settings (default 5%)
   */
  async getCommissionRate(): Promise<number> {
    try {
      const setting = await this.prisma.platformSetting.findUnique({
        where: { key: 'commission_percentage' },
      });
      if (setting && !isNaN(Number(setting.value))) {
        return Math.max(0, Math.min(100, Number(setting.value)));
      }
    } catch {
      // fallback
    }
    return 5.0; // default 5%
  }

  /**
   * Retrieves commission settings details for Admin UI
   */
  async getCommissionSettings() {
    const rate = await this.getCommissionRate();
    const setting = await this.prisma.platformSetting.findUnique({
      where: { key: 'commission_percentage' },
    });
    return {
      commissionPercentage: rate,
      payoutDelayMinutes: 10,
      supportedGateways: ['Stripe', 'bKash'],
      description:
        'Platform commission fee retained by Admin on Stripe & bKash product sales. Remaining balance is automatically paid out to the vendor in 10 minutes.',
      updatedAt: setting?.updatedAt || new Date(),
    };
  }

  /**
   * Updates and fixes the platform commission percentage in Admin settings
   */
  async updateCommissionRate(user: AuthenticatedUser, dto: UpdateCommissionDto) {
    if (user.role !== Role.ADMIN) {
      throw new ForbiddenException(
        'Only platform administrators can configure commission settings',
      );
    }

    const rate = Number(dto.commissionPercentage);
    const updated = await this.prisma.platformSetting.upsert({
      where: { key: 'commission_percentage' },
      update: {
        value: rate.toString(),
        description: 'Admin platform commission percentage',
      },
      create: {
        key: 'commission_percentage',
        value: rate.toString(),
        description: 'Admin platform commission percentage',
      },
    });

    this.logger.log(`Admin ${user.email} updated platform commission rate to ${rate}%`);

    return {
      message: 'Platform commission setting updated successfully',
      commissionPercentage: rate,
      payoutDelayMinutes: 10,
      updatedAt: updated.updatedAt,
    };
  }

  // =========================================================================
  // STRIPE SAVED CARDS (ADMIN & VENDOR)
  // =========================================================================

  /**
   * 1. Get all saved cards for the authenticated Admin or Vendor.
   */
  async getSavedCards(user: AuthenticatedUser) {
    const cards = await this.prisma.savedCard.findMany({
      where: { userId: user.id },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }],
    });

    return cards.map((card) => ({
      id: card.id,
      cardholderName: card.cardholderName,
      cardNumber: `•••• •••• •••• ${card.last4}`,
      rawLast4: card.last4,
      expiry: card.expiry,
      cardType: card.brand as 'Visa' | 'Mastercard',
      isDefault: card.isDefault,
      createdAt: card.createdAt,
    }));
  }

  /**
   * 2. Save and securely tokenize a payment card for Admin or Vendor.
   */
  async saveCard(user: AuthenticatedUser, dto: SaveCardDto) {
    const dbUser = await this.prisma.user.findUnique({
      where: { id: user.id },
      select: { id: true, email: true, name: true, stripeCustomerId: true },
    });

    if (!dbUser) {
      throw new NotFoundException('User account not found');
    }

    const stripeCustomerId = await this.stripeService.getOrCreateCustomer(dbUser);
    if (!dbUser.stripeCustomerId) {
      await this.prisma.user.update({
        where: { id: user.id },
        data: { stripeCustomerId },
      });
    }

    const [monthStr, yearStr] = dto.expiry.split('/');
    const expMonth = parseInt(monthStr, 10);
    const fullYear = parseInt(`20${yearStr}`, 10);

    const cleanNumber = dto.cardNumber.replace(/\D/g, '');
    const last4 = cleanNumber.slice(-4);

    let brand = 'Visa';
    if (cleanNumber.startsWith('34') || cleanNumber.startsWith('37')) {
      brand = 'Amex';
    } else if (cleanNumber.startsWith('5') || cleanNumber.startsWith('2')) {
      brand = 'Mastercard';
    }

    let stripePaymentMethodId: string | null = null;
    try {
      const pm = await this.stripeService.createAndAttachPaymentMethod(
        stripeCustomerId,
        {
          number: cleanNumber,
          expMonth,
          expYear: fullYear,
          cvc: dto.cvv,
          name: dto.cardholderName.trim(),
        },
      );
      stripePaymentMethodId = pm.id;
      if (pm.card?.brand) {
        brand =
          pm.card.brand.charAt(0).toUpperCase() + pm.card.brand.slice(1);
      }
    } catch (error: any) {
      this.logger.warn(
        `Stripe live tokenization note: ${error.message}. Saving vault record.`,
      );
      stripePaymentMethodId = `pm_sim_${Date.now()}`;
    }

    const existingCardsCount = await this.prisma.savedCard.count({
      where: { userId: user.id },
    });

    const shouldBeDefault = dto.isDefault ?? existingCardsCount === 0;

    if (shouldBeDefault) {
      await this.prisma.savedCard.updateMany({
        where: { userId: user.id },
        data: { isDefault: false },
      });
    }

    const saved = await this.prisma.savedCard.create({
      data: {
        userId: user.id,
        cardholderName: dto.cardholderName.trim(),
        brand,
        last4,
        expiry: dto.expiry.trim(),
        expiryMonth: expMonth,
        expiryYear: fullYear,
        stripePaymentMethodId,
        isDefault: shouldBeDefault,
      },
    });

    return {
      id: saved.id,
      cardholderName: saved.cardholderName,
      cardNumber: `•••• •••• •••• ${saved.last4}`,
      rawLast4: saved.last4,
      expiry: saved.expiry,
      cardType: saved.brand as 'Visa' | 'Mastercard' | 'Amex',
      isDefault: saved.isDefault,
      createdAt: saved.createdAt,
    };
  }

  /**
   * 3. Set a card as the default settlement payment method.
   */
  async setDefaultCard(user: AuthenticatedUser, cardId: string) {
    const card = await this.prisma.savedCard.findFirst({
      where: { id: cardId, userId: user.id },
    });

    if (!card) {
      throw new NotFoundException('Payment card not found');
    }

    await this.prisma.$transaction([
      this.prisma.savedCard.updateMany({
        where: { userId: user.id },
        data: { isDefault: false },
      }),
      this.prisma.savedCard.update({
        where: { id: cardId },
        data: { isDefault: true },
      }),
    ]);

    return this.getSavedCards(user);
  }

  /**
   * 4. Delete a saved payment card.
   */
  async deleteCard(user: AuthenticatedUser, cardId: string) {
    const card = await this.prisma.savedCard.findFirst({
      where: { id: cardId, userId: user.id },
    });

    if (!card) {
      throw new NotFoundException('Payment card not found');
    }

    if (
      card.stripePaymentMethodId &&
      !card.stripePaymentMethodId.startsWith('pm_sim_')
    ) {
      await this.stripeService.detachPaymentMethod(card.stripePaymentMethodId);
    }

    await this.prisma.savedCard.delete({
      where: { id: cardId },
    });

    if (card.isDefault) {
      const remaining = await this.prisma.savedCard.findFirst({
        where: { userId: user.id },
        orderBy: { createdAt: 'desc' },
      });
      if (remaining) {
        await this.prisma.savedCard.update({
          where: { id: remaining.id },
          data: { isDefault: true },
        });
      }
    }

    return {
      message: 'Card deleted successfully',
      remainingCards: await this.getSavedCards(user),
    };
  }

  // =========================================================================
  // BKASH SAVED WALLETS / ACCOUNTS (ADMIN & VENDOR)
  // =========================================================================

  private normalizeBdPhone(phone: string): string {
    const digits = String(phone || '').replace(/\D/g, '');
    if (digits.startsWith('8801') && digits.length === 13) {
      return digits.slice(2);
    }
    if (digits.startsWith('01') && digits.length === 11) {
      return digits;
    }
    throw new BadRequestException(
      'Invalid bKash phone number. Please provide an 11-digit Bangladeshi number (e.g. 01770618575).',
    );
  }

  private maskBdPhone(phone: string): string {
    if (phone.length < 7) return phone;
    return `${phone.slice(0, 3)} •••• ${phone.slice(-4)}`;
  }

  private async syncVendorBkashNumber(userId: string) {
    const vendor = await this.prisma.vendorProfile.findUnique({
      where: { userId },
      select: { id: true },
    });
    if (!vendor) return;

    const defaultWallet = await this.prisma.savedBkashAccount.findFirst({
      where: { userId },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }],
      select: { phoneNumber: true },
    });

    await this.prisma.vendorProfile.update({
      where: { id: vendor.id },
      data: { bkashNumber: defaultWallet?.phoneNumber || null },
    });
  }

  async getSavedBkashAccounts(user: AuthenticatedUser) {
    const accounts = await this.prisma.savedBkashAccount.findMany({
      where: { userId: user.id },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }],
    });

    return accounts.map((acc) => ({
      id: acc.id,
      accountHolderName: acc.accountHolderName,
      phoneNumber: acc.phoneNumber,
      maskedPhone: acc.maskedPhone,
      accountType: acc.accountType as 'Personal' | 'Merchant' | 'Agent',
      isDefault: acc.isDefault,
      isVerified: acc.isVerified,
      createdAt: acc.createdAt,
    }));
  }

  async saveBkashAccount(user: AuthenticatedUser, dto: SaveBkashAccountDto) {
    const dbUser = await this.prisma.user.findUnique({
      where: { id: user.id },
      select: { id: true, role: true },
    });
    if (!dbUser) {
      throw new NotFoundException('User account not found');
    }

    const normalizedPhone = this.normalizeBdPhone(dto.phoneNumber);
    const maskedPhone = this.maskBdPhone(normalizedPhone);
    const accountType =
      dto.accountType || (user.role === Role.ADMIN ? 'Merchant' : 'Personal');

    const existingCount = await this.prisma.savedBkashAccount.count({
      where: { userId: user.id },
    });

    const shouldBeDefault = dto.isDefault ?? existingCount === 0;

    if (shouldBeDefault) {
      await this.prisma.savedBkashAccount.updateMany({
        where: { userId: user.id },
        data: { isDefault: false },
      });
    }

    const existingSamePhone = await this.prisma.savedBkashAccount.findFirst({
      where: { userId: user.id, phoneNumber: normalizedPhone },
    });

    let saved;
    if (existingSamePhone) {
      saved = await this.prisma.savedBkashAccount.update({
        where: { id: existingSamePhone.id },
        data: {
          accountHolderName: dto.accountHolderName.trim(),
          accountType,
          isDefault: shouldBeDefault || existingSamePhone.isDefault,
          maskedPhone,
        },
      });
    } else {
      saved = await this.prisma.savedBkashAccount.create({
        data: {
          userId: user.id,
          accountHolderName: dto.accountHolderName.trim(),
          phoneNumber: normalizedPhone,
          maskedPhone,
          accountType,
          isDefault: shouldBeDefault,
          isVerified: true,
        },
      });
    }

    await this.syncVendorBkashNumber(user.id);

    return {
      id: saved.id,
      accountHolderName: saved.accountHolderName,
      phoneNumber: saved.phoneNumber,
      maskedPhone: saved.maskedPhone,
      accountType: saved.accountType as 'Personal' | 'Merchant' | 'Agent',
      isDefault: saved.isDefault,
      isVerified: saved.isVerified,
      createdAt: saved.createdAt,
    };
  }

  async setDefaultBkashAccount(user: AuthenticatedUser, accountId: string) {
    const account = await this.prisma.savedBkashAccount.findFirst({
      where: { id: accountId, userId: user.id },
    });
    if (!account) {
      throw new NotFoundException('bKash account not found');
    }

    await this.prisma.$transaction([
      this.prisma.savedBkashAccount.updateMany({
        where: { userId: user.id },
        data: { isDefault: false },
      }),
      this.prisma.savedBkashAccount.update({
        where: { id: accountId },
        data: { isDefault: true },
      }),
    ]);

    await this.syncVendorBkashNumber(user.id);

    return this.getSavedBkashAccounts(user);
  }

  async deleteBkashAccount(user: AuthenticatedUser, accountId: string) {
    const account = await this.prisma.savedBkashAccount.findFirst({
      where: { id: accountId, userId: user.id },
    });
    if (!account) {
      throw new NotFoundException('bKash account not found');
    }

    await this.prisma.savedBkashAccount.delete({
      where: { id: accountId },
    });

    if (account.isDefault) {
      const remaining = await this.prisma.savedBkashAccount.findFirst({
        where: { userId: user.id },
        orderBy: { createdAt: 'desc' },
      });
      if (remaining) {
        await this.prisma.savedBkashAccount.update({
          where: { id: remaining.id },
          data: { isDefault: true },
        });
      }
    }

    await this.syncVendorBkashNumber(user.id);

    return {
      message: 'bKash account removed successfully',
      remainingAccounts: await this.getSavedBkashAccounts(user),
    };
  }

  getBkashGatewayStatus() {
    return this.bkashService.getGatewayStatus();
  }

  // =========================================================================
  // STRIPE MARKETPLACE PAYMENT & PAYOUT
  // =========================================================================

  async createPaymentAndSchedulePayout(
    user: AuthenticatedUser | null,
    dto: CreatePaymentDto,
  ) {
    const vendorProfile = await this.prisma.vendorProfile.findFirst({
      where: {
        OR: [{ id: dto.vendorId }, { userId: dto.vendorId }],
      },
      select: {
        id: true,
        businessName: true,
        businessEmail: true,
        stripeAccountId: true,
      },
    });

    if (!vendorProfile) {
      throw new NotFoundException(`Vendor not found with ID ${dto.vendorId}`);
    }

    const amount = Number(dto.amount);
    const currency = (dto.currency || 'usd').toLowerCase();

    const commissionRate = await this.getCommissionRate();
    const commissionFee = Number(((amount * commissionRate) / 100).toFixed(2));
    const vendorAmount = Number((amount - commissionFee).toFixed(2));

    const paymentIntent = await this.stripeService.createPaymentIntent({
      amount,
      currency,
      paymentMethodId: dto.paymentMethodId,
      orderId: dto.orderId,
      customerEmail: dto.customerEmail || user?.email,
      commissionFee,
      vendorAmount,
      vendorId: vendorProfile.id,
    });

    const payoutScheduledAt = new Date(Date.now() + 10 * 60 * 1000);

    const transaction = await this.prisma.transaction.create({
      data: {
        orderId: dto.orderId || `ORD-${Date.now()}`,
        customerEmail: dto.customerEmail || user?.email || null,
        vendorId: vendorProfile.id,
        totalAmount: amount,
        currency,
        commissionFee,
        vendorAmount,
        paymentGateway: 'STRIPE',
        payoutMethod: 'STRIPE',
        stripePaymentId: paymentIntent.id,
        status: PaymentStatus.SUCCEEDED,
        payoutStatus: PayoutStatus.PENDING,
        payoutScheduledAt,
      },
    });

    this.scheduleVendorPayoutTimer(transaction.id, 10 * 60 * 1000);

    this.logger.log(
      `Stripe Payment Intent ${paymentIntent.id} created: Total ${amount} ${currency.toUpperCase()}. Admin ${commissionRate}% fee: ${commissionFee}. Vendor payout ${vendorAmount} scheduled in 10 minutes.`,
    );

    return {
      message: 'Payment received successfully on admin account',
      transactionId: transaction.id,
      orderId: transaction.orderId,
      paymentGateway: 'STRIPE',
      totalAmount: amount,
      currency,
      commissionFee,
      adminShare: `${commissionFee} (${currency.toUpperCase()} - ${commissionRate}% fee)`,
      vendorAmount,
      vendorShare: `${vendorAmount} (${currency.toUpperCase()} - payout scheduled in 10 min)`,
      payoutScheduledAt,
      clientSecret: paymentIntent.client_secret,
    };
  }

  // =========================================================================
  // BKASH DIRECT PAYMENT, UNIFIED EXECUTE & CANCEL
  // =========================================================================

  /**
   * Initiates a direct marketplace bKash Tokenized Checkout payment (mirrors Stripe /billing/pay).
   */
  async createBkashPaymentAndSchedulePayout(
    user: AuthenticatedUser | null,
    dto: CreateBkashPaymentDto,
  ) {
    const vendorProfile = await this.prisma.vendorProfile.findFirst({
      where: {
        OR: [{ id: dto.vendorId }, { userId: dto.vendorId }],
      },
      select: {
        id: true,
        businessName: true,
        businessEmail: true,
        bkashNumber: true,
      },
    });

    if (!vendorProfile) {
      throw new NotFoundException(`Vendor not found with ID ${dto.vendorId}`);
    }

    const amount = Number(dto.amount);
    const commissionRate = await this.getCommissionRate();
    const commissionFee = Number(((amount * commissionRate) / 100).toFixed(2));
    const vendorAmount = Number((amount - commissionFee).toFixed(2));
    const invoiceNumber = dto.orderId || `BK-ORD-${Date.now()}`;

    const clientBaseUrl = (
      process.env.CLIENT_URL ||
      process.env.FRONTEND_URL ||
      'http://localhost:5174'
    ).replace(/\/+$/, '');
    const callbackURL = (
      dto.callbackUrl || `${clientBaseUrl}/payment/bkash/callback`
    ).split('?')[0];

    const bkashRes = await this.bkashService.createPayment({
      amount,
      merchantInvoiceNumber: invoiceNumber,
      callbackURL,
      payerReference: dto.payerReference || '01770618575',
    });

    const transaction = await this.prisma.transaction.create({
      data: {
        orderId: invoiceNumber,
        customerEmail: dto.customerEmail || user?.email || null,
        vendorId: vendorProfile.id,
        totalAmount: amount,
        currency: 'bdt',
        commissionFee,
        vendorAmount,
        paymentGateway: 'BKASH',
        payoutMethod: 'BKASH',
        bkashPaymentId: bkashRes.paymentID,
        status: PaymentStatus.PENDING,
        payoutStatus: PayoutStatus.PENDING,
      },
    });

    return {
      message: 'bKash checkout session created successfully',
      transactionId: transaction.id,
      orderId: transaction.orderId,
      paymentGateway: 'BKASH',
      paymentID: bkashRes.paymentID,
      bkashURL: bkashRes.bkashURL,
      totalAmount: amount,
      currency: 'bdt',
      commissionFee,
      vendorAmount,
    };
  }

  /**
   * Formats an Order record into the exact response shape expected by AgroAi & Agroai-admin.
   */
  private formatOrderForClient(order: any) {
    const formattedDate = order.createdAt
      ? new Date(order.createdAt).toLocaleString('en-GB', {
          day: '2-digit',
          month: 'short',
          year: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
          hour12: true,
        })
      : '';

    const s = String(order.status || '')
      .trim()
      .toUpperCase()
      .replace(/[\s-]+/g, '_');
    let canonicalStatus = 'New';
    if (s === 'PROCESSING' || s === 'CONFIRMED') canonicalStatus = 'Processing';
    else if (s === 'DELIVERY_SENT' || s === 'IN_TRANSIT' || s === 'SHIPPED')
      canonicalStatus = 'Delivery Sent';
    else if (s === 'COMPLETED' || s === 'DELIVERED')
      canonicalStatus = 'Completed';
    else if (s === 'CANCELLED' || s === 'CANCELED')
      canonicalStatus = 'Cancelled';

    return {
      id: order.id,
      orderNumber: order.orderNumber,
      orderDate: formattedDate,
      customerName: order.customerName,
      customerEmail: order.customerEmail,
      customerPhone: order.customerPhone,
      deliveryAddress: order.deliveryAddress,
      district: order.district,
      upazila: order.upazila,
      city: order.city,
      postalCode: order.postalCode,
      notes: order.notes,
      paymentMethod: order.paymentMethod,
      paymentStatus:
        order.paymentStatus === 'SUCCEEDED' ? 'Paid' : 'Pending Payment',
      status: canonicalStatus,
      rawStatus: order.status,
      subtotal: order.subtotal,
      deliveryFee: order.deliveryFee,
      discount: order.discount,
      total: order.total,
      transactionId:
        order.transactionId || order.bkashTrxId || order.stripePaymentIntentId,
      bkashPaymentId: order.bkashPaymentId || null,
      bkashTrxId: order.bkashTrxId || null,
      courierName: order.courierName || 'KrishiKunjo Cold-Chain Logistics',
      trackingNumber:
        order.trackingNumber ||
        `KK-TRK-${order.orderNumber.replace(/[^0-9]/g, '') || '9921'}`,
      estimatedDelivery: order.estimatedDelivery || '2-3 Business Days',
      trackingMilestones: order.trackingMilestones || [],
      isDeleted: Boolean(order.isDeleted),
      deletedAt: order.deletedAt || null,
      items: (order.items || []).map((item: any) => ({
        id: item.id,
        productId: item.productId,
        productName: item.productName,
        productImage: item.productImage,
        category: item.category || 'General Agriculture',
        sku: item.sku || 'KK-AGRO-ITEM',
        price: item.price,
        quantity: item.quantity,
        deliveryCharge: item.deliveryCharge || 0,
        vendorId: item.vendorId || null,
        total: item.price * item.quantity,
      })),
      createdAt: order.createdAt,
      updatedAt: order.updatedAt,
    };
  }

  private formatSoilTestForClient(r: any) {
    const formattedRequestDate = r.requestDate
      ? new Date(r.requestDate).toLocaleDateString('en-GB', {
          day: '2-digit',
          month: 'short',
          year: 'numeric',
        })
      : '';
    const formattedCompletedDate = r.completedDate
      ? new Date(r.completedDate).toLocaleDateString('en-GB', {
          day: '2-digit',
          month: 'short',
          year: 'numeric',
        })
      : undefined;

    return {
      id: r.requestNumber || r.id,
      requestNumber: r.requestNumber,
      dbId: r.id,
      farmerName: r.farmerName,
      phone: r.phone,
      email: r.email || undefined,
      district: r.district,
      upazila: r.upazila,
      villagePlot: r.villagePlot,
      landArea: r.landArea,
      targetCrop: r.targetCrop,
      soilProblems: r.soilProblems || undefined,
      packageId: r.packageId,
      packageName: r.packageName,
      amount: Number(r.amount),
      pickupMethod: r.pickupMethod,
      paymentMethod: r.paymentMethod,
      transactionId: r.transactionId || r.bkashTrxId || undefined,
      bkashPaymentId: r.bkashPaymentId || undefined,
      bkashTrxId: r.bkashTrxId || undefined,
      paymentStatus: r.paymentStatus || 'Paid',
      status: r.status,
      requestDate: formattedRequestDate,
      completedDate: formattedCompletedDate,
      labReport: r.labReport || undefined,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    };
  }

  /**
   * Idempotent unified bKash Execute handler for Orders, Soil Tests, and Direct Billing Transactions.
   * Coalesces concurrent requests for the same paymentID (protects against React StrictMode double calls).
   */
  async executeBkashPaymentUnified(paymentID: string) {
    const key = paymentID.trim();
    const existingPromise = this.inFlightBkashExecutions.get(key);
    if (existingPromise) {
      return existingPromise;
    }

    const work = this.runExecuteBkashPaymentUnified(key).finally(() => {
      this.inFlightBkashExecutions.delete(key);
    });

    this.inFlightBkashExecutions.set(key, work);
    return work;
  }

  private async runExecuteBkashPaymentUnified(paymentID: string) {
    // 1. Check Order
    const order = await this.prisma.order.findFirst({
      where: { bkashPaymentId: paymentID },
      include: { items: true },
    });

    if (order) {
      if (order.paymentStatus === PaymentStatus.SUCCEEDED) {
        return {
          type: 'ORDER',
          alreadyProcessed: true,
          order: this.formatOrderForClient(order),
          bkash: {
            paymentID,
            trxID: order.bkashTrxId || order.transactionId || '',
            transactionStatus: 'Completed',
            amount: String(order.total),
            currency: 'BDT',
          },
        };
      }

      const bkashResult = await this.bkashService.executePayment(paymentID);
      const nowFormatted = new Date().toLocaleString('en-GB', {
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: true,
      });

      const updatedMilestones = Array.isArray(order.trackingMilestones)
        ? (order.trackingMilestones as any[]).map((m, idx) => {
            if (idx === 0) return { ...m, completed: true, current: false };
            if (idx === 1)
              return {
                ...m,
                completed: true,
                current: true,
                timestamp: nowFormatted,
              };
            return m;
          })
        : order.trackingMilestones;

      const updatedOrder = await this.prisma.order.update({
        where: { id: order.id },
        data: {
          paymentMethod: 'bKash',
          paymentStatus: PaymentStatus.SUCCEEDED,
          status: OrderStatus.CONFIRMED,
          transactionId: bkashResult.trxID,
          bkashTrxId: bkashResult.trxID,
          trackingMilestones: updatedMilestones as any,
        },
        include: { items: true },
      });

      // Record automated vendor settlements immediately upon bKash payment confirmation
      const vendorTotals = new Map<string, number>();
      for (const item of updatedOrder.items) {
        if (item.vendorId) {
          const itemTotal = Number(item.price) * Number(item.quantity);
          vendorTotals.set(
            item.vendorId,
            (vendorTotals.get(item.vendorId) || 0) + itemTotal,
          );
        }
      }

      const vendorIdsList = Array.from(vendorTotals.keys());
      for (let i = 0; i < vendorIdsList.length; i++) {
        const vendorId = vendorIdsList[i];
        const vendorSum = vendorTotals.get(vendorId) || 0;
        try {
          await this.recordOrderSettlement({
            orderId: updatedOrder.orderNumber,
            customerEmail: updatedOrder.customerEmail,
            vendorId,
            totalAmount: vendorSum,
            currency: 'bdt',
            paymentGateway: 'BKASH',
            bkashPaymentId: i === 0 ? paymentID : undefined,
            bkashTrxId: bkashResult.trxID,
          });
        } catch (e: any) {
          this.logger.error(
            `Failed to record bKash settlement for order #${updatedOrder.orderNumber}: ${e.message}`,
          );
        }
      }

      // Notify Admin & involved Vendors
      void this.notificationService.notifyRole(Role.ADMIN, {
        type: NotificationType.ORDER,
        title: `New bKash Order #${updatedOrder.orderNumber}`,
        message: `${updatedOrder.customerName} paid ৳${Number(updatedOrder.total).toLocaleString()} via bKash (TrxID: ${bkashResult.trxID}).`,
        link: '/admin/orders',
        referenceId: updatedOrder.id,
      });

      for (const vendorId of vendorIdsList) {
        void this.notificationService.notifyVendor(vendorId, {
          type: NotificationType.ORDER,
          title: `New Paid bKash Order #${updatedOrder.orderNumber}`,
          message: `${updatedOrder.customerName} paid via bKash (TrxID: ${bkashResult.trxID}). Ready to prepare shipment.`,
          link: '/vendor/orders',
          referenceId: updatedOrder.id,
        });
      }

      return {
        type: 'ORDER',
        alreadyProcessed: false,
        order: this.formatOrderForClient(updatedOrder),
        bkash: bkashResult,
      };
    }

    // 2. Check Soil Test Request
    const soilTest = await this.prisma.soilTestRequest.findFirst({
      where: { bkashPaymentId: paymentID },
    });

    if (soilTest) {
      if (soilTest.paymentStatus === 'Paid') {
        return {
          type: 'SOIL_TEST',
          alreadyProcessed: true,
          soilTest: this.formatSoilTestForClient(soilTest),
          bkash: {
            paymentID,
            trxID: soilTest.bkashTrxId || soilTest.transactionId || '',
            transactionStatus: 'Completed',
            amount: String(soilTest.amount),
            currency: 'BDT',
          },
        };
      }

      const bkashResult = await this.bkashService.executePayment(paymentID);

      const updatedSoilTest = await this.prisma.soilTestRequest.update({
        where: { id: soilTest.id },
        data: {
          paymentMethod: 'bKash',
          paymentStatus: 'Paid',
          transactionId: bkashResult.trxID,
          bkashTrxId: bkashResult.trxID,
        },
      });

      if (updatedSoilTest.email) {
        this.mailService
          .sendSoilTestBookedEmail(
            updatedSoilTest.email,
            updatedSoilTest.farmerName,
            updatedSoilTest.requestNumber,
            updatedSoilTest.packageName,
            updatedSoilTest.amount,
            updatedSoilTest.district,
            updatedSoilTest.upazila,
            bkashResult.trxID,
            'bKash',
          )
          .catch((err) => {
            this.logger.error(
              `Failed to send soil test bKash email to ${updatedSoilTest.email}: ${err.message}`,
            );
          });
      }

      void this.notificationService.notifyRole(Role.EXPERT, {
        type: NotificationType.SOIL_TEST,
        title: `New Soil Test Request #${updatedSoilTest.requestNumber}`,
        message: `${updatedSoilTest.farmerName} (${updatedSoilTest.district}) booked "${updatedSoilTest.packageName}" via bKash.`,
        link: '/expert/soil-tests',
        referenceId: updatedSoilTest.id,
      });

      void this.notificationService.notifyRole(Role.ADMIN, {
        type: NotificationType.SOIL_TEST,
        title: `Soil Test Paid via bKash #${updatedSoilTest.requestNumber}`,
        message: `${updatedSoilTest.farmerName} paid ৳${Number(updatedSoilTest.amount).toLocaleString()} via bKash (TrxID: ${bkashResult.trxID}).`,
        link: '/admin/overview',
        referenceId: updatedSoilTest.id,
      });

      return {
        type: 'SOIL_TEST',
        alreadyProcessed: false,
        soilTest: this.formatSoilTestForClient(updatedSoilTest),
        bkash: bkashResult,
      };
    }

    // 3. Check Direct Billing Transaction
    const tx = await this.prisma.transaction.findFirst({
      where: { bkashPaymentId: paymentID },
    });

    if (tx) {
      if (tx.status === PaymentStatus.SUCCEEDED) {
        return {
          type: 'TRANSACTION',
          alreadyProcessed: true,
          transaction: tx,
          bkash: {
            paymentID,
            trxID: tx.bkashTrxId || '',
            transactionStatus: 'Completed',
            amount: String(tx.totalAmount),
            currency: 'BDT',
          },
        };
      }

      const bkashResult = await this.bkashService.executePayment(paymentID);
      const payoutScheduledAt = new Date(Date.now() + 10 * 60 * 1000);

      const updatedTx = await this.prisma.transaction.update({
        where: { id: tx.id },
        data: {
          status: PaymentStatus.SUCCEEDED,
          bkashTrxId: bkashResult.trxID,
          payoutScheduledAt,
        },
      });

      this.scheduleVendorPayoutTimer(updatedTx.id, 10 * 60 * 1000);

      return {
        type: 'TRANSACTION',
        alreadyProcessed: false,
        transaction: updatedTx,
        bkash: bkashResult,
      };
    }

    // 4. Direct standalone execution fallback (e.g., Swagger/dev testing)
    const bkashResult = await this.bkashService.executePayment(paymentID);
    return {
      type: 'DIRECT',
      alreadyProcessed: false,
      bkash: bkashResult,
    };
  }

  /**
   * Handles cancelled or failed bKash checkout callbacks cleanly.
   */
  async cancelBkashPaymentUnified(paymentID: string, status = 'cancel') {
    const key = paymentID.trim();
    const order = await this.prisma.order.findFirst({
      where: { bkashPaymentId: key },
    });

    if (order) {
      if (order.paymentStatus !== PaymentStatus.SUCCEEDED) {
        await this.prisma.order.update({
          where: { id: order.id },
          data: {
            paymentStatus: PaymentStatus.FAILED,
            status: OrderStatus.CANCELLED,
            notes: `${order.notes ? order.notes + ' | ' : ''}bKash payment ${status}`,
          },
        });
      }
      return {
        type: 'ORDER',
        cancelled: true,
        status,
        orderId: order.id,
        orderNumber: order.orderNumber,
      };
    }

    const soilTest = await this.prisma.soilTestRequest.findFirst({
      where: { bkashPaymentId: key },
    });

    if (soilTest) {
      if (soilTest.paymentStatus !== 'Paid') {
        await this.prisma.soilTestRequest.delete({
          where: { id: soilTest.id },
        });
      }
      return {
        type: 'SOIL_TEST',
        cancelled: true,
        status,
        requestNumber: soilTest.requestNumber,
      };
    }

    const tx = await this.prisma.transaction.findFirst({
      where: { bkashPaymentId: key },
    });

    if (tx && tx.status !== PaymentStatus.SUCCEEDED) {
      await this.prisma.transaction.update({
        where: { id: tx.id },
        data: { status: PaymentStatus.FAILED },
      });
      return {
        type: 'TRANSACTION',
        cancelled: true,
        status,
        transactionId: tx.id,
      };
    }

    return {
      type: 'UNKNOWN',
      cancelled: true,
      status,
    };
  }

  async queryBkashPayment(paymentID: string) {
    return this.bkashService.queryPayment(paymentID);
  }

  async searchBkashTransaction(trxID: string) {
    return this.bkashService.searchTransaction(trxID);
  }

  async refundBkashPayment(user: AuthenticatedUser, dto: RefundBkashPaymentDto) {
    if (user.role !== Role.ADMIN) {
      throw new ForbiddenException(
        'Only platform administrators can issue bKash refunds',
      );
    }

    return this.bkashService.refundPayment({
      paymentID: dto.paymentID,
      trxID: dto.trxID,
      amount: dto.amount,
      reason: dto.reason,
      sku: dto.sku,
    });
  }

  // =========================================================================
  // UNIFIED ORDER SETTLEMENT & 10-MINUTE VENDOR PAYOUT ENGINE
  // =========================================================================

  /**
   * Records an order settlement when paid online (Stripe/bKash) or delivered (COD).
   * Admin receives funds; retains admin commission %; queues vendor payout for 10 minutes later.
   */
  async recordOrderSettlement(params: {
    orderId: string;
    customerEmail?: string;
    vendorId: string;
    totalAmount: number;
    currency?: string;
    paymentGateway?: 'STRIPE' | 'BKASH' | 'COD';
    stripePaymentId?: string;
    bkashPaymentId?: string;
    bkashTrxId?: string;
  }) {
    // Check if already recorded for this order + vendor
    const existingForVendor = await this.prisma.transaction.findFirst({
      where: {
        OR: [
          { orderId: params.orderId, vendorId: params.vendorId },
          {
            orderId: `${params.orderId}-${params.vendorId.slice(0, 6)}`,
            vendorId: params.vendorId,
          },
        ],
      },
    });

    if (existingForVendor) {
      return existingForVendor;
    }

    // Handle multi-vendor orders safely without violating orderId @unique constraint
    let uniqueOrderKey = params.orderId;
    const existingAnyVendor = await this.prisma.transaction.findUnique({
      where: { orderId: params.orderId },
      select: { id: true },
    });
    if (existingAnyVendor) {
      uniqueOrderKey = `${params.orderId}-${params.vendorId.slice(0, 6)}`;
    }

    const rate = await this.getCommissionRate();
    const commissionFee = Number(((params.totalAmount * rate) / 100).toFixed(2));
    const vendorAmount = Number((params.totalAmount - commissionFee).toFixed(2));
    const payoutScheduledAt = new Date(Date.now() + 10 * 60 * 1000);

    const paymentGateway = params.paymentGateway || 'STRIPE';

    // Determine payout method: bKash orders pay out via bKash (or if vendor has default bKash for COD)
    let payoutMethod: 'STRIPE' | 'BKASH' =
      paymentGateway === 'BKASH' ? 'BKASH' : 'STRIPE';

    if (paymentGateway === 'COD') {
      const vendor = await this.prisma.vendorProfile.findUnique({
        where: { id: params.vendorId },
        select: { bkashNumber: true },
      });
      if (vendor?.bkashNumber) {
        payoutMethod = 'BKASH';
      }
    }

    const tx = await this.prisma.transaction.create({
      data: {
        orderId: uniqueOrderKey,
        customerEmail: params.customerEmail || null,
        vendorId: params.vendorId,
        totalAmount: params.totalAmount,
        currency: params.currency || 'bdt',
        commissionFee,
        vendorAmount,
        paymentGateway,
        payoutMethod,
        stripePaymentId: params.stripePaymentId || null,
        bkashPaymentId: params.bkashPaymentId || null,
        bkashTrxId: params.bkashTrxId || null,
        status: PaymentStatus.SUCCEEDED,
        payoutStatus: PayoutStatus.PENDING,
        payoutScheduledAt,
      },
    });

    this.scheduleVendorPayoutTimer(tx.id, 10 * 60 * 1000);
    this.logger.log(
      `Order #${params.orderId} [${paymentGateway}] settlement created: ${params.totalAmount} ${(params.currency || 'bdt').toUpperCase()} (Admin ${rate}% fee: ${commissionFee}, Vendor: ${vendorAmount} via ${payoutMethod}). Automated payout scheduled in 10 minutes.`,
    );

    return tx;
  }

  /**
   * Sweeps and executes any mature vendor payouts whose 10-minute timer has expired.
   */
  async processPendingPayoutsCron() {
    const now = new Date();
    const dueTxs = await this.prisma.transaction.findMany({
      where: {
        status: PaymentStatus.SUCCEEDED,
        payoutStatus: PayoutStatus.PENDING,
        payoutScheduledAt: { lte: now },
      },
      take: 50,
    });

    if (dueTxs.length > 0) {
      this.logger.log(`Executing ${dueTxs.length} due 10-minute vendor payouts...`);
      for (const tx of dueTxs) {
        try {
          await this.executeVendorPayout(tx.id);
        } catch (e: any) {
          this.logger.error(
            `Error processing payout for tx ${tx.id}: ${e.message}`,
          );
        }
      }
    }
  }

  private scheduleVendorPayoutTimer(transactionId: string, delayMs: number) {
    setTimeout(async () => {
      try {
        await this.executeVendorPayout(transactionId);
      } catch (err: any) {
        this.logger.error(`Error during automated vendor payout: ${err.message}`);
      }
    }, delayMs);
  }

  /**
   * Executes the Vendor Payout via Stripe OR bKash depending on gateway / vendor preference.
   */
  async executeVendorPayout(transactionId: string) {
    const tx = await this.prisma.transaction.findUnique({
      where: { id: transactionId },
      include: {
        vendor: {
          select: {
            id: true,
            userId: true,
            businessName: true,
            stripeAccountId: true,
            bkashNumber: true,
          },
        },
      },
    });

    if (
      !tx ||
      tx.status !== PaymentStatus.SUCCEEDED ||
      tx.payoutStatus === PayoutStatus.COMPLETED
    ) {
      return tx;
    }

    await this.prisma.transaction.update({
      where: { id: transactionId },
      data: { payoutStatus: PayoutStatus.PROCESSING },
    });

    let useBkash =
      tx.payoutMethod === 'BKASH' || tx.paymentGateway === 'BKASH';
    let vendorBkashNumber = tx.vendor?.bkashNumber || null;

    if (!vendorBkashNumber && tx.vendor?.userId) {
      const savedWallet = await this.prisma.savedBkashAccount.findFirst({
        where: { userId: tx.vendor.userId },
        orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }],
        select: { phoneNumber: true },
      });
      if (savedWallet) {
        vendorBkashNumber = savedWallet.phoneNumber;
      }
    }

    let transferResult: { success: boolean; transferId?: string; error?: string };

    if (useBkash) {
      transferResult = await this.bkashService.transferToVendor({
        vendorAmount: tx.vendorAmount,
        currency: tx.currency,
        vendorBkashNumber,
        vendorBusinessName: tx.vendor?.businessName,
        transactionId: tx.id,
      });
    } else {
      transferResult = await this.stripeService.transferToVendor({
        vendorAmount: tx.vendorAmount,
        currency: tx.currency,
        vendorStripeAccountId: tx.vendor?.stripeAccountId,
        vendorBusinessName: tx.vendor?.businessName,
        transactionId: tx.id,
      });
    }

    if (transferResult.success) {
      const updated = await this.prisma.transaction.update({
        where: { id: transactionId },
        data: {
          payoutMethod: useBkash ? 'BKASH' : 'STRIPE',
          payoutReference: transferResult.transferId || null,
          payoutStatus: PayoutStatus.COMPLETED,
          payoutCompletedAt: new Date(),
        },
      });

      this.logger.log(
        `Automated Vendor Payout Completed [${useBkash ? 'bKash' : 'Stripe'}]: ${tx.vendorAmount} ${tx.currency.toUpperCase()} sent to Vendor ${tx.vendor?.businessName || tx.vendorId}`,
      );

      return updated;
    } else {
      const failed = await this.prisma.transaction.update({
        where: { id: transactionId },
        data: { payoutStatus: PayoutStatus.FAILED },
      });
      this.logger.error(
        `Automated vendor payout failed for transaction ${tx.id}`,
      );
      return failed;
    }
  }

  /**
   * Allows Admin to immediately trigger a pending vendor payout (useful in dev/support).
   */
  async triggerVendorPayoutNow(user: AuthenticatedUser, transactionId: string) {
    if (user.role !== Role.ADMIN) {
      throw new ForbiddenException(
        'Only platform administrators can manually release payouts',
      );
    }

    const tx = await this.prisma.transaction.findUnique({
      where: { id: transactionId },
    });
    if (!tx) {
      throw new NotFoundException('Transaction not found');
    }

    return this.executeVendorPayout(transactionId);
  }

  /**
   * List transactions / settlement history for Admin or Vendor (includes Stripe & bKash details).
   */
  async getTransactions(user: AuthenticatedUser) {
    const where: any = {};

    if (user.role === Role.VENDOR) {
      const vendorProfile = await this.prisma.vendorProfile.findUnique({
        where: { userId: user.id },
        select: { id: true },
      });
      if (vendorProfile) {
        where.vendorId = vendorProfile.id;
      }
    }

    return this.prisma.transaction.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      include: {
        vendor: {
          select: {
            id: true,
            businessName: true,
            businessEmail: true,
            bkashNumber: true,
          },
        },
      },
    });
  }

  /**
   * Handle Stripe Webhook Events.
   */
  async handleWebhook(rawBody: Buffer | string, signature: string) {
    const event = this.stripeService.constructWebhookEvent(rawBody, signature);

    if (event.type === 'payment_intent.succeeded') {
      const paymentIntent = event.data.object as any;
      const tx = await this.prisma.transaction.findFirst({
        where: { stripePaymentId: paymentIntent.id },
      });

      if (tx && tx.payoutStatus === PayoutStatus.PENDING) {
        this.logger.log(
          `Stripe webhook: PaymentIntent ${paymentIntent.id} confirmed.`,
        );
      }
    }

    return { received: true };
  }
}
