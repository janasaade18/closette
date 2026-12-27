import type { SupabaseService } from '../supabase/supabase.service';
import * as lookImage from './look-image';
import type { ResolvedPiece } from './tryon-plan';
import {
  BOTH_OFFLINE_MESSAGE,
  currentPrice,
  TryOnService,
} from './tryon.service';
import {
  TryOnWorkerClient,
  TryOnWorkerError,
  type WorkerInfo,
  type WorkerRole,
} from './tryon-worker.client';

type StoredJob = {
  id: string;
  user_id: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed';
  pieces: ResolvedPiece[];
  person_photo_path: string;
  total_steps: number;
  completed_steps: number;
  result_path: string | null;
  error: string | null;
  engine: string | null;
  model_version: string | null;
  worker: WorkerRole | null;
  created_at: string;
  finished_at: string | null;
};

function makePiece(slot: 'bottom' | 'top' | 'outer', id = slot): ResolvedPiece {
  return {
    source: 'closet',
    id,
    slot,
    name: id,
    imageBucket: 'wardrobe-images',
    imagePath: `${id}.png`,
    imageUrl: null,
    brandId: null,
    brandName: null,
    price: null,
  };
}

/** Lightweight in-memory Supabase stub for tryon_jobs, tryon_cache and storage. */
function makeSupabaseStub(initialJobs: StoredJob[] = []) {
  const jobs = new Map<string, StoredJob>(
    initialJobs.map((job) => [job.id, { ...job }]),
  );
  const cache = new Map<string, string>();

  function buildQuery(table: string) {
    const filters: Array<(row: Record<string, unknown>) => boolean> = [];
    let pendingUpdate: Record<string, unknown> | null = null;
    let limitCount: number | null = null;
    let sortDesc = false;

    const execute = () => {
      if (table === 'tryon_jobs') {
        let rows = [...jobs.values()].filter((row) =>
          filters.every((fn) => fn(row as unknown as Record<string, unknown>)),
        );
        if (sortDesc) {
          rows = rows.sort((a, b) => b.created_at.localeCompare(a.created_at));
        }
        if (pendingUpdate) {
          for (const row of rows) {
            Object.assign(row, pendingUpdate);
          }
          return { data: rows, error: null };
        }
        if (limitCount != null) {
          rows = rows.slice(0, limitCount);
        }
        return { data: rows, error: null };
      }
      if (table === 'tryon_cache') {
        const rows = [...cache.entries()]
          .map(([key, result_path]) => ({ key, result_path }))
          .filter((row) => filters.every((fn) => fn(row)));
        return { data: rows, error: null };
      }
      return { data: [], error: null };
    };

    const builder = {
      select: () => builder,
      update: (patch: Record<string, unknown>) => {
        pendingUpdate = patch;
        return builder;
      },
      upsert: (row: { key: string; result_path: string }) => {
        cache.set(row.key, row.result_path);
        return Promise.resolve({ data: null, error: null });
      },
      eq: (col: string, val: unknown) => {
        filters.push((row) => row[col] === val);
        return builder;
      },
      in: (col: string, vals: unknown[]) => {
        filters.push((row) => vals.includes(row[col]));
        return builder;
      },
      not: (col: string, op: string, val: unknown) => {
        if (op === 'is' && val === null) {
          filters.push((row) => row[col] !== null && row[col] !== undefined);
        }
        return builder;
      },
      order: (_col: string, opts?: { ascending?: boolean }) => {
        sortDesc = opts?.ascending === false;
        return builder;
      },
      limit: (n: number) => {
        limitCount = n;
        return builder;
      },
      maybeSingle: () => {
        const res = execute();
        return Promise.resolve({ data: res.data[0] ?? null, error: res.error });
      },
      then: (
        resolve: (value: { data: unknown; error: null }) => unknown,
        reject?: (reason: unknown) => unknown,
      ) => Promise.resolve(execute()).then(resolve, reject),
    };

    return builder;
  }

  const client = {
    from: (table: string) => buildQuery(table),
    storage: {
      from: () => ({
        download: () =>
          Promise.resolve({
            data: new Blob([Buffer.from('img-bytes')]),
            error: null,
          }),
        upload: () => Promise.resolve({ data: {}, error: null }),
      }),
    },
  };

  const supabase = {
    getClient: () => client,
  } as unknown as SupabaseService;

  return { supabase, jobs, cache };
}

