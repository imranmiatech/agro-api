import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { StripeService } from '../billing/stripe.service.js';
import { BkashService } from '../billing/bkash.service.js';
import { BillingService } from '../billing/billing.service.js';
import { NotificationService } from '../notification/notification.service.js';
import { CreateOrderDto } from './dto/create-order.dto.js';
import { UpdateOrderStatusDto } from './dto/update-order-status.dto.js';
import { QueryOrderDto } from './dto/query-order.dto.js';
import { Role, OrderStatus, PaymentStatus, ProductStatus, NotificationType } from '../generated/prisma/enums.js';

@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly stripeService: StripeService,
    private readonly bkashService: BkashService,
    private readonly billingService: BillingService,
    private readonly notificationService: NotificationService,
  ) {}

  /**
   * Unifies and maps database OrderStatus enum to the 5 canonical order statuses:
   * 'New' | 'Processing' | 'Delivery Sent' | 'Completed' | 'Cancelled'
   */
  public toCanonicalStatus(
    status: any,
  ): 'New' | 'Processing' | 'Delivery Sent' | 'Completed' | 'Cancelled' {
    const s = String(status || '').trim().toUpperCase().replace(/[\s-]+/g, '_');
    if (s === 'PROCESSING' || s === 'CONFIRMED') return 'Processing';
    if (s === 'DELIVERY_SENT' || s === 'IN_TRANSIT' || s === 'SHIPPED') return 'Delivery Sent';
    if (s === 'COMPLETED' || s === 'DELIVERED') return 'Completed';
    if (s === 'CANCELLED' || s === 'CANCELED') return 'Cancelled';
    return 'New'; // PENDING or default
  }

  /**
   * Helper to format order for API response matching client expectations
   */
  private formatOrder(order: any) {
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
      paymentStatus: order.paymentStatus === 'SUCCEEDED' ? 'Paid' : 'Pending Payment',
      status: this.toCanonicalStatus(order.status),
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
      trackingNumber: order.trackingNumber || `KK-TRK-${order.orderNumber.replace(/[^0-9]/g, '') || '9921'}`,
      estimatedDelivery: order.estimatedDelivery || '2-3 Business Days',
      trackingMilestones: order.trackingMilestones || [],
      isDeleted: Boolean((order as any).isDeleted),
      deletedAt: (order as any).deletedAt || null,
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

  /**
   * Generates a collision-resistant, dynamic, unique order number (e.g., KK-ORD-261026-89243)
   * and verifies against the database to guarantee uniqueness and prevent P2002 errors.
   */
  private async generateUniqueOrderNumber(): Promise<string> {
    const now = new Date();
    const yy = String(now.getFullYear()).slice(-2);
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const dd = String(now.getDate()).padStart(2, '0');
    const datePrefix = `${yy}${mm}${dd}`;

    let isUnique = false;
    let candidate = '';
    let attempts = 0;

    while (!isUnique && attempts < 10) {
      attempts++;
      const randomSuffix = Math.floor(10000 + Math.random() * 90000);
      candidate = `KK-ORD-${datePrefix}-${randomSuffix}`;

      const existing = await this.prisma.order.findUnique({
        where: { orderNumber: candidate },
        select: { id: true },
      });

      if (!existing) {
        isUnique = true;
      }
    }

    if (!isUnique) {
      candidate = `KK-ORD-${datePrefix}-${Date.now().toString().slice(-6)}`;
    }

    return candidate;
  }

  /**
   * 1. Place a new order with items, delivery calculation, and optional Stripe payment
   */
  async create(
    dto: CreateOrderDto,
    userId?: string,
    currentUser?: { id: string; email: string; role: string },
  ) {
    if (currentUser?.id) {
      userId = currentUser.id;
    }
    if (!dto.customerEmail && currentUser?.email) {
      dto.customerEmail = currentUser.email;
    }

    if (!dto.items || dto.items.length === 0) {
      throw new BadRequestException('Order must contain at least one item');
    }

    const orderNumber = await this.generateUniqueOrderNumber();

    // Calculate Subtotal & Delivery Fee
    const calculatedSubtotal = dto.items.reduce(
      (sum, item) => sum + Number(item.price) * Number(item.quantity),
      0,
    );

    // Max delivery fee among items or provided deliveryFee
    let calculatedDelivery =
      dto.deliveryFee !== undefined
        ? Number(dto.deliveryFee)
        : Math.max(...dto.items.map((i) => Number(i.deliveryCharge || 0)), 60);

    // If subtotal >= 2000, free delivery
    if (calculatedSubtotal >= 2000 && dto.deliveryFee === undefined) {
      calculatedDelivery = 0;
    }

    const discount = Number(dto.discount || 0);
    const totalAmount = Math.max(0, calculatedSubtotal + calculatedDelivery - discount);

    let paymentStatus: PaymentStatus = PaymentStatus.PENDING;
    let orderStatus: OrderStatus = OrderStatus.PENDING;
    let transactionId: string | undefined = undefined;
    let stripePaymentIntentId: string | undefined = undefined;

    const isStripeOrCard =
      dto.paymentMethod?.toLowerCase().includes('stripe') ||
      dto.paymentMethod?.toLowerCase().includes('card') ||
      dto.paymentMethod?.toLowerCase().includes('online');

    // Process Stripe Payment if paying online
    if (isStripeOrCard && dto.cardNumber && dto.cardExpiry && dto.cardCvc) {
      const [expMonthStr, expYearStr] = (dto.cardExpiry || '').split('/');
      const cardPayload = {
        number: dto.cardNumber,
        expMonth: Number(expMonthStr) || 12,
        expYear: Number(expYearStr && expYearStr.length === 2 ? `20${expYearStr}` : expYearStr) || 2028,
        cvc: dto.cardCvc,
        name: dto.cardholderName || dto.customerName,
      };

      const paymentResult = await this.stripeService.processSoilTestPayment({
        farmerName: dto.customerName,
        phone: dto.customerPhone,
        email: dto.customerEmail,
        amount: totalAmount,
        card: cardPayload,
        packageName: `KrishiKunjo Order ${orderNumber} (${dto.items.length} items)`,
      });

      if (!paymentResult || !paymentResult.success) {
        throw new BadRequestException('Payment failed. Please verify your card details.');
      }

      paymentStatus = PaymentStatus.SUCCEEDED;
      orderStatus = OrderStatus.CONFIRMED;
      transactionId = paymentResult.transactionId;
      stripePaymentIntentId = paymentResult.stripePaymentId;
    }

    const nowFormatted = new Date().toLocaleString('en-GB', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    });

    const initialMilestones = [
      {
        title: 'Order Placed',
        description: 'Your agricultural supply order was successfully registered in the system.',
        timestamp: nowFormatted,
        completed: true,
        current: orderStatus === OrderStatus.PENDING,
      },
      {
        title: 'Order Confirmed & Agronomist Verified',
        description: 'Verified by KrishiKunjo Regional Hub agronomist for batch quality.',
        timestamp: paymentStatus === PaymentStatus.SUCCEEDED ? nowFormatted : 'Pending',
        completed: paymentStatus === PaymentStatus.SUCCEEDED,
        current: paymentStatus === PaymentStatus.SUCCEEDED,
      },
      {
        title: 'Packed in Temperature-Controlled Seal',
        description: 'Dispatched from Gazipur Agro Distribution Depot.',
        timestamp: 'Pending Dispatch',
        completed: false,
      },
      {
        title: 'In Transit / Courier Handover',
        description: 'Package in transit with regional cold-chain delivery vehicle.',
        timestamp: 'Pending',
        completed: false,
      },
      {
        title: 'Farmgate Delivery',
        description: 'Handover and signature verification at delivery address.',
        timestamp: 'Estimated in 2-3 Days',
        completed: false,
      },
    ];

    // Resolve items with valid database products and vendors
    const resolvedItems = await Promise.all(
      dto.items.map(async (item) => {
        let validProductId: string | null = null;
        let validVendorId: string | null = item.vendorId || null;

        if (item.productId) {
          const prod = await this.prisma.product.findFirst({
            where: {
              OR: [{ id: String(item.productId) }, { slug: String(item.productId) }],
            },
            select: { id: true, vendorId: true },
          });

          if (prod) {
            validProductId = prod.id;
            if (!validVendorId && prod.vendorId) {
              validVendorId = prod.vendorId;
            }
          }
        }

        return {
          productId: validProductId,
          productName: item.productName.trim(),
          productImage: item.productImage.trim(),
          category: item.category?.trim() || 'Agriculture',
          sku: item.sku?.trim() || null,
          price: Number(item.price),
          quantity: Number(item.quantity) || 1,
          deliveryCharge: Number(item.deliveryCharge || 0),
          vendorId: validVendorId,
        };
      }),
    );

    // Create Order and Items in DB with auto-retry on unique constraint collision
    let createdOrder: any = null;
    let finalOrderNumber = orderNumber;
    let createAttempts = 0;

    while (!createdOrder && createAttempts < 3) {
      createAttempts++;
      try {
        createdOrder = await this.prisma.order.create({
          data: {
            orderNumber: finalOrderNumber,
            userId: userId || null,
            customerName: dto.customerName.trim(),
            customerEmail: dto.customerEmail.trim().toLowerCase(),
            customerPhone: dto.customerPhone.trim(),
            deliveryAddress: dto.deliveryAddress.trim(),
            district: dto.district.trim(),
            upazila: dto.upazila?.trim() || null,
            city: dto.city?.trim() || null,
            postalCode: dto.postalCode?.trim() || null,
            notes: dto.notes?.trim() || null,
            subtotal: calculatedSubtotal,
            deliveryFee: calculatedDelivery,
            discount,
            total: totalAmount,
            paymentMethod: dto.paymentMethod || 'Cash on Delivery',
            paymentStatus,
            status: orderStatus,
            transactionId,
            stripePaymentIntentId,
            courierName: 'KrishiKunjo Cold-Chain Logistics',
            trackingNumber: `KK-TRK-${finalOrderNumber.replace(/[^0-9]/g, '')}`,
            estimatedDelivery: '2-3 Business Days',
            trackingMilestones: initialMilestones,
            items: {
              create: resolvedItems,
            },
          },
          include: {
            items: true,
          },
        });
      } catch (err: any) {
        if (err.code === 'P2002' && createAttempts < 3) {
          finalOrderNumber = await this.generateUniqueOrderNumber();
          continue;
        }
        throw err;
      }
    }

    this.logger.log(`Created new order #${createdOrder.orderNumber} for ${createdOrder.customerName}`);

    // If paid online via Stripe, immediately create vendor settlement records for Admin & Vendor tracking
    if (paymentStatus === PaymentStatus.SUCCEEDED && stripePaymentIntentId) {
      const vendorTotals = new Map<string, number>();
      for (const item of createdOrder.items || []) {
        if (item.vendorId) {
          const itemTotal = Number(item.price) * Number(item.quantity);
          vendorTotals.set(
            item.vendorId,
            (vendorTotals.get(item.vendorId) || 0) + itemTotal,
          );
        }
      }
      const vendorList = Array.from(vendorTotals.keys());
      for (let i = 0; i < vendorList.length; i++) {
        const vendorId = vendorList[i];
        const vendorSum = vendorTotals.get(vendorId) || 0;
        try {
          await this.billingService.recordOrderSettlement({
            orderId: createdOrder.orderNumber,
            customerEmail: createdOrder.customerEmail,
            vendorId,
            totalAmount: vendorSum,
            currency: 'bdt',
            paymentGateway: 'STRIPE',
            stripePaymentId: i === 0 ? stripePaymentIntentId : undefined,
          });
        } catch (e: any) {
          this.logger.error(
            `Error creating immediate Stripe settlement for order #${createdOrder.orderNumber}: ${e.message}`,
          );
        }
      }
    }

    // Trigger role-based notifications for Admin & involved Vendors
    void this.notificationService.notifyRole(Role.ADMIN, {
      type: NotificationType.ORDER,
      title: `New Order #${createdOrder.orderNumber}`,
      message: `${createdOrder.customerName} placed an order worth ৳${Number(createdOrder.total).toLocaleString()} (${resolvedItems.length} item${resolvedItems.length > 1 ? 's' : ''}).`,
      link: '/admin/orders',
      referenceId: createdOrder.id,
    });

    const uniqueVendorIds = Array.from(
      new Set(resolvedItems.map((i) => i.vendorId).filter((v): v is string => Boolean(v))),
    );
    for (const vendorId of uniqueVendorIds) {
      void this.notificationService.notifyVendor(vendorId, {
        type: NotificationType.ORDER,
        title: `New Order Received #${createdOrder.orderNumber}`,
        message: `${createdOrder.customerName} ordered your products. Please review and prepare shipment.`,
        link: '/vendor/orders',
        referenceId: createdOrder.id,
      });
    }

    return this.formatOrder(createdOrder);
  }

  /**
   * 1B. Initiate a new marketplace order paid via bKash Tokenized Checkout.
   * Creates the order in PENDING state, obtains bkashURL from bKash sandbox/live API,
   * stores bkashPaymentId on the order, and returns { order, paymentID, bkashURL }.
   */
  async initiateBkashOrder(
    dto: CreateOrderDto,
    userId?: string,
    currentUser?: { id: string; email: string; role: string },
  ) {
    if (currentUser?.id) {
      userId = currentUser.id;
    }
    if (!dto.customerEmail && currentUser?.email) {
      dto.customerEmail = currentUser.email;
    }

    if (!dto.items || dto.items.length === 0) {
      throw new BadRequestException('Order must contain at least one item');
    }

    const orderNumber = await this.generateUniqueOrderNumber();

    const calculatedSubtotal = dto.items.reduce(
      (sum, item) => sum + Number(item.price) * Number(item.quantity),
      0,
    );

    let calculatedDelivery =
      dto.deliveryFee !== undefined
        ? Number(dto.deliveryFee)
        : Math.max(...dto.items.map((i) => Number(i.deliveryCharge || 0)), 60);

    if (calculatedSubtotal >= 2000 && dto.deliveryFee === undefined) {
      calculatedDelivery = 0;
    }

    const discount = Number(dto.discount || 0);
    const totalAmount = Math.max(
      1,
      calculatedSubtotal + calculatedDelivery - discount,
    );

    const nowFormatted = new Date().toLocaleString('en-GB', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    });

    const initialMilestones = [
      {
        title: 'Order Placed',
        description:
          'Your agricultural supply order was registered and awaiting bKash confirmation.',
        timestamp: nowFormatted,
        completed: true,
        current: true,
      },
      {
        title: 'Order Confirmed & Agronomist Verified',
        description:
          'Verified by KrishiKunjo Regional Hub agronomist for batch quality.',
        timestamp: 'Pending bKash Payment',
        completed: false,
        current: false,
      },
      {
        title: 'Packed in Temperature-Controlled Seal',
        description: 'Dispatched from Gazipur Agro Distribution Depot.',
        timestamp: 'Pending Dispatch',
        completed: false,
      },
      {
        title: 'In Transit / Courier Handover',
        description:
          'Package in transit with regional cold-chain delivery vehicle.',
        timestamp: 'Pending',
        completed: false,
      },
      {
        title: 'Farmgate Delivery',
        description: 'Handover and signature verification at delivery address.',
        timestamp: 'Estimated in 2-3 Days',
        completed: false,
      },
    ];

    const resolvedItems = await Promise.all(
      dto.items.map(async (item) => {
        let validProductId: string | null = null;
        let validVendorId: string | null = item.vendorId || null;

        if (item.productId) {
          const prod = await this.prisma.product.findFirst({
            where: {
              OR: [
                { id: String(item.productId) },
                { slug: String(item.productId) },
              ],
            },
            select: { id: true, vendorId: true },
          });

          if (prod) {
            validProductId = prod.id;
            if (!validVendorId && prod.vendorId) {
              validVendorId = prod.vendorId;
            }
          }
        }

        return {
          productId: validProductId,
          productName: item.productName.trim(),
          productImage: item.productImage.trim(),
          category: item.category?.trim() || 'Agriculture',
          sku: item.sku?.trim() || null,
          price: Number(item.price),
          quantity: Number(item.quantity) || 1,
          deliveryCharge: Number(item.deliveryCharge || 0),
          vendorId: validVendorId,
        };
      }),
    );

    let createdOrder: any = null;
    let finalOrderNumber = orderNumber;
    let createAttempts = 0;

    while (!createdOrder && createAttempts < 3) {
      createAttempts++;
      try {
        createdOrder = await this.prisma.order.create({
          data: {
            orderNumber: finalOrderNumber,
            userId: userId || null,
            customerName: dto.customerName.trim(),
            customerEmail: dto.customerEmail.trim().toLowerCase(),
            customerPhone: dto.customerPhone.trim(),
            deliveryAddress: dto.deliveryAddress.trim(),
            district: dto.district.trim(),
            upazila: dto.upazila?.trim() || null,
            city: dto.city?.trim() || null,
            postalCode: dto.postalCode?.trim() || null,
            notes: dto.notes?.trim() || 'bKash Tokenized Checkout',
            subtotal: calculatedSubtotal,
            deliveryFee: calculatedDelivery,
            discount,
            total: totalAmount,
            paymentMethod: 'bKash',
            paymentStatus: PaymentStatus.PENDING,
            status: OrderStatus.PENDING,
            courierName: 'KrishiKunjo Cold-Chain Logistics',
            trackingNumber: `KK-TRK-${finalOrderNumber.replace(/[^0-9]/g, '')}`,
            estimatedDelivery: '2-3 Business Days',
            trackingMilestones: initialMilestones,
            items: {
              create: resolvedItems,
            },
          },
          include: {
            items: true,
          },
        });
      } catch (err: any) {
        if (err.code === 'P2002' && createAttempts < 3) {
          finalOrderNumber = await this.generateUniqueOrderNumber();
          continue;
        }
        throw err;
      }
    }

    const clientBaseUrl = (
      process.env.CLIENT_URL ||
      process.env.FRONTEND_URL ||
      'http://localhost:5174'
    ).replace(/\/+$/, '');
    const callbackURL = (
      dto.callbackUrl || `${clientBaseUrl}/payment/bkash/callback`
    ).split('?')[0];

    try {
      const bkashRes = await this.bkashService.createPayment({
        amount: totalAmount,
        merchantInvoiceNumber: createdOrder.orderNumber,
        callbackURL,
        payerReference: dto.bkashPhone || dto.customerPhone,
      });

      const updatedOrder = await this.prisma.order.update({
        where: { id: createdOrder.id },
        data: { bkashPaymentId: bkashRes.paymentID },
        include: { items: true },
      });

      this.logger.log(
        `Initiated bKash checkout for order #${updatedOrder.orderNumber} (paymentID: ${bkashRes.paymentID})`,
      );

      return {
        order: this.formatOrder(updatedOrder),
        paymentID: bkashRes.paymentID,
        bkashURL: bkashRes.bkashURL,
        amount: totalAmount,
        currency: 'BDT',
      };
    } catch (err: any) {
      // Roll back the pending draft order if bKash initiation failed
      await this.prisma.order
        .delete({ where: { id: createdOrder.id } })
        .catch(() => {});
      throw err;
    }
  }

  /**
   * Helper to normalize flexible status strings to Prisma OrderStatus
   */
  private normalizeStatus(status?: string): OrderStatus | undefined {
    if (!status) return undefined;
    const s = status.trim().toUpperCase().replace(/[\s-]+/g, '_');
    if (s === 'ALL') return undefined;
    if (s === 'NEW' || s === 'PENDING') return OrderStatus.PENDING;
    if (s === 'CONFIRMED' || s === 'PROCESSING') return OrderStatus.PROCESSING;
    if (s === 'DELIVERY_SENT' || s === 'IN_TRANSIT' || s === 'SHIPPED') return OrderStatus.SHIPPED;
    if (s === 'COMPLETED' || s === 'DELIVERED') return OrderStatus.DELIVERED;
    if (s === 'CANCELLED' || s === 'CANCELED') return OrderStatus.CANCELLED;
    if (Object.values(OrderStatus).includes(s as OrderStatus)) return s as OrderStatus;
    return undefined;
  }

  /**
   * Helper to normalize payment status strings to Prisma PaymentStatus
   */
  private normalizePaymentStatus(status?: string): PaymentStatus | undefined {
    if (!status) return undefined;
    const s = status.trim().toUpperCase().replace(/[\s-]+/g, '_');
    if (s === 'ALL') return undefined;
    if (s === 'PAID' || s === 'SUCCEEDED' || s === 'SUCCESS') return PaymentStatus.SUCCEEDED;
    if (s === 'PENDING' || s === 'PENDING_PAYMENT') return PaymentStatus.PENDING;
    if (s === 'FAILED') return PaymentStatus.FAILED;
    if (Object.values(PaymentStatus).includes(s as PaymentStatus)) return s as PaymentStatus;
    return undefined;
  }

  /**
   * 2. Find all orders with optional search & filters
   * Scoped by role:
   * - ADMIN: views all platform orders (can filter by email, vendorId, etc.)
   * - VENDOR: views only orders that include their vendor products
   * - CUSTOMER (or any regular logged-in user): views STRICTLY their own orders (userId or customerEmail)
   */
  async findAll(
    query: QueryOrderDto,
    currentUser?: { id: string; email: string; role: string },
  ) {
    const where: any = {};

    // Soft-delete filtering: default to active non-deleted orders
    if (query.isDeleted === 'true' || query.isDeleted === '1') {
      where.isDeleted = true;
    } else if (query.isDeleted === 'all' || query.includeDeleted === 'true') {
      // include all orders without isDeleted filter
    } else {
      where.isDeleted = false;
    }

    const andClauses: any[] = [];

    // Role-based scoping:
    if (currentUser) {
      if (currentUser.role === Role.ADMIN) {
        // Admin sees all orders; optional filters from query
        if (query.email?.trim()) {
          andClauses.push({
            customerEmail: { contains: query.email.trim(), mode: 'insensitive' },
          });
        }
        if (query.vendorId?.trim()) {
          andClauses.push({
            items: {
              some: {
                vendorId: query.vendorId.trim(),
              },
            },
          });
        }
      } else if (currentUser.role === Role.VENDOR) {
        // Vendor sees only orders containing products of this vendor
        const vendor = await this.prisma.vendorProfile.findUnique({
          where: { userId: currentUser.id },
          select: { id: true },
        });
        const validVendorId = vendor?.id || currentUser.id;
        andClauses.push({
          items: {
            some: {
              vendorId: validVendorId,
            },
          },
        });
      } else {
        // Logged-in CUSTOMER: strictly isolated to their own user account
        andClauses.push({
          OR: [
            { userId: currentUser.id },
            { customerEmail: { equals: currentUser.email, mode: 'insensitive' } },
          ],
        });
      }
    } else {
      // If unauthenticated: safeguard to never expose any orders
      andClauses.push({ id: 'unauthenticated-forbidden-access' });
    }

    if (query.phone?.trim()) {
      andClauses.push({ customerPhone: { contains: query.phone.trim() } });
    }

    if (query.status && query.status.trim() !== 'All') {
      const normalized = this.normalizeStatus(query.status);
      if (normalized) {
        if (normalized === OrderStatus.PROCESSING) {
          andClauses.push({ status: { in: [OrderStatus.PROCESSING, OrderStatus.CONFIRMED] } });
        } else {
          andClauses.push({ status: normalized });
        }
      }
    }

    if (query.paymentStatus && query.paymentStatus.trim() !== 'All') {
      const normalizedPay = this.normalizePaymentStatus(query.paymentStatus);
      if (normalizedPay) {
        andClauses.push({ paymentStatus: normalizedPay });
      }
    }

    if (query.search?.trim()) {
      const q = query.search.trim();
      andClauses.push({
        OR: [
          { orderNumber: { contains: q, mode: 'insensitive' } },
          { customerName: { contains: q, mode: 'insensitive' } },
          { customerEmail: { contains: q, mode: 'insensitive' } },
          { customerPhone: { contains: q } },
          {
            items: {
              some: {
                productName: { contains: q, mode: 'insensitive' },
              },
            },
          },
        ],
      });
    }

    if (andClauses.length > 0) {
      where.AND = andClauses;
    }

    const take = Math.max(1, Math.min(100, Number(query.limit) || 20));
    const page = Math.max(1, Number(query.page) || 1);
    const skip = (page - 1) * take;

    const [orders, total] = await Promise.all([
      this.prisma.order.findMany({
        where,
        include: { items: true },
        orderBy: { createdAt: 'desc' },
        take,
        skip,
      }),
      this.prisma.order.count({ where }),
    ]);

    return {
      orders: orders.map((o) => this.formatOrder(o)),
      total,
      page,
      limit: take,
    };
  }

  /**
   * 3. Find single order by ID or orderNumber
   */
  async findOne(
    idOrNumber: string,
    currentUser?: { id: string; email: string; role: string },
  ) {
    const trimmed = idOrNumber?.trim();
    const order = await this.prisma.order.findFirst({
      where: {
        OR: [{ id: trimmed }, { orderNumber: trimmed }],
      },
      include: { items: true },
    });

    if (!order) {
      throw new NotFoundException(`Order ${idOrNumber} not found`);
    }

    // Role-based permission check:
    if (currentUser && currentUser.role !== Role.ADMIN) {
      if (currentUser.role === Role.VENDOR) {
        const vendor = await this.prisma.vendorProfile.findUnique({
          where: { userId: currentUser.id },
          select: { id: true },
        });
        const vendorId = vendor?.id || currentUser.id;
        const hasVendorItem = (order.items || []).some(
          (item: any) => item.vendorId === vendorId,
        );
        if (!hasVendorItem) {
          throw new ForbiddenException('You do not have access to view this order');
        }
      } else {
        const isOwner =
          order.userId === currentUser.id ||
          order.customerEmail.toLowerCase() === currentUser.email.toLowerCase();
        if (!isOwner) {
          throw new ForbiddenException('You do not have access to view this order');
        }
      }
    }

    return this.formatOrder(order);
  }

  /**
   * 4. Update order status & delivery details
   */
  async updateStatus(idOrNumber: string, dto: UpdateOrderStatusDto) {
    const trimmed = idOrNumber?.trim();
    const existing = await this.prisma.order.findFirst({
      where: {
        OR: [{ id: trimmed }, { orderNumber: trimmed }],
      },
      include: { items: true },
    });

    if (!existing) {
      throw new NotFoundException(`Order ${idOrNumber} not found`);
    }

    const nextStatus = this.normalizeStatus(dto.status);
    const nextPaymentStatus = this.normalizePaymentStatus(dto.paymentStatus);

    const dataToUpdate: any = {};
    if (nextStatus !== undefined) {
      dataToUpdate.status = nextStatus;
    }

    if (nextPaymentStatus !== undefined) {
      dataToUpdate.paymentStatus = nextPaymentStatus;
    } else if (nextStatus === OrderStatus.DELIVERED && existing.paymentMethod === 'Cash on Delivery') {
      dataToUpdate.paymentStatus = PaymentStatus.SUCCEEDED;
    }

    if (dto.courierName !== undefined) dataToUpdate.courierName = dto.courierName?.trim() || null;
    if (dto.trackingNumber !== undefined) dataToUpdate.trackingNumber = dto.trackingNumber?.trim() || null;
    if (dto.estimatedDelivery !== undefined) dataToUpdate.estimatedDelivery = dto.estimatedDelivery?.trim() || null;

    // When status changes to DELIVERED, advance delivery milestones
    if (nextStatus === OrderStatus.DELIVERED) {
      if (Array.isArray(existing.trackingMilestones)) {
        const updatedMilestones = (existing.trackingMilestones as any[]).map((m: any) => ({
          ...m,
          completed: true,
          current: m.title?.includes('Delivery') || m.title?.includes('Farmgate'),
        }));
        dataToUpdate.trackingMilestones = updatedMilestones;
      }
    }

    // 1. Stock Decrement on DELIVERED
    if (nextStatus === OrderStatus.DELIVERED && existing.status !== OrderStatus.DELIVERED) {
      for (const item of existing.items) {
        if (item.productId) {
          const product = await this.prisma.product.findUnique({
            where: { id: item.productId },
          });

          if (product) {
            const newStock = Math.max(0, product.stock - (item.quantity || 1));
            const newStatus =
              newStock === 0 ? ProductStatus.OUT_OF_STOCK : product.status;

            await this.prisma.product.update({
              where: { id: product.id },
              data: {
                stock: newStock,
                status: newStatus,
              },
            });

            this.logger.log(
              `Stock deducted for product '${product.name}' (${product.id}): ${product.stock} -> ${newStock} upon delivery of order #${existing.orderNumber}`,
            );
          }
        }
      }

      // Automated Vendor Settlement: 100% on platform; Admin retains commission; vendor payout scheduled for 10 minutes later
      const vendorTotals = new Map<string, number>();
      for (const item of existing.items) {
        if (item.vendorId) {
          const itemTotal = Number(item.price) * Number(item.quantity);
          vendorTotals.set(
            item.vendorId,
            (vendorTotals.get(item.vendorId) || 0) + itemTotal,
          );
        }
      }

      const pmLower = String(existing.paymentMethod || '').toLowerCase();
      const settlementGateway: 'BKASH' | 'STRIPE' | 'COD' = pmLower.includes('bkash')
        ? 'BKASH'
        : pmLower.includes('stripe') || pmLower.includes('card')
          ? 'STRIPE'
          : 'COD';

      const vendorEntries = Array.from(vendorTotals.entries());
      for (let idx = 0; idx < vendorEntries.length; idx++) {
        const [vendorId, totalAmount] = vendorEntries[idx];
        try {
          await this.billingService.recordOrderSettlement({
            orderId: existing.orderNumber,
            customerEmail: existing.customerEmail,
            vendorId,
            totalAmount,
            currency: 'bdt',
            paymentGateway: settlementGateway,
            stripePaymentId: idx === 0 ? existing.stripePaymentIntentId || undefined : undefined,
            bkashPaymentId: idx === 0 ? existing.bkashPaymentId || undefined : undefined,
            bkashTrxId: existing.bkashTrxId || undefined,
          });
        } catch (e: any) {
          this.logger.error(
            `Error creating vendor payout settlement for order #${existing.orderNumber}: ${e.message}`,
          );
        }
      }
    } else if (existing.status === OrderStatus.DELIVERED && nextStatus === OrderStatus.CANCELLED) {
      // 2. Restore stock if delivered order is cancelled
      for (const item of existing.items) {
        if (item.productId) {
          const product = await this.prisma.product.findUnique({
            where: { id: item.productId },
          });

          if (product) {
            const restoredStock = product.stock + (item.quantity || 1);
            const restoredStatus =
              product.status === ProductStatus.OUT_OF_STOCK && restoredStock > 0
                ? ProductStatus.ACTIVE
                : product.status;

            await this.prisma.product.update({
              where: { id: product.id },
              data: {
                stock: restoredStock,
                status: restoredStatus,
              },
            });

            this.logger.log(
              `Stock restored for product '${product.name}' (${product.id}): ${product.stock} -> ${restoredStock} due to order cancellation`,
            );
          }
        }
      }
    }

    const updated = await this.prisma.order.update({
      where: { id: existing.id },
      data: dataToUpdate,
    });

    const canonicalStatus = this.toCanonicalStatus(updated.status);

    this.logger.log(`Order #${existing.orderNumber} status updated to ${canonicalStatus}`);

    if (existing.userId) {
      void this.notificationService.createForUser(existing.userId, Role.CUSTOMER, {
        type: NotificationType.ORDER,
        title: `Order #${existing.orderNumber} ${canonicalStatus}`,
        message: `Your order #${existing.orderNumber} status has been updated to ${canonicalStatus}.`,
        link: '/orders',
        referenceId: existing.id,
      });
    }

    const vendorIds = Array.from(
      new Set(existing.items.map((i) => i.vendorId).filter((v): v is string => Boolean(v))),
    );
    for (const vendorId of vendorIds) {
      void this.notificationService.notifyVendor(vendorId, {
        type: NotificationType.ORDER,
        title: `Order #${existing.orderNumber} Updated`,
        message: `Order #${existing.orderNumber} is now marked as ${canonicalStatus}.`,
        link: '/vendor/orders',
        referenceId: existing.id,
      });
    }

    return {
      id: updated.id,
      orderNumber: updated.orderNumber,
      status: canonicalStatus,
      rawStatus: updated.status,
      paymentStatus: updated.paymentStatus === 'SUCCEEDED' ? 'Paid' : 'Pending Payment',
      message: 'Order status updated successfully',
    };
  }

  /**
   * 5. Delete an order
   */
    /**
   * 5. Delete an order (Supports both SOFT delete and HARD delete)
   */
  async remove(idOrNumber: string, mode: 'soft' | 'hard' = 'soft') {
    const trimmed = idOrNumber?.trim();
    const existing = await this.prisma.order.findFirst({
      where: {
        OR: [{ id: trimmed }, { orderNumber: trimmed }],
      },
      include: { items: true },
    });

    if (!existing) {
      throw new NotFoundException(`Order ${idOrNumber} not found`);
    }

    if (mode === 'soft') {
      await this.prisma.order.update({
        where: { id: existing.id },
        data: {
          isDeleted: true,
          deletedAt: new Date(),
        },
      });

      this.logger.log(`Order #${existing.orderNumber} soft-deleted (archived) successfully`);
      return {
        success: true,
        mode: 'soft',
        message: `Order #${existing.orderNumber} removed from active list (archived)`,
      };
    }

    // Hard delete: permanently erase
    await this.prisma.$transaction(async (tx) => {
      // Disassociate transaction if exists
      await tx.transaction
        .updateMany({
          where: { orderId: existing.id },
          data: { orderId: null },
        })
        .catch(() => {});

      // Disassociate product reviews if exists
      await (tx as any).productReview
        ?.updateMany({
          where: { orderId: existing.id },
          data: { orderId: null },
        })
        .catch(() => {});

      // Delete order messages if exists
      await (tx as any).orderMessage
        ?.deleteMany({
          where: { orderId: existing.id },
        })
        .catch(() => {});

      await tx.orderItem.deleteMany({
        where: { orderId: existing.id },
      });

      await tx.order.delete({
        where: { id: existing.id },
      });
    });

    this.logger.log(`Order #${existing.orderNumber} permanently deleted successfully`);
    return {
      success: true,
      mode: 'hard',
      message: `Order #${existing.orderNumber} permanently deleted successfully`,
    };
  }

  /**
   * Restore a soft-deleted order back to active list
   */
  async restore(idOrNumber: string) {
    const trimmed = idOrNumber?.trim();
    const existing = await this.prisma.order.findFirst({
      where: {
        OR: [{ id: trimmed }, { orderNumber: trimmed }],
      },
    });

    if (!existing) {
      throw new NotFoundException(`Order ${idOrNumber} not found`);
    }

    await this.prisma.order.update({
      where: { id: existing.id },
      data: {
        isDeleted: false,
        deletedAt: null,
      },
    });

    this.logger.log(`Order #${existing.orderNumber} restored to active list`);
    return {
      success: true,
      message: `Order #${existing.orderNumber} restored successfully`,
    };
  }

  /**
   * 6. Bulk Delete Orders (Supports both SOFT delete and HARD delete)
   */
  async bulkRemove(ids: string[], mode: 'soft' | 'hard' = 'soft') {
    if (!Array.isArray(ids) || ids.length === 0) {
      return { success: true, count: 0, message: 'No orders provided for deletion' };
    }

    const trimmedIds = ids.map((id) => String(id || '').trim()).filter(Boolean);

    if (mode === 'soft') {
      const res = await this.prisma.order.updateMany({
        where: {
          OR: [{ id: { in: trimmedIds } }, { orderNumber: { in: trimmedIds } }],
        },
        data: {
          isDeleted: true,
          deletedAt: new Date(),
        },
      });

      return {
        success: true,
        mode: 'soft',
        count: res.count,
        message: `${res.count} orders removed from active list (archived)`,
      };
    }

    // Hard delete:
    const orders = await this.prisma.order.findMany({
      where: {
        OR: [{ id: { in: trimmedIds } }, { orderNumber: { in: trimmedIds } }],
      },
      select: { id: true, orderNumber: true },
    });

    let deletedCount = 0;
    for (const order of orders) {
      try {
        await this.prisma.$transaction(async (tx) => {
          await tx.transaction
            .updateMany({ where: { orderId: order.id }, data: { orderId: null } })
            .catch(() => {});

          await (tx as any).productReview
            ?.updateMany({ where: { orderId: order.id }, data: { orderId: null } })
            .catch(() => {});

          await (tx as any).orderMessage
            ?.deleteMany({ where: { orderId: order.id } })
            .catch(() => {});

          await tx.orderItem.deleteMany({ where: { orderId: order.id } });
          await tx.order.delete({ where: { id: order.id } });
        });
        deletedCount++;
      } catch (err: any) {
        this.logger.error(`Failed to permanently delete order ${order.orderNumber}: ${err.message}`);
      }
    }

    return {
      success: true,
      mode: 'hard',
      count: deletedCount,
      message: `${deletedCount} orders permanently deleted successfully`,
    };
  }

  /**
   * 7. Get Order Invoice Data
   */
  async getInvoice(idOrNumber: string) {
    const order = await this.findOne(idOrNumber);
    return {
      order,
      invoiceNumber: `INV-${order.orderNumber.replace(/[^0-9]/g, '') || '1001'}`,
      issuedDate: order.orderDate,
    };
  }

  /**
   * 8. Get Order Invoice Print HTML
   */
  async getInvoicePrintHtml(idOrNumber: string) {
    const order = await this.findOne(idOrNumber);
    const itemsHtml = (order.items || []).map((it: any) => `
      <tr>
        <td style="padding: 10px; border-bottom: 1px solid #eee;">${it.name || it.productName}</td>
        <td style="padding: 10px; border-bottom: 1px solid #eee; text-align: center;">${it.qty || it.quantity}</td>
        <td style="padding: 10px; border-bottom: 1px solid #eee; text-align: right;">৳${Number(it.price || 0).toFixed(2)}</td>
        <td style="padding: 10px; border-bottom: 1px solid #eee; text-align: right;">৳${(Number(it.price || 0) * Number(it.qty || it.quantity || 1)).toFixed(2)}</td>
      </tr>
    `).join('');

    return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <title>Invoice #${order.orderNumber}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; padding: 40px; color: #1e293b; }
    .header { display: flex; justify-content: space-between; margin-bottom: 30px; border-bottom: 2px solid #0E4F5A; padding-bottom: 15px; }
    .logo { font-size: 24px; font-weight: bold; color: #0E4F5A; }
    table { width: 100%; border-collapse: collapse; margin-top: 20px; }
    th { background: #f8fafc; padding: 10px; text-align: left; border-bottom: 2px solid #e2e8f0; font-size: 13px; }
    .total-box { margin-top: 25px; text-align: right; }
    .total-line { font-size: 18px; font-weight: bold; color: #0E4F5A; }
  </style>
</head>
<body>
  <div class="header">
    <div>
      <div class="logo">KrishiKunjo Invoice</div>
      <div style="font-size: 13px; color: #64748b; margin-top: 4px;">Order #${order.orderNumber}</div>
    </div>
    <div style="text-align: right; font-size: 13px; color: #64748b;">
      <div>Date: ${order.orderDate}</div>
      <div>Status: ${order.status} (${order.paymentStatus})</div>
    </div>
  </div>

  <div style="display: flex; justify-content: space-between; font-size: 13px; margin-bottom: 25px;">
    <div>
      <strong>Billed To:</strong><br />
      ${order.customerName}<br />
      ${order.customerEmail} | ${order.customerPhone}<br />
      ${order.deliveryAddress || ''}
    </div>
  </div>

  <table>
    <thead>
      <tr>
        <th>Product</th>
        <th style="text-align: center;">Qty</th>
        <th style="text-align: right;">Price</th>
        <th style="text-align: right;">Total</th>
      </tr>
    </thead>
    <tbody>
      ${itemsHtml}
    </tbody>
  </table>

  <div class="total-box">
    <div style="font-size: 14px; color: #64748b;">Subtotal: ৳${Number(order.subtotal || 0).toFixed(2)}</div>
    <div style="font-size: 14px; color: #64748b;">Delivery Fee: ৳${Number(order.deliveryFee || 0).toFixed(2)}</div>
    <div class="total-line" style="margin-top: 8px;">Total: ৳${Number(order.total || 0).toFixed(2)}</div>
  </div>
</body>
</html>`;
  }

}
