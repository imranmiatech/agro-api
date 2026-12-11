import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import {
  ApiBearerAuth,
  ApiBody,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { BillingService } from './billing.service.js';
import { SaveCardDto } from './dto/save-card.dto.js';
import { SaveBkashAccountDto } from './dto/save-bkash-account.dto.js';
import { CreatePaymentDto } from './dto/create-payment.dto.js';
import {
  CancelBkashPaymentDto,
  CreateBkashPaymentDto,
  ExecuteBkashPaymentDto,
  QueryBkashPaymentDto,
  RefundBkashPaymentDto,
  SearchBkashTransactionDto,
} from './dto/bkash-payment.dto.js';
import { UpdateCommissionDto } from './dto/update-commission.dto.js';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import type { AuthenticatedUser } from '../auth/guards/jwt-auth.guard.js';
import { ResponseMessage } from '../common/decorators/response-message.decorator.js';

@ApiTags('Billing, Stripe & bKash Payments')
@Controller('billing')
export class BillingController {
  constructor(private readonly billingService: BillingService) {}

  // =========================================================================
  // COMMISSION SETTINGS
  // =========================================================================

  @Get('commission')
  @ResponseMessage('Platform commission setting retrieved successfully')
  @ApiOperation({
    summary: 'Get Platform Commission Percentage & Payout Settings',
    description:
      'Retrieves current Admin commission percentage and the 10-minute automated vendor payout configuration for Stripe and bKash.',
  })
  @ApiResponse({ status: 200, description: 'Commission settings retrieved successfully' })
  async getCommission() {
    return this.billingService.getCommissionSettings();
  }

  @Patch('commission')
  @ApiBearerAuth('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @ResponseMessage('Platform commission percentage updated successfully')
  @ApiOperation({
    summary: 'Update Platform Commission Percentage (Admin Only)',
    description:
      'Configures and fixes the percentage fee retained by Admin on every product sale before the 10-minute vendor payout.',
  })
  @ApiBody({ type: UpdateCommissionDto })
  @ApiResponse({ status: 200, description: 'Commission setting updated successfully' })
  @ApiResponse({
    status: 403,
    description: 'Only platform administrators can configure commission settings',
  })
  async updateCommission(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: UpdateCommissionDto,
  ) {
    return this.billingService.updateCommissionRate(user, dto);
  }

  // =========================================================================
  // STRIPE SAVED CARDS (ADMIN & VENDOR)
  // =========================================================================

  @Get('cards')
  @ApiBearerAuth('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @ResponseMessage('Saved payment cards retrieved successfully')
  @ApiOperation({
    summary: 'List Saved Stripe Cards (Admin & Vendor)',
    description:
      'Retrieves all tokenized payment cards saved in the Stripe vault for the authenticated Admin or Vendor.',
  })
  @ApiResponse({ status: 200, description: 'Cards retrieved successfully' })
  async getCards(@CurrentUser() user: AuthenticatedUser) {
    return this.billingService.getSavedCards(user);
  }

  @Post('cards')
  @HttpCode(HttpStatus.CREATED)
  @ApiBearerAuth('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @ResponseMessage('Card saved successfully to vault')
  @ApiOperation({
    summary: 'Save / Vault Stripe Card Details (Admin & Vendor)',
    description:
      'Tokenizes card through Stripe vault, attaches to user customer profile, and stores PCI-compliant masked card record.',
  })
  @ApiBody({ type: SaveCardDto })
  @ApiResponse({ status: 201, description: 'Card vaulted and saved successfully' })
  @ApiResponse({ status: 400, description: 'Invalid card details' })
  async saveCard(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: SaveCardDto,
  ) {
    return this.billingService.saveCard(user, dto);
  }

  @Patch('cards/:id/default')
  @ApiBearerAuth('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @ResponseMessage('Default card updated successfully')
  @ApiOperation({
    summary: 'Set Default Stripe Payment Card (Admin & Vendor)',
    description:
      'Marks the selected card as the default method for settlements and fees.',
  })
  @ApiParam({ name: 'id', description: 'Saved card ID' })
  @ApiResponse({ status: 200, description: 'Default card updated successfully' })
  @ApiResponse({ status: 404, description: 'Card not found' })
  async setDefaultCard(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') cardId: string,
  ) {
    return this.billingService.setDefaultCard(user, cardId);
  }

  @Delete('cards/:id')
  @ApiBearerAuth('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @ResponseMessage('Card removed successfully')
  @ApiOperation({
    summary: 'Delete Saved Stripe Card (Admin & Vendor)',
    description: 'Detaches payment method from Stripe and deletes record from vault.',
  })
  @ApiParam({ name: 'id', description: 'Saved card ID to delete' })
  @ApiResponse({ status: 200, description: 'Card deleted successfully' })
  @ApiResponse({ status: 404, description: 'Card not found' })
  async deleteCard(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') cardId: string,
  ) {
    return this.billingService.deleteCard(user, cardId);
  }

  // =========================================================================
  // BKASH SAVED WALLETS & GATEWAY MANAGEMENT (ADMIN & VENDOR)
  // =========================================================================

  @Get('bkash/status')
  @ResponseMessage('bKash gateway status retrieved successfully')
  @ApiOperation({
    summary: 'Get bKash Tokenized Checkout Gateway Status',
    description:
      'Returns whether bKash credentials are configured and whether Sandbox or Production mode is active.',
  })
  getBkashStatus() {
    return this.billingService.getBkashGatewayStatus();
  }

  @Get('bkash/accounts')
  @ApiBearerAuth('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @ResponseMessage('Saved bKash accounts retrieved successfully')
  @ApiOperation({
    summary: 'List Saved bKash Wallets (Admin & Vendor)',
    description:
      'Retrieves all saved bKash merchant/personal payout wallets for the authenticated Admin or Vendor.',
  })
  async getBkashAccounts(@CurrentUser() user: AuthenticatedUser) {
    return this.billingService.getSavedBkashAccounts(user);
  }

  @Post('bkash/accounts')
  @HttpCode(HttpStatus.CREATED)
  @ApiBearerAuth('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @ResponseMessage('bKash account saved successfully')
  @ApiOperation({
    summary: 'Save bKash Wallet Account (Admin & Vendor)',
    description:
      'Saves a Bangladeshi bKash wallet number for merchant collections (Admin) or automated payouts (Vendor).',
  })
  @ApiBody({ type: SaveBkashAccountDto })
  async saveBkashAccount(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: SaveBkashAccountDto,
  ) {
    return this.billingService.saveBkashAccount(user, dto);
  }

  @Patch('bkash/accounts/:id/default')
  @ApiBearerAuth('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @ResponseMessage('Default bKash wallet updated successfully')
  @ApiOperation({
    summary: 'Set Default bKash Wallet (Admin & Vendor)',
  })
  @ApiParam({ name: 'id', description: 'Saved bKash account ID' })
  async setDefaultBkashAccount(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') accountId: string,
  ) {
    return this.billingService.setDefaultBkashAccount(user, accountId);
  }

  @Delete('bkash/accounts/:id')
  @ApiBearerAuth('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @ResponseMessage('bKash account removed successfully')
  @ApiOperation({
    summary: 'Delete Saved bKash Wallet (Admin & Vendor)',
  })
  @ApiParam({ name: 'id', description: 'Saved bKash account ID' })
  async deleteBkashAccount(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') accountId: string,
  ) {
    return this.billingService.deleteBkashAccount(user, accountId);
  }

  // =========================================================================
  // BKASH PAYMENT LIFECYCLE (CREATE, EXECUTE, CANCEL, CALLBACK, QUERY, SEARCH, REFUND)
  // =========================================================================

  @Post('bkash/create')
  @HttpCode(HttpStatus.CREATED)
  @ResponseMessage('bKash payment session created successfully')
  @ApiOperation({
    summary: 'Create Direct Marketplace bKash Payment (Returns bkashURL)',
    description:
      'Initiates a bKash Tokenized Checkout payment for a vendor transaction and returns bkashURL for customer authorization.',
  })
  @ApiBody({ type: CreateBkashPaymentDto })
  async createBkashPayment(
    @Body() dto: CreateBkashPaymentDto,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.billingService.createBkashPaymentAndSchedulePayout(
      user || null,
      dto,
    );
  }

  @Post('bkash/execute')
  @HttpCode(HttpStatus.OK)
  @ResponseMessage('bKash payment executed and verified successfully')
  @ApiOperation({
    summary: 'Execute & Finalize bKash Payment (Order / Soil Test / Direct)',
    description:
      'Executes a bKash paymentID returned after customer OTP+PIN approval, marks the associated Order/SoilTest/Transaction as Paid, and schedules vendor payout.',
  })
  @ApiBody({ type: ExecuteBkashPaymentDto })
  async executeBkashPayment(@Body() dto: ExecuteBkashPaymentDto) {
    return this.billingService.executeBkashPaymentUnified(dto.paymentID);
  }

  @Post('bkash/cancel')
  @HttpCode(HttpStatus.OK)
  @ResponseMessage('bKash payment cancellation recorded')
  @ApiOperation({
    summary: 'Handle Cancelled or Failed bKash Checkout Callback',
  })
  @ApiBody({ type: CancelBkashPaymentDto })
  async cancelBkashPayment(@Body() dto: CancelBkashPaymentDto) {
    return this.billingService.cancelBkashPaymentUnified(
      dto.paymentID,
      dto.status || 'cancel',
    );
  }

  @Get('bkash/callback')
  @ApiOperation({
    summary: 'bKash Server-Side Callback Redirect Handler',
    description:
      'Handles direct GET redirect from bKash if backend URL is used as callbackURL, executes payment, and redirects user to frontend callback page.',
  })
  @ApiQuery({ name: 'paymentID', required: true })
  @ApiQuery({ name: 'status', required: true })
  async handleBkashCallbackRedirect(
    @Query('paymentID') paymentID: string,
    @Query('status') status: string,
    @Res() res: Response,
  ) {
    const clientBaseUrl = (
      process.env.CLIENT_URL ||
      process.env.FRONTEND_URL ||
      'http://localhost:5174'
    ).replace(/\/+$/, '');

    if (!paymentID) {
      return res.redirect(
        `${clientBaseUrl}/payment/bkash/callback?status=failure&message=Missing+paymentID`,
      );
    }

    if (status === 'success') {
      try {
        const result =
          await this.billingService.executeBkashPaymentUnified(paymentID);
        const trxID = result?.bkash?.trxID || '';
        return res.redirect(
          `${clientBaseUrl}/payment/bkash/callback?paymentID=${encodeURIComponent(paymentID)}&status=success&trxID=${encodeURIComponent(trxID)}`,
        );
      } catch (err: any) {
        return res.redirect(
          `${clientBaseUrl}/payment/bkash/callback?paymentID=${encodeURIComponent(paymentID)}&status=failure&message=${encodeURIComponent(err.message || 'Execution failed')}`,
        );
      }
    }

    await this.billingService.cancelBkashPaymentUnified(
      paymentID,
      status || 'cancel',
    );
    return res.redirect(
      `${clientBaseUrl}/payment/bkash/callback?paymentID=${encodeURIComponent(paymentID)}&status=${encodeURIComponent(status || 'cancel')}`,
    );
  }

  @Post('bkash/query')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @ResponseMessage('bKash payment status queried successfully')
  @ApiOperation({
    summary: 'Query Live bKash Payment Status by paymentID (Admin & Vendor)',
  })
  @ApiBody({ type: QueryBkashPaymentDto })
  async queryBkashPayment(@Body() dto: QueryBkashPaymentDto) {
    return this.billingService.queryBkashPayment(dto.paymentID);
  }

  @Post('bkash/search')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @ResponseMessage('bKash transaction retrieved successfully')
  @ApiOperation({
    summary: 'Search Live bKash Transaction by trxID (Admin & Vendor)',
  })
  @ApiBody({ type: SearchBkashTransactionDto })
  async searchBkashTransaction(@Body() dto: SearchBkashTransactionDto) {
    return this.billingService.searchBkashTransaction(dto.trxID);
  }

  @Post('bkash/refund')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @ResponseMessage('bKash refund processed successfully')
  @ApiOperation({
    summary: 'Refund Completed bKash Transaction (Admin Only)',
  })
  @ApiBody({ type: RefundBkashPaymentDto })
  async refundBkashPayment(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: RefundBkashPaymentDto,
  ) {
    return this.billingService.refundBkashPayment(user, dto);
  }

  // =========================================================================
  // STRIPE PAYMENT, TRANSACTIONS & PAYOUTS
  // =========================================================================

  @Post('pay')
  @HttpCode(HttpStatus.CREATED)
  @ResponseMessage('Payment processed; vendor payout scheduled')
  @ApiOperation({
    summary:
      'Process Marketplace Stripe Payment (100% to Admin, Commission Retained, Vendor Payout in 10min)',
    description:
      'Accepts customer payment via Stripe. Charges 100% directly to the Admin Stripe account, retains platform commission, and queues remaining balance for automatic vendor payout in 10 minutes.',
  })
  @ApiBody({ type: CreatePaymentDto })
  @ApiResponse({ status: 201, description: 'Payment successful, vendor payout queued' })
  async processPayment(
    @Body() dto: CreatePaymentDto,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.billingService.createPaymentAndSchedulePayout(user || null, dto);
  }

  @Get('transactions')
  @ApiBearerAuth('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @ResponseMessage('Transactions retrieved successfully')
  @ApiOperation({
    summary: 'List Settlement Transactions & Payouts (Admin & Vendor — Stripe & bKash)',
    description:
      'Returns payment records showing payment gateway (Stripe/bKash), gross amount, admin commission fee, and vendor payout status.',
  })
  @ApiResponse({ status: 200, description: 'Transactions retrieved successfully' })
  async getTransactions(@CurrentUser() user: AuthenticatedUser) {
    return this.billingService.getTransactions(user);
  }

  @Post('transactions/:id/payout')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @ResponseMessage('Vendor payout triggered successfully')
  @ApiOperation({
    summary: 'Manually Trigger Pending Vendor Payout Now (Admin Only)',
    description:
      'Immediately executes a pending Stripe or bKash vendor payout without waiting for the 10-minute timer.',
  })
  @ApiParam({ name: 'id', description: 'Transaction ID' })
  async triggerPayoutNow(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') transactionId: string,
  ) {
    return this.billingService.triggerVendorPayoutNow(user, transactionId);
  }

  @Post('webhook')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Stripe Webhook Listener',
    description: 'Receives signed webhook events from Stripe gateway.',
  })
  async handleWebhook(
    @Req() req: Request,
    @Headers('stripe-signature') signature: string,
  ) {
    const rawBody = (req as any).rawBody || req.body;
    return this.billingService.handleWebhook(rawBody, signature);
  }
}
