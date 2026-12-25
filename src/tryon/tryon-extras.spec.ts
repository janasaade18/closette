import { SupabaseService } from '../supabase/supabase.service';
import { TryOnWorkerClient } from './tryon-worker.client';
import { extraKind } from './tryon-plan';
import { TryOnService } from './tryon.service';

type Row = Record<string, unknown>;

/** Just enough of Supabase to create a job. */
function fakeSupabase(tables: Record<string, Row[]>) {
  const inserted: Row[] = [];
  const from = (table: string) => {
    let rows = [...(tables[table] ?? [])];
    let added: Row | null = null;
    const builder = {
      select: () => builder,
      limit: () => builder,
      eq: (column: string, value: unknown) => {
        rows = rows.filter((row) => row[column] === value);
        return builder;
      },
      in: (column: string, values: unknown[]) => {
        rows = rows.filter((row) => values.includes(row[column]));
        return builder;
      },
      insert: (row: Row) => {
        added = { id: 'job-1', result_path: null, error: null, ...row };
        inserted.push(row);
        return builder;
      },
      single: () => Promise.resolve({ data: added, error: null }),
      maybeSingle: () =>
        Promise.resolve({ data: rows[0] ?? null, error: null }),
      then: (done: (value: { data: Row[]; error: null }) => unknown) =>
        Promise.resolve({ data: rows, error: null }).then(done),
    };
    return builder;
  };
  const storage = {
    from: () => ({
      getPublicUrl: (path: string) => ({
        data: { publicUrl: `https://cdn/${path}` },
      }),
    }),
  };
  const supabase = {
    getClient: () => ({ from, storage }),
    getWardrobeImagesBucket: () => 'wardrobe-images',
  } as unknown as SupabaseService;
  return { supabase, inserted };
}

const closet = (id: string, category: string, subcategory: string): Row => ({
  id,
  profile_id: 'me',
  category,
  subcategory,
  cutout_path: `${id}.webp`,
  cutout_url: `https://cdn/${id}.webp`,
});

const shop = (id: string, category: string, extra: Row = {}): Row => ({
  id,
  name: id,
  category,
  subcategory: null,
  image_path: `${id}.webp`,
  price: '45.00',
  brand_id: 'brand',
  is_active: true,
  photo_status: 'approved',
  brands: { name: 'Maison Nour', is_active: true },
  ...extra,
});

function setUp() {
  const fake = fakeSupabase({
    users: [{ id: 'me', tryon_photo_path: 'me/photo.webp' }],
    garments: [
      closet('shirt', 'tops', 'shirt'),
      closet('boots', 'footwear', 'boots'),
      closet('tote', 'accessories', 'bag'),
      closet('hoops', 'accessories', 'earrings'),
      { ...closet('hers', 'accessories', 'necklace'), profile_id: 'someone' },
    ],
    brand_products: [
      shop('scarf', 'Accessories'),
      shop('old-necklace', 'Jewelry', { subcategory: 'necklace' }),
      shop('rejected', 'Bags', { photo_status: 'rejected' }),
    ],
  });
  const service = new TryOnService(fake.supabase, {} as TryOnWorkerClient);
  // The look itself is tested elsewhere.
  (service as unknown as { process: () => Promise<void> }).process = () =>
    Promise.resolve();
  return { ...fake, service };
}

const mine = (id: string) => ({ source: 'closet' as const, id });
const fromShop = (id: string) => ({ source: 'shop' as const, id });

describe('What goes with a try-on look', () => {
  it('tells shoes, bags and accessories from clothes', () => {
    expect(extraKind('footwear', 'boots')).toBe('shoes');
    expect(extraKind('Shoes')).toBe('shoes');
    expect(extraKind('accessories', 'bag')).toBe('bag');
    expect(extraKind('Bags')).toBe('bag');
    expect(extraKind('accessories', 'earrings')).toBe('accessory');
    expect(extraKind('Jewelry')).toBe('accessory');
    expect(extraKind('tops', 'shirt')).toBeNull();
    expect(extraKind(null)).toBeNull();
  });

  it('is saved next to the look and never dressed on the person', async () => {
    const { service, inserted } = setUp();
    const view = await service.createJob(
      'me',
      [mine('shirt')],
      [mine('boots'), mine('hoops'), fromShop('old-necklace')],
    );
    expect(view.pieces.map((piece) => piece.id)).toEqual(['shirt']);
    expect(view.totalSteps).toBe(1);
    expect(view.extras.map((extra) => [extra.id, extra.kind])).toEqual([
      ['boots', 'shoes'],
      ['hoops', 'accessory'],
      ['old-necklace', 'accessory'],
    ]);
    expect(view.extras[2]).toMatchObject({
      imageUrl: 'https://cdn/old-necklace.webp',
      brandName: 'Maison Nour',
      price: 45,
    });
    expect(inserted[0].extras).toEqual(view.extras);
  });

  it('leaves out what is gone, hidden, not theirs, or clothes', async () => {
    const { service } = setUp();
    const view = await service.createJob(
      'me',
      [mine('shirt')],
      [
        mine('deleted'),
        mine('hers'),
        mine('shirt'),
        fromShop('rejected'),
        fromShop('scarf'),
        fromShop('scarf'),
      ],
    );
    expect(view.extras.map((extra) => extra.id)).toEqual(['scarf']);
  });

  it('still works without any, and before the database has the column', async () => {
    const { service, inserted } = setUp();
    const view = await service.createJob('me', [mine('shirt')]);
    expect(view.extras).toEqual([]);
    expect('extras' in inserted[0]).toBe(false);
  });
});
