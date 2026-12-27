import { NotFoundException } from '@nestjs/common';
import { SupabaseService } from './supabase.service';
import { TryOnService } from '../tryon/tryon.service';
import { TryOnWorkerClient } from '../tryon/tryon-worker.client';
import { ResolvedPiece } from '../tryon/tryon-plan';

type Row = Record<string, unknown>;

function setup() {
  let rows: Row[] = [
    {
      id: 'active',
      profile_id: 'user-1',
      category: 'tops',
      subcategory: 't-shirt',
      cutout_path: 'user-1/active.png',
      cutout_url: null,
      trashed_at: null,
    },
    {
      id: 'trashed',
      profile_id: 'user-1',
      category: 'tops',
      subcategory: 'shirt',
      cutout_path: 'user-1/trashed.png',
      cutout_url: null,
      trashed_at: '2026-12-20T00:00:00Z',
    },
    {
      id: 'other',
      profile_id: 'user-2',
      category: 'tops',
      subcategory: 'shirt',
      cutout_path: 'user-2/other.png',
      cutout_url: null,
      trashed_at: null,
    },
  ];
  const remove = jest.fn().mockResolvedValue({ data: [], error: null });

  const from = jest.fn((table: string) => {
    if (table !== 'garments') throw new Error(`Unexpected table ${table}`);
    const filters: Array<(row: Row) => boolean> = [];
    let action: 'select' | 'update' | 'delete' = 'select';
    let patch: Row = {};
    const run = () => {
      const hit = rows.filter((row) => filters.every((f) => f(row)));
      if (action === 'update') hit.forEach((row) => Object.assign(row, patch));
      if (action === 'delete') rows = rows.filter((row) => !hit.includes(row));
      return hit;
    };
    const builder = {
      select: () => builder,
      update: (fields: Row) => {
        action = 'update';
        patch = fields;
        return builder;
      },
      delete: () => {
        action = 'delete';
        return builder;
      },
      eq: (col: string, value: unknown) => {
        filters.push((row) => row[col] === value);
        return builder;
      },
      in: (col: string, values: unknown[]) => {
        filters.push((row) => values.includes(row[col]));
        return builder;
      },
      is: (col: string, value: unknown) => {
        filters.push((row) => row[col] === value);
        return builder;
      },
      order: () => builder,
      maybeSingle: () =>
        Promise.resolve({ data: run()[0] ?? null, error: null }),
      single: () => {
        const row = run()[0];
        return Promise.resolve(
          row
            ? { data: row, error: null }
            : { data: null, error: { message: 'No row' } },
        );
      },
      then: (
        resolve: (value: { data: Row[]; error: null }) => unknown,
        reject?: (reason: unknown) => unknown,
      ) => Promise.resolve({ data: run(), error: null }).then(resolve, reject),
    };
    return builder;
  });

  const client = { from, storage: { from: () => ({ remove }) } };
  const supabase = Object.create(SupabaseService.prototype) as SupabaseService;
  Object.assign(supabase, {
    client,
    configService: { get: () => undefined },
  });

  return { supabase, remove, rows: () => rows };
}

describe('CLOSET-4 trashed garments in Nest', () => {
  it('lists only active garments of the profile', async () => {
    const { supabase } = setup();
    const list = await supabase.listGarmentsForProfile('user-1');
    expect(list.map((row) => row.id)).toEqual(['active']);
  });

  it('ignores trashed garments when finding, updating and deleting', async () => {
    const { supabase, remove, rows } = setup();
    await expect(
      supabase.findGarment('active', 'user-1'),
    ).resolves.toMatchObject({ id: 'active' });
    await expect(supabase.findGarment('trashed', 'user-1')).resolves.toBeNull();
    await expect(
      supabase.updateGarment('trashed', 'user-1', { category: 'bottoms' }),
    ).rejects.toThrow();
    await expect(supabase.deleteGarment('trashed', 'user-1')).resolves.toEqual({
      deleted: false,
    });
    expect(remove).not.toHaveBeenCalled();
    expect(rows().find((row) => row.id === 'trashed')).toMatchObject({
      category: 'tops',
    });
  });

  it('resolves active closet pieces for try-on and rejects trashed ones', async () => {
    const { supabase } = setup();
    const service = new TryOnService(supabase, {} as TryOnWorkerClient);
    const tryOn = service as unknown as {
      resolvePieces: (
        userId: string,
        requested: Array<{ source: 'closet'; id: string }>,
      ) => Promise<ResolvedPiece[]>;
    };

    const active = await tryOn.resolvePieces('user-1', [
      { source: 'closet', id: 'active' },
    ]);
    expect(active.map((piece) => piece.id)).toEqual(['active']);

    await expect(
      tryOn.resolvePieces('user-1', [{ source: 'closet', id: 'trashed' }]),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});
