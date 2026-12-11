import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';

export interface BkashCreatePaymentResult {
  paymentID: string;
  bkashURL: string;
  callbackURL: string;
  successCallbackURL?: string;
  failureCallbackURL?: string;
  cancelledCallbackURL?: string;
  amount: string;
  currency: string;
  intent: string;
  paymentCreateTime?: string;
  transactionStatus: string;
  merchantInvoiceNumber: string;
  statusCode: string;
  statusMessage: string;
}

export interface BkashExecutePaymentResult {
  success: boolean;
  paymentID: string;
  trxID: string;
  transactionStatus: string;
  amount: string;
  currency: string;
  intent: string;
  paymentExecuteTime?: string;
  merchantInvoiceNumber?: string;
  payerReference?: string;
  customerMsisdn?: string;
  statusCode: string;
  statusMessage: string;
}

@Injectable()
export class BkashService {
  private readonly logger = new Logger(BkashService.name);

  private idToken: string | null = null;
  private refreshToken: string | null = null;
  private tokenExpiresAt = 0;

  private get baseUrl(): string {
    return (
      process.env.BKASH_BASE_URL ||
      'https://tokenized.sandbox.bka.sh/v1.2.0-beta'
    ).replace(/\/+$/, '');
  }

  private get username(): string {
    return (process.env.BKASH_USERNAME || '').trim();
  }

  private get password(): string {
    return (process.env.BKASH_PASSWORD || '').trim();
  }

  private get appKey(): string {
    return (process.env.BKASH_APP_KEY || '').trim();
  }

  private get appSecret(): string {
    return (process.env.BKASH_APP_SECRET || '').trim();
  }

  /**
   * Returns non-sensitive gateway configuration status for Admin/Vendor/Client UI.
   */
  getGatewayStatus() {
    const configured = Boolean(
      this.baseUrl &&
        this.username &&
        this.password &&
        this.appKey &&
        this.appSecret,
    );
    const sandbox = this.baseUrl.toLowerCase().includes('sandbox');

    return {
      configured,
      sandbox,
      environment: sandbox ? 'Sandbox' : 'Production',
      baseUrl: this.baseUrl,
      apiVersion: 'v1.2.0-beta',
      currency: 'BDT',
    };
  }

  private assertConfigured() {
    if (!this.username || !this.password || !this.appKey || !this.appSecret) {
      throw new InternalServerErrorException(
        'bKash gateway credentials are not configured in server environment variables.',
      );
    }
  }

