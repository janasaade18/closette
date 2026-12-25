import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { memoryStorage } from 'multer';
import { SupabaseUserGuard } from '../common/guards/supabase-user.guard';
import { CreateTryOnJobDto } from './dto/tryon.dto';
import { TryOnService } from './tryon.service';

type UserRequest = { userId: string };

@ApiTags('try-on')
@ApiBearerAuth()
@UseGuards(SupabaseUserGuard)
@Controller('tryon')
export class TryOnController {
  constructor(private readonly tryOn: TryOnService) {}

  @Get('photo')
  @ApiOperation({
    summary: 'Whether the user has a full-body photo, with a signed URL to it',
  })
  getPhoto(@Req() request: UserRequest) {
    return this.tryOn.getPhoto(request.userId);
  }

  @Post('photo')
  @ApiOperation({
    summary: 'Upload or replace the full-body photo used by See it on me',
    description:
      'Stored in the private tryon-photos bucket. JPEG, PNG or WebP, up to 12 MB.',
  })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['file'],
      properties: {
        file: { type: 'string', format: 'binary' },
        useAnyway: { type: 'boolean' },
      },
    },
  })
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      limits: { fileSize: 12 * 1024 * 1024 },
    }),
  )
  setPhoto(
    @Req() request: UserRequest,
    @UploadedFile() file: Express.Multer.File,
    @Body('useAnyway') useAnyway?: string | boolean,
  ) {
    const override =
      useAnyway === true || useAnyway === 'true' || useAnyway === '1';
    return this.tryOn.setPhoto(request.userId, file, { useAnyway: override });
  }

  @Delete('photo')
  @ApiOperation({ summary: 'Delete the full-body photo' })
  deletePhoto(@Req() request: UserRequest) {
    return this.tryOn.deletePhoto(request.userId);
  }

  @Post('jobs')
  @ApiOperation({
    summary: 'Start a See it on me try-on for an outfit',
    description:
      'Pieces come from the closet or the shop. The worker dresses the photo one garment at a time (bottom, top or dress, outer layer) and caches every step. Poll GET /tryon/jobs/:id for progress.',
  })
  createJob(@Req() request: UserRequest, @Body() dto: CreateTryOnJobDto) {
    return this.tryOn.createJob(request.userId, dto.pieces, dto.extras);
  }

  @Get('jobs')
  @ApiOperation({ summary: 'The try-on gallery: finished looks, newest first' })
  listJobs(@Req() request: UserRequest) {
    return this.tryOn.listJobs(request.userId);
  }

  @Get('jobs/:jobId')
  @ApiOperation({ summary: 'Progress and result of one try-on' })
  getJob(
    @Req() request: UserRequest,
    @Param('jobId', new ParseUUIDPipe()) jobId: string,
  ) {
    return this.tryOn.getJob(request.userId, jobId);
  }

  @Delete('jobs/:jobId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Delete one try-on look (cancels if still running)',
  })
  deleteJob(
    @Req() request: UserRequest,
    @Param('jobId', new ParseUUIDPipe()) jobId: string,
  ) {
    return this.tryOn.deleteJob(request.userId, jobId);
  }

  @Delete('jobs')
  @ApiOperation({ summary: 'Delete all of the user try-on looks' })
  deleteAllJobs(@Req() request: UserRequest) {
    return this.tryOn.deleteAllJobs(request.userId);
  }
}
