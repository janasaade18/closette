import { Module } from '@nestjs/common';

import { SupabaseModule } from '../supabase/supabase.module';
import { JewelryController } from './jewelry.controller';
import { JewelryMeasureService } from './jewelry-measure.service';

@Module({
  imports: [SupabaseModule],
  controllers: [JewelryController],
  providers: [JewelryMeasureService],
  exports: [JewelryMeasureService],
})
export class JewelryModule {}
