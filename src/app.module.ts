import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { SupabaseModule } from './supabase/supabase.module';
import { GarmentsModule } from './garments/garments.module';
import { BrandsModule } from './brands/brands.module';
import { MuseModule } from './muse/muse.module';
import { JewelryModule } from './jewelry/jewelry.module';
import { ProductsModule } from './products/products.module';
import { TryOnModule } from './tryon/tryon.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: '.env',
    }),
    SupabaseModule,
    GarmentsModule,
    BrandsModule,
    MuseModule,
    JewelryModule,
    ProductsModule,
    TryOnModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
