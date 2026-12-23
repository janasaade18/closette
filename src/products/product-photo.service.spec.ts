import { ConfigService } from '@nestjs/config';
import sharp from 'sharp';
import { SupabaseService } from '../supabase/supabase.service';
import { ProductPhotoService } from './product-photo.service';

type Row = Record<string, unknown> & { id: string };

function product(id: string, fields: Partial<Row> = {}): Row {
  return {
    id,
    category: 'Tops',
    image_path: `brand/display/${id}.jpg`,
    image_url: null,
    photo_status: 'pending',
    photo_check_requested: false,
    photo_decided_by: null,
    photo_source_url: null,
    subcategory: null,
    primary_color: null,
    details_detected: false,
    corrected_fields: [],
    ...fields,
  };
}

const APPROVED = {
  status: 'approved',
  reasons: [],
  tips: [],
  details: {
    subcategory: 't-shirt',
    sure: true,
    color: { primary: { name: 'lime' }, secondary: [{ name: 'white' }] },
    pattern: { primary: 'solid' },
  },
};
const OUTFIT = {
  status: 'rejected',
  reasons: [{ code: 'full_outfit', message: 'This shows a full outfit.' }],
  tips: [],
  details: null,
};

describe('ProductPhotoService', () => {
  let rows: Row[];
  let files: Map<string, Buffer>;
  let photo: Buffer;

  /** Just enough of supabase-js for this service. */
  function client() {
    const from = () => {
      const filters: Array<(row: Row) => boolean> = [];
      let patch: Record<string, unknown> | null = null;
      const query = {
        select: () => query,
        update: (value: Record<string, unknown>) => {
          patch = value;
          return query;
        },
        or: () => {
          filters.push(
            (row) =>
              (row.photo_status === 'pending' ||
                row.photo_check_requested === true) &&
              Boolean(row.image_path ?? row.image_url),
          );
          return query;
        },
        eq: (column: string, value: unknown) => {
          filters.push((row) => row[column] === value);
          return query;
        },
        is: (column: string, value: unknown) => {
          filters.push((row) => row[column] === value);
          return query;
        },
        not: (column: string, _operator: string, list: string) => {
          filters.push((row) => !list.includes(String(row[column])));
          return query;
        },
        order: () => query,
        limit: () => query,
        then: (done: (reply: unknown) => unknown) => {
          const found = rows.filter((row) => filters.every((f) => f(row)));
          if (patch) found.forEach((row) => Object.assign(row, patch));
          return Promise.resolve({
            data: found.map((row) => ({ ...row })),
            error: null,
          }).then(done);
        },
      };
      return query;
    };
    return {
      from,
      storage: {
        from: () => ({
          download: (path: string) => {
            const file = files.get(path);
            return Promise.resolve(
              file
                ? { data: new Blob([new Uint8Array(file)]), error: null }
                : { data: null, error: { message: 'Object not found' } },
            );
          },
          upload: (path: string, file: Buffer) => {
            files.set(path, file);
            return Promise.resolve({ error: null });
          },
        }),
      },
    };
  }

  function service() {
    const supabase = client();
    return new ProductPhotoService(
      { getClient: () => supabase } as unknown as SupabaseService,
      { get: () => undefined } as unknown as ConfigService,
    );
  }

  const answer = (body: unknown, status = 200) =>
    jest
      .spyOn(global, 'fetch')
      .mockImplementation(() =>
        Promise.resolve(new Response(JSON.stringify(body), { status })),
      );

  beforeEach(async () => {
    jest.restoreAllMocks();
    photo = await sharp({
      create: { width: 2400, height: 3000, channels: 3, background: '#9c3' },
    })
      .jpeg()
      .toBuffer();
    rows = [product('one')];
    files = new Map([['brand/display/one.jpg', photo]]);
  });

  it('approves a photo, keeps its own smaller copy and fills in the details', async () => {
    answer(APPROVED);
    await service().round();
    expect(rows[0]).toMatchObject({
      photo_status: 'approved',
      image_url: null,
      subcategory: 't-shirt',
      primary_color: 'lime',
      secondary_colors: ['white'],
      pattern: 'solid',
      details_detected: true,
    });
    const path = String(rows[0].image_path);
    expect(path).toMatch(/^checked\/one\/[0-9a-f]{20}\.webp$/);
    const copy = await sharp(files.get(path)).metadata();
    expect(copy.height).toBe(1600);
    expect(copy.format).toBe('webp');
  });

  it('rejects an outfit and keeps the reason for the brand', async () => {
    answer(OUTFIT);
    await service().round();
    expect(rows[0].photo_status).toBe('rejected');
    expect(rows[0].photo_reasons).toEqual(OUTFIT.reasons);
    expect(rows[0].primary_color).toBeNull();
  });

  it('leaves products waiting while the garment service is off', async () => {
    jest.spyOn(global, 'fetch').mockRejectedValue(new Error('ECONNREFUSED'));
    const checker = service();
    await checker.round();
    expect(rows[0].photo_status).toBe('pending');
    jest.restoreAllMocks();
    answer(APPROVED);
    await checker.round();
    expect(rows[0].photo_status).toBe('approved');
  });

  it('does not use an answer about a photo that was replaced meanwhile', async () => {
    jest.spyOn(global, 'fetch').mockImplementation(() => {
      rows[0].image_path = 'brand/display/new.jpg';
      return Promise.resolve(new Response(JSON.stringify(APPROVED)));
    });
    await service().round();
    expect(rows[0].photo_status).toBe('pending');
    expect(rows[0].image_path).toBe('brand/display/new.jpg');
  });

  it('keeps details that a person typed', async () => {
    rows = [product('one', { subcategory: 'polo', primary_color: 'navy' })];
    answer(APPROVED);
    await service().round();
    expect(rows[0].photo_status).toBe('approved');
    expect(rows[0].subcategory).toBe('polo');
    expect(rows[0].primary_color).toBe('navy');
  });

  it('never overwrites fields listed in corrected_fields on re-check', async () => {
    rows = [
      product('one', {
        photo_status: 'approved',
        photo_check_requested: true,
        details_detected: true,
        subcategory: 'blouse',
        primary_color: 'olive',
        pattern: 'floral',
        corrected_fields: ['primary_color', 'pattern'],
      }),
    ];
    answer(APPROVED);
    await service().round();
    expect(rows[0].photo_status).toBe('approved');
    // Uncorrected field updates from ML; brand-corrected fields stay untouched.
    expect(rows[0].subcategory).toBe('t-shirt');
    expect(rows[0].primary_color).toBe('olive');
    expect(rows[0].pattern).toBe('floral');
  });

  it('leaves all three detected fields alone when all are in corrected_fields', async () => {
    rows = [
      product('one', {
        photo_status: 'approved',
        photo_check_requested: true,
        details_detected: true,
        subcategory: 'polo',
        primary_color: 'navy',
        pattern: 'striped',
        corrected_fields: ['subcategory', 'primary_color', 'pattern'],
      }),
    ];
    answer(APPROVED);
    await service().round();
    expect(rows[0].subcategory).toBe('polo');
    expect(rows[0].primary_color).toBe('navy');
    expect(rows[0].pattern).toBe('striped');
  });

  it('skips products without a photo and those already decided', async () => {
    rows = [
      product('empty', { image_path: null }),
      product('done', { photo_status: 'approved' }),
    ];
    const asked = answer(OUTFIT);
    await service().round();
    expect(asked).not.toHaveBeenCalled();
  });

  it('keeps an older product visible while it is checked again', async () => {
    rows = [
      product('one', { photo_status: 'approved', photo_check_requested: true }),
    ];
    answer(OUTFIT);
    await service().round();
    expect(rows[0].photo_status).toBe('rejected');
    expect(rows[0].photo_check_requested).toBe(false);
  });

  it('rejects files that are not photos and links that are not public', async () => {
    rows = [
      product('one'),
      product('two', {
        image_path: null,
        image_url: 'https://127.0.0.1/a.jpg',
      }),
    ];
    files.set('brand/display/one.jpg', Buffer.from('not a photo'));
    const asked = answer(APPROVED);
    await service().round();
    expect(asked).not.toHaveBeenCalled();
    expect(rows[0].photo_reasons).toMatchObject([{ code: 'unreadable' }]);
    expect(rows[1].photo_reasons).toMatchObject([{ code: 'broken_link' }]);
  });

  it('does not let one broken product block the rest', async () => {
    rows = [product('gone'), product('one')];
    answer(APPROVED);
    await service().round();
    expect(rows[0].photo_status).toBe('pending');
    expect(rows[1].photo_status).toBe('approved');
  });
});
