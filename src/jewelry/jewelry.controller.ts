import {
  Body,
  Controller,
  Post,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiBody,
  ApiConsumes,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { memoryStorage } from 'multer';

import { JewelryMeasureService } from './jewelry-measure.service';

@ApiTags('jewelry')
@Controller('jewelry')
export class JewelryController {
  constructor(private readonly measureService: JewelryMeasureService) {}

  @Post('measure')
  @ApiOperation({
    summary: 'Estimate necklace measurements from a jewelry photo (Phase 0)',
    description:
      'Image-based estimates only — not certified physical measurements. Does not persist to brand_products.',
  })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['image'],
      properties: {
        image: { type: 'string', format: 'binary' },
        kind: {
          type: 'string',
          enum: ['necklace'],
          default: 'necklace',
        },
      },
    },
  })
  @ApiOkResponse({
    description:
      'detected measurements or failed status with notes; never invents values on failure',
  })
  @UseInterceptors(
    FileInterceptor('image', {
      storage: memoryStorage(),
      limits: { fileSize: 12 * 1024 * 1024 },
    }),
  )
  measure(
    @UploadedFile() file: Express.Multer.File,
    @Body('kind') kind?: string,
  ) {
    return this.measureService.measure(file, kind);
  }
}
