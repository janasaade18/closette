import { Module } from '@nestjs/common';
import { SupabaseModule } from '../supabase/supabase.module';
import { MuseController } from './muse.controller';
import { MuseChatService } from './muse-chat.service';
import { MuseHttpClient } from './muse-http.client';
import { WeatherClient } from './weather.client';

@Module({
  imports: [SupabaseModule],
  controllers: [MuseController],
  providers: [MuseChatService, MuseHttpClient, WeatherClient],
  exports: [MuseChatService, MuseHttpClient],
})
export class MuseModule {}
