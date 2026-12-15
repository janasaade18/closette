import { Module } from '@nestjs/common';

import { JewelryController } from './jewelry.controller';
import { JewelryMeasureService } from './jewelry-measure.service';

@Module({
  controllers: [JewelryController],
  providers: [JewelryMeasureService],
  exports: [JewelryMeasureService],
})
export class JewelryModule {}
