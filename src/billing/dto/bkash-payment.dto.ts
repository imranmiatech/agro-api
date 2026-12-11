import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsPositive,
  IsString,
} from 'class-validator';

export class CreateBkashPaymentDto {
  @ApiProperty({ example: 500, description: 'Payment amount in BDT' })
  @IsNumber()
  @IsPositive()
  amount!: number;

  @ApiProperty({
    example: 'vendor-uuid',
    description: 'Vendor ID associated with this marketplace payment',
  })
  @IsString()
  @IsNotEmpty()
  vendorId!: string;

  @ApiPropertyOptional({
    example: 'KK-ORD-261206-12345',
    description: 'Associated Order Number or ID',
  })
  @IsOptional()
  @IsString()
  orderId?: string;

  @ApiPropertyOptional({ example: 'customer@agroai.bd' })
  @IsOptional()
  @IsString()
  customerEmail?: string;

  @ApiPropertyOptional({ example: '01770618575' })
  @IsOptional()
  @IsString()
  payerReference?: string;

  @ApiPropertyOptional({
    example: 'http://localhost:5174/payment/bkash/callback',
    description: 'Frontend callback URL after bKash authorization',
  })
  @IsOptional()
  @IsString()
  callbackUrl?: string;
}

export class ExecuteBkashPaymentDto {
  @ApiProperty({
    example: 'TR0011...',
    description: 'bKash paymentID returned in the callback query string',
  })
  @IsString()
  @IsNotEmpty()
  paymentID!: string;
}

export class CancelBkashPaymentDto {
  @ApiProperty({ example: 'TR0011...' })
  @IsString()
  @IsNotEmpty()
  paymentID!: string;

  @ApiPropertyOptional({ example: 'cancel', enum: ['cancel', 'failure'] })
  @IsOptional()
  @IsString()
  status?: string;
}

export class QueryBkashPaymentDto {
  @ApiProperty({ example: 'TR0011...' })
  @IsString()
  @IsNotEmpty()
  paymentID!: string;
}

export class SearchBkashTransactionDto {
  @ApiProperty({ example: 'DG23ABC123' })
  @IsString()
  @IsNotEmpty()
  trxID!: string;
}

export class RefundBkashPaymentDto {
  @ApiProperty({ example: 'TR0011...' })
  @IsString()
  @IsNotEmpty()
  paymentID!: string;

  @ApiProperty({ example: 'DG23ABC123' })
  @IsString()
  @IsNotEmpty()
  trxID!: string;

  @ApiProperty({ example: 100 })
  @IsNumber()
  @IsPositive()
  amount!: number;

  @ApiPropertyOptional({ example: 'Order cancelled by customer' })
  @IsOptional()
  @IsString()
  reason?: string;

  @ApiPropertyOptional({ example: 'AGRO-ORDER' })
  @IsOptional()
  @IsString()
  sku?: string;
}
