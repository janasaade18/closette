import { Module } from '@nestjs/common';
import { SupabaseUserGuard } from '../common/guards/supabase-user.guard';
import { SupabaseModule } from '../supabase/supabase.module';
import { TryOnController } from './tryon.controller';
import { TryOnService } from './tryon.service';
import { TryOnWorkerClient } from './tryon-worker.client';

@Module({
  imports: [SupabaseModule],
  controllers: [TryOnController],
  providers: [TryOnService, TryOnWorkerClient, SupabaseUserGuard],
})
export class TryOnModule {}
