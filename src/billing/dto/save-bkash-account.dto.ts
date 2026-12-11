import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
} from 'class-validator';

export class SaveBkashAccountDto {
  @ApiProperty({
    example: 'Md. Rahim Uddin',
    description: 'Account holder full name registered with bKash',
  })
  @IsString()
  @IsNotEmpty()
  accountHolderName!: string;

  @ApiProperty({
    example: '01770618575',
    description: '11-digit Bangladeshi bKash mobile wallet number (01XXXXXXXXX)',
  })
  @IsString()
  @IsNotEmpty()
  @Matches(/^(\+?88)?01[3-9]\d{8}$/, {
    message:
      'Please enter a valid 11-digit Bangladeshi bKash mobile number (e.g. 01770618575)',
  })
  phoneNumber!: string;

  @ApiPropertyOptional({
    example: 'Merchant',
    enum: ['Personal', 'Merchant', 'Agent'],
    default: 'Personal',
    description: 'bKash wallet account type',
  })
  @IsOptional()
  @IsString()
  @IsIn(['Personal', 'Merchant', 'Agent'])
  accountType?: 'Personal' | 'Merchant' | 'Agent';

  @ApiPropertyOptional({
    example: true,
    description: 'Set this bKash account as the default payout/settlement wallet',
    default: false,
  })
  @IsOptional()
  @IsBoolean()
  isDefault?: boolean;
}