function makeJob(id: string, pieces: ResolvedPiece[]): StoredJob {
  return {
    id,
    user_id: 'user-1',
    status: 'queued',
    pieces,
    person_photo_path: 'user-1/photo.webp',
    total_steps: pieces.length,
    completed_steps: 0,
    result_path: null,
    error: null,
    engine: null,
    model_version: null,
    worker: null,
    created_at: new Date().toISOString(),
    finished_at: null,
  };
}

function runProcess(service: TryOnService, jobId: string): Promise<void> {
  return (service as unknown as { process(id: string): Promise<void> }).process(
    jobId,
  );
}

describe('TryOnService worker failover', () => {
  const mainInfo: WorkerInfo = {
    role: 'main',
    engine: 'catvton',
    version: 'catvton-1',
  };
  const backupInfo: WorkerInfo = {
    role: 'backup',
    engine: 'space',
    version: 'space-1',
  };

  beforeEach(() => {
    jest.spyOn(lookImage, 'encodeLook').mockResolvedValue({
      full: Buffer.from('webp-full'),
      thumb: Buffer.from('webp-thumb'),
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('uses main worker for the whole look when main is online', async () => {
    const job = makeJob('job-main', [makePiece('bottom'), makePiece('top')]);
    const { supabase, jobs } = makeSupabaseStub([job]);
    const stepCalls: WorkerRole[] = [];

    const worker = {
      selectWorker: jest.fn(() => Promise.resolve(mainInfo)),
      probeReady: jest.fn(() => Promise.resolve(backupInfo)),
      step: jest.fn((_p: Buffer, _g: Buffer, _c: string, role: WorkerRole) => {
        stepCalls.push(role);
        return Promise.resolve(
          Buffer.from(`result-${role}-${stepCalls.length}`),
        );
      }),
    } as unknown as TryOnWorkerClient;

    const service = new TryOnService(supabase, worker);
    await runProcess(service, job.id);

    const saved = jobs.get(job.id)!;
    expect(saved.status).toBe('succeeded');
    expect(saved.worker).toBe('main');
    expect(saved.engine).toBe('catvton');
    expect(saved.completed_steps).toBe(2);
    expect(stepCalls).toEqual(['main', 'main']);
  });

  it('uses backup worker when main is offline, then switches back to main when online', async () => {
    const job1 = makeJob('job-backup', [makePiece('top', 'shirt-1')]);
    const job2 = makeJob('job-back-to-main', [makePiece('top', 'shirt-2')]);
    const { supabase, jobs } = makeSupabaseStub([job1, job2]);

    let mainOnline = false;
    const worker = {
      selectWorker: jest.fn(() =>
        Promise.resolve(mainOnline ? mainInfo : backupInfo),
      ),
      probeReady: jest.fn(() => Promise.resolve(backupInfo)),
      step: jest.fn(() => Promise.resolve(Buffer.from('img'))),
    } as unknown as TryOnWorkerClient;

    const service = new TryOnService(supabase, worker);

    await runProcess(service, job1.id);
    expect(jobs.get(job1.id)!.status).toBe('succeeded');
    expect(jobs.get(job1.id)!.worker).toBe('backup');
    expect(jobs.get(job1.id)!.engine).toBe('space');

    // Main comes back on -> next look uses main with no restart
    mainOnline = true;
    await runProcess(service, job2.id);
    expect(jobs.get(job2.id)!.status).toBe('succeeded');
    expect(jobs.get(job2.id)!.worker).toBe('main');
    expect(jobs.get(job2.id)!.engine).toBe('catvton');
  });

  it('fails with the paused message when both workers are offline', async () => {
    const job = makeJob('job-offline', [makePiece('top')]);
    const { supabase, jobs } = makeSupabaseStub([job]);
    const stepMock = jest.fn();

    const worker = {
      selectWorker: jest.fn(() => Promise.resolve(null)),
      probeReady: jest.fn(() => Promise.resolve(null)),
      step: stepMock,
    } as unknown as TryOnWorkerClient;

    const service = new TryOnService(supabase, worker);
    await runProcess(service, job.id);

    const saved = jobs.get(job.id)!;
    expect(saved.status).toBe('failed');
    expect(saved.error).toBe(BOTH_OFFLINE_MESSAGE);
    expect(saved.finished_at).not.toBeNull();
    expect(stepMock).not.toHaveBeenCalled();
  });

  it('restarts the entire look once on backup when main stops halfway', async () => {
    const job = makeJob('job-halfway', [makePiece('bottom'), makePiece('top')]);
    const { supabase, jobs } = makeSupabaseStub([job]);
    const calls: Array<{ role: WorkerRole; clothType: string }> = [];

    const worker = {
      selectWorker: jest.fn(() => Promise.resolve(mainInfo)),
      probeReady: jest.fn((role: WorkerRole) =>
        Promise.resolve(role === 'backup' ? backupInfo : null),
      ),
      step: jest.fn(
        (_p: Buffer, _g: Buffer, clothType: string, role: WorkerRole) => {
          calls.push({ role, clothType });
          if (role === 'main' && clothType === 'upper') {
            return Promise.reject(
              new TryOnWorkerError(
                'The try-on server is offline right now.',
                true,
              ),
            );
          }
          return Promise.resolve(Buffer.from(`ok-${role}-${clothType}`));
        },
      ),
    } as unknown as TryOnWorkerClient;

    const service = new TryOnService(supabase, worker);
    await runProcess(service, job.id);

    const saved = jobs.get(job.id)!;
    expect(saved.status).toBe('succeeded');
    expect(saved.worker).toBe('backup');
    expect(saved.engine).toBe('space');
    expect(saved.completed_steps).toBe(2);
    // Main ran bottom then died on upper; backup re-ran BOTH bottom and upper so workers never mix.
    expect(calls).toEqual([
      { role: 'main', clothType: 'lower' },
      { role: 'main', clothType: 'upper' },
      { role: 'backup', clothType: 'lower' },
      { role: 'backup', clothType: 'upper' },
    ]);
  });

  it('never retries forever if main stops halfway and backup also fails', async () => {
    const job = makeJob('job-both-fail', [
      makePiece('bottom'),
      makePiece('top'),
    ]);
    const { supabase, jobs } = makeSupabaseStub([job]);
    const calls: WorkerRole[] = [];

    const worker = {
      selectWorker: jest.fn(() => Promise.resolve(mainInfo)),
      probeReady: jest.fn(() => Promise.resolve(backupInfo)),
      step: jest.fn((_p: Buffer, _g: Buffer, _c: string, role: WorkerRole) => {
        calls.push(role);
        return Promise.reject(new TryOnWorkerError(`${role} died`, true));
      }),
    } as unknown as TryOnWorkerClient;

    const service = new TryOnService(supabase, worker);
    await runProcess(service, job.id);

    const saved = jobs.get(job.id)!;
    expect(saved.status).toBe('failed');
    expect(saved.error).toBe('backup died');
    expect(saved.finished_at).not.toBeNull();
    // Main tried once, backup tried once — no infinite loop.
    expect(calls).toEqual(['main', 'backup']);
  });

  it('shows a look already made by either worker even when both are offline', async () => {
    const pieces = [makePiece('bottom'), makePiece('top')];
    const previousMainLook: StoredJob = {
      ...makeJob('prev-main', pieces),
      status: 'succeeded',
      completed_steps: 2,
      result_path: 'user-1/existing-look.webp',
      engine: 'catvton',
      model_version: 'catvton-1',
      worker: 'main',
      finished_at: new Date().toISOString(),
    };
    const newJob = makeJob('job-repeat', pieces);
    const { supabase, jobs } = makeSupabaseStub([previousMainLook, newJob]);
    const selectMock = jest.fn(() => Promise.resolve(null));
    const stepMock = jest.fn();

    const worker = {
      selectWorker: selectMock,
      probeReady: jest.fn(() => Promise.resolve(null)),
      step: stepMock,
    } as unknown as TryOnWorkerClient;

    const service = new TryOnService(supabase, worker);
    await runProcess(service, newJob.id);

    const saved = jobs.get(newJob.id)!;
    expect(saved.status).toBe('succeeded');
    expect(saved.result_path).toBe('user-1/existing-look.webp');
    expect(saved.worker).toBe('main');
    expect(saved.engine).toBe('catvton');
    expect(selectMock).not.toHaveBeenCalled();
    expect(stepMock).not.toHaveBeenCalled();
  });
});

describe('currentPrice', () => {
  const row = {
    price: '100',
    sale_price: '80',
    sale_starts_at: '2026-12-20T00:00:00Z',
    sale_ends_at: '2026-12-25T00:00:00Z',
  };

  it('is the sale price only while the sale runs', () => {
    expect(currentPrice(row, Date.parse('2026-12-22T00:00:00Z'))).toBe(80);
    expect(currentPrice(row, Date.parse('2026-12-26T00:00:00Z'))).toBe(100);
    expect(currentPrice({ ...row, sale_price: null })).toBe(100);
    expect(currentPrice({ ...row, price: null })).toBeNull();
  });
});
