import { Module } from '@nestjs/common';
import { SupabaseModule } from '../supabase/supabase.module';
import { ProductPhotoService } from './product-photo.service';

@Module({
  imports: [SupabaseModule],
  providers: [ProductPhotoService],
})
export class ProductsModule {}
