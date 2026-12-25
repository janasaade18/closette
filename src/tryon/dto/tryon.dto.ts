import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsOptional,
  IsUUID,
  ValidateNested,
} from 'class-validator';

export class TryOnPieceDto {
  @ApiProperty({ enum: ['closet', 'shop'] })
  @IsIn(['closet', 'shop'])
  source!: 'closet' | 'shop';

  @ApiProperty({
    format: 'uuid',
    description: 'garments.id or brand_products.id',
  })
  @IsUUID()
  id!: string;
}

export class CreateTryOnJobDto {
  @ApiProperty({
    type: [TryOnPieceDto],
    description:
      'One to three pieces: a top and/or bottom, or a dress, plus an optional outer layer.',
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(3)
  @ValidateNested({ each: true })
  @Type(() => TryOnPieceDto)
  pieces!: TryOnPieceDto[];

  @ApiPropertyOptional({
    type: [TryOnPieceDto],
    description:
      'Up to four shoes, bags or accessories to show next to the picture. They are not put on the person.',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(4)
  @ValidateNested({ each: true })
  @Type(() => TryOnPieceDto)
  extras?: TryOnPieceDto[];
}
