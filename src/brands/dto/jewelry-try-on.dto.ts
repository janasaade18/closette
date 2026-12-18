import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsIn,
  IsNumber,
  IsOptional,
  Max,
  Min,
  Validate,
  ValidationArguments,
  ValidatorConstraint,
  ValidatorConstraintInterface,
} from 'class-validator';
import { isTryOnAssetUrl } from '../brand-product';

@ValidatorConstraint({ name: 'tryOnAssetUrl', async: false })
export class TryOnAssetUrlConstraint implements ValidatorConstraintInterface {
  validate(value: unknown): boolean {
    if (value == null || value === '') return true;
    return isTryOnAssetUrl(value);
  }

  defaultMessage(): string {
    return 'tryOnAssetUrl must be an https URL ending in .png or .webp';
  }
}

@ValidatorConstraint({ name: 'jewelryTryOnRules', async: false })
export class JewelryTryOnRulesConstraint implements ValidatorConstraintInterface {
  validate(enabled: unknown, args: ValidationArguments): boolean {
    const dto = args.object as JewelryTryOnDto;
    const hasMeasurement =
      dto.necklaceLengthMm != null ||
      dto.necklaceWidthMm != null ||
      dto.pendantDiameterMm != null;
    if (hasMeasurement && dto.jewelryKind !== 'necklace') return false;
    if (enabled === true && dto.jewelryKind !== 'necklace') return false;
    return true;
  }

  defaultMessage(): string {
    return 'Enabled try-on and necklace measurements require jewelryKind necklace. The overlay URL is checked by the try-on API, not required here.';
  }
}

/**
 * Same rules as the brand_products jewelry constraints.
 * Kept for a future Nest write path. Mobile writes go to Supabase directly.
 */
export class JewelryTryOnDto {
  @ApiPropertyOptional({ enum: ['necklace'] })
  @IsOptional()
  @IsIn(['necklace'])
  jewelryKind?: 'necklace' | null;

  @ApiPropertyOptional({
    minimum: 250,
    maximum: 1200,
    description: 'Millimetres',
  })
  @IsOptional()
  @IsNumber()
  @Min(250)
  @Max(1200)
  necklaceLengthMm?: number | null;

  @ApiPropertyOptional({
    minimum: 0.3,
    maximum: 30,
    description: 'Millimetres',
  })
  @IsOptional()
  @IsNumber()
  @Min(0.3)
  @Max(30)
  necklaceWidthMm?: number | null;

  @ApiPropertyOptional({ minimum: 1, maximum: 100, description: 'Millimetres' })
  @IsOptional()
  @IsNumber()
  @Min(1)
  @Max(100)
  pendantDiameterMm?: number | null;

  @ApiPropertyOptional({
    example:
      'https://example.supabase.co/storage/v1/object/public/try-on-assets/brand/product.png',
  })
  @IsOptional()
  @Validate(TryOnAssetUrlConstraint)
  tryOnAssetUrl?: string | null;

  @ApiProperty({ default: false })
  @IsBoolean()
  @Validate(JewelryTryOnRulesConstraint)
  tryOnEnabled!: boolean;
}
