import { Module } from '@nestjs/common';
import { AdminGuard } from '../brands/admin.guard';
import { SupabaseUserGuard } from '../common/guards/supabase-user.guard';
import { SupabaseModule } from '../supabase/supabase.module';
import { AdminTryOnController } from './admin-tryon.controller';
import { TryOnController } from './tryon.controller';
import { TryOnService } from './tryon.service';
import { TryOnWorkerClient } from './tryon-worker.client';

@Module({
  imports: [SupabaseModule],
  controllers: [TryOnController, AdminTryOnController],
  providers: [TryOnService, TryOnWorkerClient, SupabaseUserGuard, AdminGuard],
})
export class TryOnModule {}
