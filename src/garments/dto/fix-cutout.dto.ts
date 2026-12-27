import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsNumber,
  IsOptional,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';

export class CutoutStrokeDto {
  @ApiProperty({ enum: ['erase', 'keep'] })
  @IsIn(['erase', 'keep'])
  mode!: 'erase' | 'keep';

  @ApiProperty({
    description: 'Brush width, as a share of the longer side of the picture',
  })
  @IsNumber()
  @Min(0.002)
  @Max(0.5)
  size!: number;

  @ApiProperty({ description: 'Let the brush find the edge by itself' })
  @IsBoolean()
  smart!: boolean;

  @ApiProperty({
    description: '[x, y] pairs, 0 to 1 across and down the picture',
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(2000)
  points!: [number, number][];
}

export class FixCutoutDto {
  @ApiProperty({
    type: [CutoutStrokeDto],
    description:
      'Every stroke since the automatic cutout, oldest first. An empty list is the automatic cutout.',
  })
  @IsArray()
  @ArrayMaxSize(300)
  @ValidateNested({ each: true })
  @Type(() => CutoutStrokeDto)
  strokes!: CutoutStrokeDto[];
}

export class PreviewCutoutDto extends FixCutoutDto {
  @ApiPropertyOptional({
    description: 'Crop it the way the closet shows it, to choose its size',
  })
  @IsOptional()
  @IsBoolean()
  cropped?: boolean;
}

export class SaveCutoutDto extends FixCutoutDto {
  @ApiPropertyOptional({
    description:
      'How large the piece shows on outfits. 1 is the normal size. Without it, the size stays as it is.',
    minimum: 0.5,
    maximum: 2.5,
  })
  @IsOptional()
  @IsNumber()
  @Min(0.5)
  @Max(2.5)
  zoom?: number;
}
