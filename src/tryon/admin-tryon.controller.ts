import {
  Controller,
  Get,
  InternalServerErrorException,
  UseGuards,
} from '@nestjs/common';
import { AdminGuard } from '../brands/admin.guard';
import { SupabaseService } from '../supabase/supabase.service';
import { TryOnWorkerClient, type WorkerHealth } from './tryon-worker.client';

type JobRow = {
  id: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed';
  total_steps: number;
  error: string | null;
  engine: string | null;
  created_at: string;
  finished_at: string | null;
};

export type AdminTryOnStatusResponse = {
  server: WorkerHealth;
  today: {
    queued: number;
    running: number;
    succeeded: number;
    failed: number;
  };
  avgSecondsPerPiece: number | null;
  recentFailures: Array<{
    id: string;
    createdAt: string;
    finishedAt: string | null;
    error: string | null;
    engine: string | null;
    totalSteps: number;
  }>;
  checkedAt: string;
};

@Controller('admin/tryon')
@UseGuards(AdminGuard)
export class AdminTryOnController {
  constructor(
    private readonly supabase: SupabaseService,
    private readonly worker: TryOnWorkerClient,
  ) {}

  @Get('status')
  async status(): Promise<AdminTryOnStatusResponse> {
    const client = this.supabase.getClient();
    const todayStart = new Date();
    todayStart.setUTCHours(0, 0, 0, 0);

    const [server, todayResult, failuresResult] = await Promise.all([
      this.worker.health(),
      client
        .from('tryon_jobs')
        .select('id, status, total_steps, created_at, finished_at')
        .gte('created_at', todayStart.toISOString()),
      client
        .from('tryon_jobs')
        .select(
          'id, status, total_steps, error, engine, created_at, finished_at',
        )
        .eq('status', 'failed')
        .order('created_at', { ascending: false })
        .limit(10),
    ]);

    if (todayResult.error) {
      throw new InternalServerErrorException(todayResult.error.message);
    }
    if (failuresResult.error) {
      throw new InternalServerErrorException(failuresResult.error.message);
    }

    const today = { queued: 0, running: 0, succeeded: 0, failed: 0 };
    let totalDurationSec = 0;
    let totalPieces = 0;

    for (const row of (todayResult.data ?? []) as JobRow[]) {
      if (row.status in today) {
        today[row.status] += 1;
      }
      if (
        row.status === 'succeeded' &&
        row.finished_at &&
        row.total_steps > 0
      ) {
        const startMs = Date.parse(row.created_at);
        const endMs = Date.parse(row.finished_at);
        if (
          Number.isFinite(startMs) &&
          Number.isFinite(endMs) &&
          endMs >= startMs
        ) {
          totalDurationSec += (endMs - startMs) / 1000;
          totalPieces += row.total_steps;
        }
      }
    }

    const avgSecondsPerPiece =
      totalPieces > 0
        ? Math.round((totalDurationSec / totalPieces) * 10) / 10
        : null;

    const recentFailures = ((failuresResult.data ?? []) as JobRow[]).map(
      (row) => ({
        id: row.id,
        createdAt: row.created_at,
        finishedAt: row.finished_at,
        error: row.error,
        engine: row.engine,
        totalSteps: row.total_steps,
      }),
    );

    return {
      server,
      today,
      avgSecondsPerPiece,
      recentFailures,
      checkedAt: new Date().toISOString(),
    };
  }
}
