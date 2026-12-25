import {
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import sharp from 'sharp';
import { SupabaseService } from '../supabase/supabase.service';
import { lookPath, thumbPath } from './look-image';
import { ResolvedPiece, stepCacheKeys } from './tryon-plan';
import {
  TRYON_PHOTOS_BUCKET,
  TRYON_RESULTS_BUCKET,
  TryOnService,
} from './tryon.service';
import { TryOnWorkerClient, TryOnWorkerError } from './tryon-worker.client';

type Row = Record<string, unknown>;

type Filter =
  | { kind: 'eq'; col: string; value: unknown }
  | { kind: 'neq'; col: string; value: unknown }
  | { kind: 'in'; col: string; values: unknown[] }
  | { kind: 'notNull'; col: string };

type Tables = {
  users: Row[];
  tryon_jobs: Row[];
  tryon_cache: Row[];
};

function matches(row: Row, filters: Filter[]): boolean {
  return filters.every((f) => {
    if (f.kind === 'eq') return row[f.col] === f.value;
    if (f.kind === 'neq') return row[f.col] !== f.value;
    if (f.kind === 'notNull') return row[f.col] != null;
    return f.values.includes(row[f.col]);
  });
}

function createFakeSupabase(initial?: Partial<Tables>) {
  const tables: Tables = {
    users: [...(initial?.users ?? [])],
    tryon_jobs: [...(initial?.tryon_jobs ?? [])],
    tryon_cache: [...(initial?.tryon_cache ?? [])],
  };
  const uploaded: Array<{ bucket: string; path: string }> = [];
  const removed: Array<{ bucket: string; paths: string[] }> = [];
  const files = new Map<string, Buffer>();

  const queryBuilder = (tableName: keyof Tables) => {
    const filters: Filter[] = [];
    let action: 'select' | 'update' | 'delete' | 'upsert' = 'select';
    let patch: Row = {};
    let upsertRow: Row | null = null;

    const execute = (): { data: Row[] | null; error: null } => {
      const list = tables[tableName];
      if (action === 'select') {
        return { data: list.filter((r) => matches(r, filters)), error: null };
      }
      if (action === 'update') {
        const hit = list.filter((r) => matches(r, filters));
        for (const r of hit) Object.assign(r, patch);
        return { data: hit, error: null };
      }
      if (action === 'delete') {
        const kept: Row[] = [];
        const deleted: Row[] = [];
        for (const r of list) {
          if (matches(r, filters)) deleted.push(r);
          else kept.push(r);
        }
        tables[tableName] = kept;
        return { data: deleted, error: null };
      }
      if (action === 'upsert' && upsertRow) {
        const idx = list.findIndex((r) => r.key === upsertRow?.key);
        if (idx >= 0) list[idx] = { ...list[idx], ...upsertRow };
        else list.push({ ...upsertRow });
        return { data: [upsertRow], error: null };
      }
      return { data: [], error: null };
    };

    const builder = {
      select: () => builder,
      update: (next: Row) => {
        action = 'update';
        patch = next;
        return builder;
      },
      delete: () => {
        action = 'delete';
        return builder;
      },
      upsert: (row: Row) => {
        action = 'upsert';
        upsertRow = row;
        return Promise.resolve(execute());
      },
      eq: (col: string, value: unknown) => {
        filters.push({ kind: 'eq', col, value });
        return builder;
      },
      neq: (col: string, value: unknown) => {
        filters.push({ kind: 'neq', col, value });
        return builder;
      },
      in: (col: string, values: unknown[]) => {
        filters.push({ kind: 'in', col, values });
        return builder;
      },
      not: (col: string) => {
        filters.push({ kind: 'notNull', col });
        return builder;
      },
      order: () => builder,
      limit: () => builder,
      maybeSingle: () => {
        const res = execute();
        return Promise.resolve({
          data: res.data && res.data.length > 0 ? res.data[0] : null,
          error: null,
        });
      },
      then: (
        onFulfilled?: (v: { data: Row[] | null; error: null }) => unknown,
        onRejected?: (e: unknown) => unknown,
      ) => Promise.resolve(execute()).then(onFulfilled, onRejected),
    };
    return builder;
  };

  const client = {
    from: (table: keyof Tables) => queryBuilder(table),
    storage: {
      from: (bucket: string) => ({
        upload: (path: string, data: Buffer) => {
          uploaded.push({ bucket, path });
          files.set(`${bucket}/${path}`, data);
          return Promise.resolve({ data: { path }, error: null });
        },
        remove: (paths: string[]) => {
          removed.push({ bucket, paths: [...paths] });
          for (const p of paths) files.delete(`${bucket}/${p}`);
          return Promise.resolve({ data: paths, error: null });
        },
        download: (path: string) => {
          const buf = files.get(`${bucket}/${path}`) ?? Buffer.from('img');
          return Promise.resolve({
            data: new Blob([new Uint8Array(buf)]),
            error: null,
          });
        },
        createSignedUrl: (path: string) =>
          Promise.resolve({
            data: { signedUrl: `https://signed.local/${bucket}/${path}` },
            error: null,
          }),
        createSignedUrls: (paths: string[]) =>
          Promise.resolve({
            data: paths.map((p) => ({
              path: p,
              signedUrl: `https://signed.local/${bucket}/${p}`,
            })),
            error: null,
          }),
      }),
    },
  };

  const supabase = {
    getClient: () => client,
    getWardrobeImagesBucket: () => 'wardrobe-images',
  } as unknown as SupabaseService;

  return { supabase, tables, uploaded, removed, files };
}

function makePiece(id: string, slot: ResolvedPiece['slot']): ResolvedPiece {
  return {
    source: 'closet',
    id,
    slot,
    name: id,
    imageBucket: 'wardrobe-images',
    imagePath: `u/${id}.png`,
    imageUrl: null,
    brandId: null,
    brandName: null,
    price: null,
  };
}

async function sampleJpeg(width = 300, height = 400): Promise<Buffer> {
  return sharp({
    create: { width, height, channels: 3, background: '#908070' },
  })
    .jpeg()
    .toBuffer();
}

describe('TryOnService — photo check and delete looks', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  // ------------------------------------------------------- photo check

  it('blocks photo upload with 422 and does not save when check returns blocking', async () => {
    const fake = createFakeSupabase({
      users: [{ id: 'user-1', tryon_photo_path: null }],
    });
    const service = new TryOnService(fake.supabase, {} as TryOnWorkerClient);
    const buffer = await sampleJpeg();

    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          ok: false,
          blocking: true,
          issue: 'no_person',
          tip: "We couldn't find a person. Take a full-body photo of yourself.",
          person_box: null,
          crop_box: [0, 0, 1, 1],
        }),
    });

    let caught: unknown;
    try {
      await service.setPhoto('user-1', {
        buffer,
        mimetype: 'image/jpeg',
        size: buffer.length,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(UnprocessableEntityException);
    expect((caught as UnprocessableEntityException).getResponse()).toEqual({
      code: 'no_person',
      message: "We couldn't find a person. Take a full-body photo of yourself.",
    });
    expect(fake.uploaded).toHaveLength(0);
    expect(fake.tables.users[0].tryon_photo_path).toBeNull();
  });

  it('returns 422 with canOverride=true on warning unless useAnyway=true', async () => {
    const fake = createFakeSupabase({
      users: [{ id: 'user-1', tryon_photo_path: null }],
    });
    const service = new TryOnService(fake.supabase, {} as TryOnWorkerClient);
    const buffer = await sampleJpeg();

    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          ok: false,
          blocking: false,
          issue: 'too_small',
          tip: "You're too far away. Step a little closer.",
          person_box: [0.3, 0.25, 0.4, 0.45],
          crop_box: [0, 0, 1, 1],
        }),
    });

    let caught: unknown;
    try {
      await service.setPhoto('user-1', {
        buffer,
        mimetype: 'image/jpeg',
        size: buffer.length,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(UnprocessableEntityException);
    expect((caught as UnprocessableEntityException).getResponse()).toEqual({
      code: 'too_small',
      message: "You're too far away. Step a little closer.",
      canOverride: true,
    });
    expect(fake.uploaded).toHaveLength(0);

    // Retry with useAnyway=true -> saved and override issue recorded
    const saved = await service.setPhoto(
      'user-1',
      { buffer, mimetype: 'image/jpeg', size: buffer.length },
      { useAnyway: true },
    );
    expect(saved.hasPhoto).toBe(true);
    expect(saved.crop_box).toEqual([0, 0, 1, 1]);
    expect(fake.uploaded).toHaveLength(1);
    expect(fake.uploaded[0].bucket).toBe(TRYON_PHOTOS_BUCKET);
    expect(fake.tables.users[0].tryon_photo_override_issue).toBe('too_small');
  });

  it('saves photo with warning and computed crop_box when garment service is down', async () => {
    const fake = createFakeSupabase({
      users: [{ id: 'user-1', tryon_photo_path: null }],
    });
    const service = new TryOnService(fake.supabase, {} as TryOnWorkerClient);
    const buffer = await sampleJpeg(400, 300);

    global.fetch = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'));

    const saved = await service.setPhoto('user-1', {
      buffer,
      mimetype: 'image/jpeg',
      size: buffer.length,
    });

    expect(saved.hasPhoto).toBe(true);
    expect(saved.warning).toBe("We couldn't check this photo.");
    expect(saved.crop_box).toEqual([0.2188, 0, 0.5625, 1]);
    expect(fake.uploaded).toHaveLength(1);
    expect(fake.tables.users[0].tryon_photo_override_issue).toBeNull();
  });

  // ------------------------------------------------------- delete looks

  it('owner deletes a look -> removes job row, result + thumb, and its cache files', async () => {
    const pieces = [makePiece('bot-1', 'bottom'), makePiece('top-1', 'top')];
    const keys = stepCacheKeys('user-1/p.webp', pieces, 'catvton:1');
    const step1Path = lookPath('user-1', keys[0]);
    const step2Path = lookPath('user-1', keys[1]);

    const fake = createFakeSupabase({
      tryon_jobs: [
        {
          id: 'job-1',
          user_id: 'user-1',
          status: 'succeeded',
          pieces,
          person_photo_path: 'user-1/p.webp',
          total_steps: 2,
          completed_steps: 2,
          result_path: step2Path,
          error: null,
          engine: 'catvton',
          model_version: '1',
          created_at: '2026-12-25T10:00:00Z',
          finished_at: '2026-12-25T10:01:00Z',
        },
      ],
      tryon_cache: [
        { key: keys[0], user_id: 'user-1', result_path: step1Path },
        { key: keys[1], user_id: 'user-1', result_path: step2Path },
      ],
    });

    const service = new TryOnService(fake.supabase, {} as TryOnWorkerClient);
    await service.deleteJob('user-1', 'job-1');

    expect(fake.tables.tryon_jobs).toHaveLength(0);
    expect(fake.tables.tryon_cache).toHaveLength(0);
    expect(fake.removed).toHaveLength(1);
    expect(fake.removed[0].bucket).toBe(TRYON_RESULTS_BUCKET);
    expect(new Set(fake.removed[0].paths)).toEqual(
      new Set([
        step1Path,
        thumbPath(step1Path),
        step2Path,
        thumbPath(step2Path),
      ]),
    );
  });

  it('keeps shared cache files when another look of the same user uses them', async () => {
    const bot = makePiece('bot-1', 'bottom');
    const topA = makePiece('top-a', 'top');
    const topB = makePiece('top-b', 'top');
    const keysA = stepCacheKeys('user-1/p.webp', [bot, topA], 'catvton:1');
    const keysB = stepCacheKeys('user-1/p.webp', [bot, topB], 'catvton:1');
    // Step 0 (bot) is shared between job-a and job-b!
    expect(keysA[0]).toBe(keysB[0]);

    const sharedPath = lookPath('user-1', keysA[0]);
    const pathA = lookPath('user-1', keysA[1]);
    const pathB = lookPath('user-1', keysB[1]);

    const fake = createFakeSupabase({
      tryon_jobs: [
        {
          id: 'job-a',
          user_id: 'user-1',
          status: 'succeeded',
          pieces: [bot, topA],
          person_photo_path: 'user-1/p.webp',
          total_steps: 2,
          completed_steps: 2,
          result_path: pathA,
          error: null,
          engine: 'catvton',
          model_version: '1',
          created_at: '2026-12-25T10:00:00Z',
          finished_at: '2026-12-25T10:01:00Z',
        },
        {
          id: 'job-b',
          user_id: 'user-1',
          status: 'succeeded',
          pieces: [bot, topB],
          person_photo_path: 'user-1/p.webp',
          total_steps: 2,
          completed_steps: 2,
          result_path: pathB,
          error: null,
          engine: 'catvton',
          model_version: '1',
          created_at: '2026-12-25T10:02:00Z',
          finished_at: '2026-12-25T10:03:00Z',
        },
      ],
      tryon_cache: [
        { key: keysA[0], user_id: 'user-1', result_path: sharedPath },
        { key: keysA[1], user_id: 'user-1', result_path: pathA },
        { key: keysB[1], user_id: 'user-1', result_path: pathB },
      ],
    });

    const service = new TryOnService(fake.supabase, {} as TryOnWorkerClient);
    await service.deleteJob('user-1', 'job-a');

    expect(fake.tables.tryon_jobs.map((j) => j.id)).toEqual(['job-b']);
    expect(fake.tables.tryon_cache.map((c) => c.key)).toEqual([
      keysA[0],
      keysB[1],
    ]);
    expect(fake.removed).toHaveLength(1);
    expect(new Set(fake.removed[0].paths)).toEqual(
      new Set([pathA, thumbPath(pathA)]),
    );
  });

  it('returns 404 and deletes nothing when another user tries to get or delete a look', async () => {
    const fake = createFakeSupabase({
      tryon_jobs: [
        {
          id: 'job-1',
          user_id: 'owner-1',
          status: 'succeeded',
          pieces: [makePiece('top-1', 'top')],
          person_photo_path: 'owner-1/p.webp',
          total_steps: 1,
          completed_steps: 1,
          result_path: 'owner-1/k1.webp',
          error: null,
          engine: 'catvton',
          model_version: '1',
          created_at: '2026-12-25T10:00:00Z',
          finished_at: '2026-12-25T10:01:00Z',
        },
      ],
      tryon_cache: [
        { key: 'k1', user_id: 'owner-1', result_path: 'owner-1/k1.webp' },
      ],
    });

    const service = new TryOnService(fake.supabase, {} as TryOnWorkerClient);

    await expect(service.getJob('other-user', 'job-1')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(
      service.deleteJob('other-user', 'job-1'),
    ).rejects.toBeInstanceOf(NotFoundException);

    expect(fake.tables.tryon_jobs).toHaveLength(1);
    expect(fake.tables.tryon_cache).toHaveLength(1);
    expect(fake.removed).toHaveLength(0);
  });

  it('deletes all looks and cache files for the user only', async () => {
    const fake = createFakeSupabase({
      tryon_jobs: [
        {
          id: 'j1',
          user_id: 'user-1',
          status: 'succeeded',
          pieces: [],
          person_photo_path: 'user-1/p.webp',
          total_steps: 1,
          completed_steps: 1,
          result_path: 'user-1/a.webp',
          error: null,
          created_at: '2026-12-25T10:00:00Z',
          finished_at: '2026-12-25T10:01:00Z',
        },
        {
          id: 'j2',
          user_id: 'user-1',
          status: 'succeeded',
          pieces: [],
          person_photo_path: 'user-1/p.webp',
          total_steps: 1,
          completed_steps: 1,
          result_path: 'user-1/b.webp',
          error: null,
          created_at: '2026-12-25T10:02:00Z',
          finished_at: '2026-12-25T10:03:00Z',
        },
        {
          id: 'j3',
          user_id: 'user-2',
          status: 'succeeded',
          pieces: [],
          person_photo_path: 'user-2/p.webp',
          total_steps: 1,
          completed_steps: 1,
          result_path: 'user-2/c.webp',
          error: null,
          created_at: '2026-12-25T10:04:00Z',
          finished_at: '2026-12-25T10:05:00Z',
        },
      ],
      tryon_cache: [
        { key: 'k1', user_id: 'user-1', result_path: 'user-1/a.webp' },
        { key: 'k2', user_id: 'user-2', result_path: 'user-2/c.webp' },
      ],
    });

    const service = new TryOnService(fake.supabase, {} as TryOnWorkerClient);
    const res = await service.deleteAllJobs('user-1');

    expect(res).toEqual({ deleted: 2 });
    expect(fake.tables.tryon_jobs.map((j) => j.id)).toEqual(['j3']);
    expect(fake.tables.tryon_cache.map((c) => c.key)).toEqual(['k2']);
    expect(fake.removed).toHaveLength(1);
    expect(new Set(fake.removed[0].paths)).toEqual(
      new Set([
        'user-1/a.webp',
        'user-1/a.thumb.webp',
        'user-1/b.webp',
        'user-1/b.thumb.webp',
      ]),
    );
  });

  it('cancels a running job on delete so the worker skips remaining steps', async () => {
    const pieces = [makePiece('bot-1', 'bottom'), makePiece('top-1', 'top')];
    const fake = createFakeSupabase({
      tryon_jobs: [
        {
          id: 'job-run',
          user_id: 'user-1',
          status: 'queued',
          pieces,
          person_photo_path: 'user-1/p.webp',
          total_steps: 2,
          completed_steps: 0,
          result_path: null,
          error: null,
          created_at: '2026-12-25T10:00:00Z',
          finished_at: null,
        },
      ],
    });

    const jpeg = await sampleJpeg();
    const stepMock = jest.fn(async () => {
      // Simulate user deleting the job while step 1 is running
      await service.deleteJob('user-1', 'job-run');
      return jpeg;
    });
    const worker = {
      selectWorker: jest
        .fn()
        .mockResolvedValue({ role: 'main', engine: 'catvton', version: '1' }),
      step: stepMock,
    } as unknown as TryOnWorkerClient;

    const service = new TryOnService(fake.supabase, worker);

    // Invoke the private worker loop directly to verify step-by-step cancellation
    await (
      service as unknown as { process: (id: string) => Promise<void> }
    ).process('job-run');

    expect(stepMock).toHaveBeenCalledTimes(1);
    expect(fake.tables.tryon_jobs).toHaveLength(0);
    expect(fake.uploaded).toHaveLength(0);
  });

  it('does not restart a deleted look on the backup worker', async () => {
    const fake = createFakeSupabase({
      tryon_jobs: [
        {
          id: 'job-run',
          user_id: 'user-1',
          status: 'queued',
          pieces: [makePiece('top-1', 'top')],
          person_photo_path: 'user-1/p.webp',
          total_steps: 1,
          completed_steps: 0,
          result_path: null,
          error: null,
          created_at: '2026-12-25T10:00:00Z',
          finished_at: null,
        },
      ],
    });
    const stepMock = jest.fn(async () => {
      // The user deletes the look, then the main worker goes offline.
      await service.deleteJob('user-1', 'job-run');
      throw new TryOnWorkerError('offline', true);
    });
    const probeReady = jest
      .fn()
      .mockResolvedValue({ role: 'backup', engine: 'space', version: '1' });
    const worker = {
      selectWorker: jest
        .fn()
        .mockResolvedValue({ role: 'main', engine: 'catvton', version: '1' }),
      probeReady,
      step: stepMock,
    } as unknown as TryOnWorkerClient;
    const service = new TryOnService(fake.supabase, worker);

    await (
      service as unknown as { process: (id: string) => Promise<void> }
    ).process('job-run');

    expect(stepMock).toHaveBeenCalledTimes(1);
    expect(probeReady).not.toHaveBeenCalled();
    expect(fake.tables.tryon_jobs).toHaveLength(0);
    expect(fake.uploaded).toHaveLength(0);
  });
});
