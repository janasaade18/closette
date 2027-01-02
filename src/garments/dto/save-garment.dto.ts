import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsInt,
  IsJSON,
  IsOptional,
  IsUUID,
  Matches,
  Max,
  Min,
} from 'class-validator';

export class SaveGarmentDto {
  @ApiPropertyOptional({
    description:
      'Ignored. The piece is saved for the signed-in user. Older app builds still send it.',
  })
  @IsOptional()
  @IsUUID()
  profileId?: string;

  @ApiPropertyOptional({
    description: 'Optional K-Means cluster count for color (5–8)',
    minimum: 5,
    maximum: 8,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(5)
  @Max(8)
  k?: number;

  @ApiPropertyOptional({
    description:
      'JSON of what the user confirmed: category, subcategory, confidence, box, color, pattern, texture, fit. When sent, these are saved as they are and the type and appearance models do not run again.',
  })
  @IsOptional()
  @IsJSON()
  analysis?: string;

  @ApiPropertyOptional({
    description:
      'Id for the new garment, made once per photo by the app. Sending the same id again returns the saved piece instead of adding a copy.',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  saveId?: string;

  @ApiPropertyOptional({
    description:
      'photo_id from the garment service. Send it instead of the file, with analysis. Answers 410 when the service no longer has the photo; send the file then.',
  })
  @IsOptional()
  @Matches(/^[0-9a-f]{64}$/)
  photoId?: string;
}
