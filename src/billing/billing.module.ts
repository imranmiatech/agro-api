import { Module } from '@nestjs/common';
import { BillingController } from './billing.controller.js';
import { BillingService } from './billing.service.js';
import { StripeService } from './stripe.service.js';
import { BkashService } from './bkash.service.js';
import { AuthModule } from '../auth/auth.module.js';
import { MailModule } from '../mail/mail.module.js';

@Module({
  imports: [AuthModule, MailModule],
  controllers: [BillingController],
  providers: [BillingService, StripeService, BkashService],
  exports: [BillingService, StripeService, BkashService],
})
export class BillingModule { }
