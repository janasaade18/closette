import {
  Controller,
  Get,
  InternalServerErrorException,
  UseGuards,
} from '@nestjs/common';
import { AdminGuard } from '../brands/admin.guard';
import { SupabaseService } from '../supabase/supabase.service';
import {
  TryOnWorkerClient,
  isWorkerReady,
  type WorkerHealth,
  type WorkerRole,
} from './tryon-worker.client';

type JobRow = {
  id: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed';
  total_steps: number;
  error: string | null;
  engine: string | null;
  worker: WorkerRole | null;
  created_at: string;
  finished_at: string | null;
};

export type AdminTryOnLookItem = {
  id: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed';
  createdAt: string;
  finishedAt: string | null;
  worker: WorkerRole | null;
  engine: string | null;
  totalSteps: number;
  error: string | null;
};

export type AdminTryOnStatusResponse = {
  /** Active worker summary (online if either main or backup is ready). */
  server: WorkerHealth;
  workers: {
    main: WorkerHealth;
    backup: WorkerHealth;
  };
  today: {
    queued: number;
    running: number;
    succeeded: number;
    failed: number;
  };
  avgSecondsPerPiece: number | null;
  recentLooks: AdminTryOnLookItem[];
  recentFailures: Array<{
    id: string;
    createdAt: string;
    finishedAt: string | null;
    error: string | null;
    worker: WorkerRole | null;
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

    const [workers, todayResult, recentResult, failuresResult] =
      await Promise.all([
        this.worker.healthAll(),
        client
          .from('tryon_jobs')
          .select('id, status, total_steps, created_at, finished_at')
          .gte('created_at', todayStart.toISOString()),
        client
          .from('tryon_jobs')
          .select(
            'id, status, total_steps, error, engine, worker, created_at, finished_at',
          )
          .order('created_at', { ascending: false })
          .limit(20),
        client
          .from('tryon_jobs')
          .select(
            'id, status, total_steps, error, engine, worker, created_at, finished_at',
          )
          .eq('status', 'failed')
          .order('created_at', { ascending: false })
          .limit(10),
      ]);

    if (todayResult.error) {
      throw new InternalServerErrorException(todayResult.error.message);
    }
    if (recentResult.error) {
      throw new InternalServerErrorException(recentResult.error.message);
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

    const recentLooks = ((recentResult.data ?? []) as JobRow[]).map((row) => ({
      id: row.id,
      status: row.status,
      createdAt: row.created_at,
      finishedAt: row.finished_at,
      worker: row.worker ?? null,
      engine: row.engine,
      totalSteps: row.total_steps,
      error: row.error,
    }));

    const recentFailures = ((failuresResult.data ?? []) as JobRow[]).map(
      (row) => ({
        id: row.id,
        createdAt: row.created_at,
        finishedAt: row.finished_at,
        error: row.error,
        worker: row.worker ?? null,
        engine: row.engine,
        totalSteps: row.total_steps,
      }),
    );

    const server = isWorkerReady(workers.main)
      ? workers.main
      : isWorkerReady(workers.backup)
        ? workers.backup
        : workers.main;

    return {
      server,
      workers,
      today,
      avgSecondsPerPiece,
      recentLooks,
      recentFailures,
      checkedAt: new Date().toISOString(),
    };
  }
}
