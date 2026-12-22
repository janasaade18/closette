import { Body, Controller, Post, Req, UseGuards } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { SupabaseUserGuard } from '../common/guards/supabase-user.guard';
import { MuseChatDto } from './dto/muse-chat.dto';
import { MuseChatService } from './muse-chat.service';

@ApiTags('muse')
@ApiBearerAuth()
@UseGuards(SupabaseUserGuard)
@Controller('muse')
export class MuseController {
  constructor(private readonly museChat: MuseChatService) {}

  @Post('chat')
  @ApiOperation({
    summary: 'Muse conversational fashion stylist',
    description:
      'Gemini orchestrates with Closette tools. Outfits and travel packs come only from the Muse engine (MLP + LinUCB + marketplace + travel). See src/muse/INTEGRATION.md.',
  })
  @ApiOkResponse({
    description: '{ text, outfit?, travel?, context?, status? }',
  })
  chat(@Req() request: { userId: string }, @Body() body: MuseChatDto) {
    // Always the signed-in user, whatever the request says.
    return this.museChat.chat({ ...body, userId: request.userId });
  }
}