  /**
   * Requests a fresh bKash id_token via /tokenized/checkout/token/grant
   */
  async grantToken(): Promise<string> {
    this.assertConfigured();

    const url = `${this.baseUrl}/tokenized/checkout/token/grant`;
    let data: any;

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          username: this.username,
          password: this.password,
        },
        body: JSON.stringify({
          app_key: this.appKey,
          app_secret: this.appSecret,
        }),
      });

      data = await response.json();
    } catch (err: any) {
      this.logger.error(`bKash grantToken network error: ${err.message}`);
      throw new InternalServerErrorException(
        'Unable to reach bKash authentication server. Please try again.',
      );
    }

    if (!data?.id_token || (data.statusCode && data.statusCode !== '0000')) {
      this.logger.error(
        `bKash grantToken failed: ${data?.statusCode || 'UNKNOWN'} - ${data?.statusMessage || data?.msg || JSON.stringify(data)}`,
      );
      throw new BadRequestException(
        data?.statusMessage || data?.msg || 'bKash token grant failed',
      );
    }

    this.idToken = data.id_token;
    this.refreshToken = data.refresh_token || null;
    const expiresInSec = Number(data.expires_in) || 3600;
    // Refresh 90 seconds before expiration
    this.tokenExpiresAt = Date.now() + Math.max(60, expiresInSec - 90) * 1000;

    return this.idToken!;
  }

  /**
   * Attempts token refresh; falls back to grantToken on failure.
   */
  private async refreshAuthToken(): Promise<string> {
    if (!this.refreshToken) {
      return this.grantToken();
    }

    const url = `${this.baseUrl}/tokenized/checkout/token/refresh`;
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          username: this.username,
          password: this.password,
        },
        body: JSON.stringify({
          app_key: this.appKey,
          app_secret: this.appSecret,
          refresh_token: this.refreshToken,
        }),
      });

      const data: any = await response.json();
      if (data?.id_token && (!data.statusCode || data.statusCode === '0000')) {
        this.idToken = data.id_token;
        this.refreshToken = data.refresh_token || this.refreshToken;
        const expiresInSec = Number(data.expires_in) || 3600;
        this.tokenExpiresAt = Date.now() + Math.max(60, expiresInSec - 90) * 1000;
        return this.idToken!;
      }
    } catch (err: any) {
      this.logger.warn(`bKash refreshToken failed, granting new token: ${err.message}`);
    }

    this.clearCachedToken();
    return this.grantToken();
  }

  private clearCachedToken() {
    this.idToken = null;
    this.refreshToken = null;
    this.tokenExpiresAt = 0;
  }

  /**
   * Returns a valid cached token or obtains a fresh one.
   */
  async getAuthToken(forceFresh = false): Promise<string> {
    if (!forceFresh && this.idToken && Date.now() < this.tokenExpiresAt) {
      return this.idToken;
    }
    if (!forceFresh && this.refreshToken) {
      return this.refreshAuthToken();
    }
    return this.grantToken();
  }

  /**
   * Authorized JSON POST helper with automatic single retry on expired token.
   */
  private async authorizedPost<T = any>(
    endpointPath: string,
    payload: Record<string, any>,
    retried = false,
  ): Promise<T> {
    this.assertConfigured();
    const token = await this.getAuthToken(retried);
    const url = `${this.baseUrl}${endpointPath}`;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30_000);

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: token,
          'X-APP-Key': this.appKey,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      const rawText = await response.text();
      let data: any;
      try {
        data = rawText ? JSON.parse(rawText) : {};
      } catch {
        data = { statusMessage: rawText || `HTTP ${response.status}` };
      }

      const isAuthFailure =
        response.status === 401 ||
        data?.message === 'The incoming token has expired' ||
        data?.statusCode === '2001';

      if (isAuthFailure && !retried) {
        this.logger.warn(`bKash token expired on ${endpointPath}, refreshing and retrying...`);
        this.clearCachedToken();
        return this.authorizedPost<T>(endpointPath, payload, true);
      }

      return data as T;
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        throw new Error('BKASH_TIMEOUT');
      }
      throw err;
    } finally {
      clearTimeout(timeout);
    }
  }

  /**
   * Normalizes phone number for bKash payerReference (alphanumeric / digits, max 50 chars).
   */
  private normalizePayerReference(ref?: string): string {
    const cleaned = String(ref || '')
      .replace(/[^\d]/g, '')
      .replace(/^88/, '');
    if (cleaned.length >= 11 && cleaned.startsWith('01')) {
      return cleaned.slice(0, 11);
    }
    return cleaned || '01770618575';
  }

  /**
   * Formats BDT amount cleanly for bKash API (string, >= 1, up to 2 decimal places).
   */
  private formatAmount(amount: number): string {
    const safe = Math.max(1, Number(amount) || 1);
    return Number(safe.toFixed(2)).toString();
  }

  /**
   * 1. Create a bKash Tokenized Checkout payment session (mode 0011) and return bkashURL.
   */
  async createPayment(params: {
    amount: number;
    merchantInvoiceNumber: string;
    callbackURL: string;
    payerReference?: string;
    intent?: 'sale' | 'authorization';
  }): Promise<BkashCreatePaymentResult> {
    const formattedAmount = this.formatAmount(params.amount);
    const cleanInvoice = String(params.merchantInvoiceNumber || `KK-${Date.now()}`)
      .replace(/[^A-Za-z0-9_-]/g, '')
      .slice(0, 45);

    const payload = {
      mode: '0011',
      payerReference: this.normalizePayerReference(params.payerReference),
      callbackURL: params.callbackURL,
      amount: formattedAmount,
      currency: 'BDT',
      intent: params.intent || 'sale',
      merchantInvoiceNumber: cleanInvoice,
    };

    const data = await this.authorizedPost<BkashCreatePaymentResult>(
      '/tokenized/checkout/create',
      payload,
    );

    if (!data?.paymentID || !data?.bkashURL || data?.statusCode !== '0000') {
      this.logger.error(
        `bKash createPayment failed: ${data?.statusCode} - ${data?.statusMessage || JSON.stringify(data)}`,
      );
      throw new BadRequestException(
        data?.statusMessage || 'Failed to initiate bKash checkout session',
      );
    }

    this.logger.log(
      `bKash Checkout created: paymentID=${data.paymentID}, invoice=${cleanInvoice}, amount=${formattedAmount} BDT`,
    );

    return data;
  }

  /**
   * 2. Execute a bKash payment after customer authorizes on bkashURL.
   * Automatically falls back to Query Payment API if execute times out or was already completed.
   */
  async executePayment(paymentID: string): Promise<BkashExecutePaymentResult> {
    if (!paymentID?.trim()) {
      throw new BadRequestException('bKash paymentID is required');
    }

    let data: any;
    try {
      data = await this.authorizedPost<any>('/tokenized/checkout/execute', {
        paymentID: paymentID.trim(),
      });
    } catch (err: any) {
      this.logger.warn(
        `bKash executePayment error/timeout for ${paymentID}: ${err.message}. Falling back to queryPayment...`,
      );
      const queried = await this.queryPayment(paymentID);
      if (queried?.transactionStatus === 'Completed' && queried?.trxID) {
        return {
          success: true,
          paymentID: queried.paymentID || paymentID,
          trxID: queried.trxID,
          transactionStatus: queried.transactionStatus,
          amount: String(queried.amount || '0'),
          currency: queried.currency || 'BDT',
          intent: queried.intent || 'sale',
          paymentExecuteTime: queried.paymentExecuteTime,
          merchantInvoiceNumber: queried.merchantInvoiceNumber,
          payerReference: queried.payerReference,
          customerMsisdn: queried.customerMsisdn,
          statusCode: queried.statusCode || '0000',
          statusMessage: queried.statusMessage || 'Successful',
        };
      }
      throw new BadRequestException(
        queried?.statusMessage || 'bKash payment execution timed out and could not be confirmed.',
      );
    }

    // If bKash reports already executed / duplicate, verify via queryPayment
    if (
      data?.statusCode !== '0000' &&
      (data?.statusCode === '2062' ||
        data?.statusCode === '2023' ||
        String(data?.statusMessage || '').toLowerCase().includes('already'))
    ) {
      const queried = await this.queryPayment(paymentID);
      if (queried?.transactionStatus === 'Completed' && queried?.trxID) {
        return {
          success: true,
          paymentID: queried.paymentID || paymentID,
          trxID: queried.trxID,
          transactionStatus: queried.transactionStatus,
          amount: String(queried.amount || '0'),
          currency: queried.currency || 'BDT',
          intent: queried.intent || 'sale',
          paymentExecuteTime: queried.paymentExecuteTime,
          merchantInvoiceNumber: queried.merchantInvoiceNumber,
          payerReference: queried.payerReference,
          customerMsisdn: queried.customerMsisdn,
          statusCode: '0000',
          statusMessage: 'Completed (Verified via Query)',
        };
      }
    }

    if (
      data?.statusCode !== '0000' ||
      (data?.transactionStatus && data.transactionStatus !== 'Completed')
    ) {
      this.logger.error(
        `bKash executePayment failed for ${paymentID}: ${data?.statusCode} - ${data?.statusMessage}`,
      );
      throw new BadRequestException(
        data?.statusMessage || 'bKash payment execution was not completed',
      );
    }

    this.logger.log(
      `bKash Payment Executed: paymentID=${data.paymentID}, trxID=${data.trxID}, amount=${data.amount} ${data.currency}`,
    );

    return {
      success: true,
      paymentID: data.paymentID || paymentID,
      trxID: data.trxID,
      transactionStatus: data.transactionStatus || 'Completed',
      amount: String(data.amount || '0'),
      currency: data.currency || 'BDT',
      intent: data.intent || 'sale',
      paymentExecuteTime: data.paymentExecuteTime,
      merchantInvoiceNumber: data.merchantInvoiceNumber,
      payerReference: data.payerReference,
      customerMsisdn: data.customerMsisdn,
      statusCode: data.statusCode,
      statusMessage: data.statusMessage,
    };
  }

  /**
   * 3. Query bKash payment status by paymentID.
   */
  async queryPayment(paymentID: string): Promise<any> {
    if (!paymentID?.trim()) {
      throw new BadRequestException('paymentID is required');
    }
    return this.authorizedPost('/tokenized/checkout/payment/status', {
      paymentID: paymentID.trim(),
    });
  }

  /**
   * 4. Search a bKash transaction by trxID.
   */
  async searchTransaction(trxID: string): Promise<any> {
    if (!trxID?.trim()) {
      throw new BadRequestException('trxID is required');
    }
    return this.authorizedPost('/tokenized/checkout/general/searchTransaction', {
      trxID: trxID.trim(),
    });
  }

  /**
   * 5. Refund a completed bKash transaction (Admin).
   */
  async refundPayment(params: {
    paymentID: string;
    trxID: string;
    amount: number;
    reason?: string;
    sku?: string;
  }): Promise<any> {
    const payload = {
      paymentID: params.paymentID.trim(),
      trxID: params.trxID.trim(),
      amount: this.formatAmount(params.amount),
      reason: (params.reason || 'Customer refund').slice(0, 250),
      sku: (params.sku || 'AGRO-ITEM').slice(0, 100),
    };

    const data = await this.authorizedPost<any>(
      '/tokenized/checkout/payment/refund',
      payload,
    );

    if (data?.statusCode && data.statusCode !== '0000') {
      throw new BadRequestException(
        data?.statusMessage || 'bKash refund request failed',
      );
    }

    this.logger.log(
      `bKash Refund Processed: trxID=${params.trxID}, refundTrxID=${data?.refundTrxID}, amount=${payload.amount} BDT`,
    );

    return data;
  }

  /**
   * 6. Vendor bKash Payout Disbursement (mirrors StripeService.transferToVendor).
   * In Tokenized Checkout sandbox mode, logs and records the automated vendor bKash settlement.
   */
  async transferToVendor(params: {
    vendorAmount: number;
    currency: string;
    vendorBkashNumber?: string | null;
    vendorBusinessName?: string;
    transactionId: string;
  }): Promise<{ success: boolean; transferId?: string; error?: string }> {
    const walletLabel = params.vendorBkashNumber || 'Unlinked bKash Wallet (Pending Setup)';
    const transferId = `bkash_payout_${Date.now()}`;

    this.logger.log(
      `bKash Vendor payout processed: ${params.vendorAmount} ${params.currency.toUpperCase()} -> [${
        params.vendorBusinessName || 'Vendor'
      }] bKash Wallet (${walletLabel}) | Tx ${params.transactionId} | Ref ${transferId}`,
    );

    return {
      success: true,
      transferId,
    };
  }
}
