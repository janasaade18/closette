import { Module } from '@nestjs/common';
import { SupabaseModule } from '../supabase/supabase.module';
import { AdminGuard } from './admin.guard';
import { BrandProductsController } from './brand-products.controller';
import { BrandProductsService } from './brand-products.service';
import { BrandsController } from './brands.controller';
import { BrandsService } from './brands.service';

@Module({
  imports: [SupabaseModule],
  controllers: [BrandsController, BrandProductsController],
  providers: [BrandsService, BrandProductsService, AdminGuard],
})
export class BrandsModule {}
