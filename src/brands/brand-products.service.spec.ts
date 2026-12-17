import {
  InternalServerErrorException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { BrandProductsService } from './brand-products.service';
import { SupabaseService } from '../supabase/supabase.service';

const DIAMOND = 'd1000000-0000-4000-8000-000000000001';
const ASSET = 'https://cdn.example.com/try-on-assets/brand/diamond.png';

function productQuery(result: { data: unknown; error: unknown }) {
  return {
    select: () => ({
      eq: () => ({
        maybeSingle: () => Promise.resolve(result),
      }),
    }),
  };
}

function necklace(overrides: Record<string, unknown> = {}) {
  return {
    id: DIAMOND,
    name: 'Diamond Necklace',
    is_active: true,
    jewelry_kind: 'necklace',
    necklace_length_mm: '450.0',
    necklace_width_mm: '1.50',
    pendant_diameter_mm: '8.0',
    try_on_asset_url: ASSET,
    try_on_enabled: true,
    brands: { is_active: true },
    ...overrides,
  };
}

describe('BrandProductsService.tryOn', () => {
  const from = jest.fn();
  const supabase = {
    getClient: () => ({ from }),
  } as unknown as SupabaseService;
  const service = new BrandProductsService(supabase);

  beforeEach(() => {
    from.mockReset();
  });

  it('returns the necklace try-on payload', async () => {
    from.mockReturnValue(productQuery({ data: necklace(), error: null }));

    await expect(service.tryOn(DIAMOND)).resolves.toEqual({
      productId: DIAMOND,
      name: 'Diamond Necklace',
      kind: 'necklace',
      assetUrl: ASSET,
      assetFormat: 'image',
      specs: {
        necklaceLengthMm: 450,
        necklaceWidthMm: 1.5,
        pendantDiameterMm: 8,
      },
      placement: {
        alignTo: 'neck',
        defaultScale: 1,
        minScale: 0.55,
        maxScale: 1.7,
      },
    });
  });

  it('returns null specs and defaultScale 1 when measurements are missing', async () => {
    from.mockReturnValue(
      productQuery({
        data: necklace({
          necklace_length_mm: null,
          necklace_width_mm: null,
          pendant_diameter_mm: null,
        }),
        error: null,
      }),
    );

    const result = await service.tryOn(DIAMOND);
    expect(result.specs).toEqual({
      necklaceLengthMm: null,
      necklaceWidthMm: null,
      pendantDiameterMm: null,
    });
    expect(result.placement.defaultScale).toBe(1);
  });

  it.each([
    [700, 1.56],
    [1200, 1.7],
    [250, 0.56],
  ])('clamps defaultScale for %s mm to %s', async (length, scale) => {
    from.mockReturnValue(
      productQuery({
        data: necklace({ necklace_length_mm: String(length) }),
        error: null,
      }),
    );
    const result = await service.tryOn(DIAMOND);
    expect(result.placement.defaultScale).toBe(scale);
  });

  it('returns 404 when the product does not exist', async () => {
    from.mockReturnValue(productQuery({ data: null, error: null }));
    await expect(service.tryOn(DIAMOND)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('returns 404 for a malformed id without querying', async () => {
    await expect(service.tryOn('not-a-uuid')).rejects.toMatchObject({
      response: { code: 'product_not_found' },
    });
    expect(from).not.toHaveBeenCalled();
  });

  it('returns 404 for an inactive product', async () => {
    from.mockReturnValue(
      productQuery({ data: necklace({ is_active: false }), error: null }),
    );
    await expect(service.tryOn(DIAMOND)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('returns 404 for an inactive brand', async () => {
    from.mockReturnValue(
      productQuery({
        data: necklace({ brands: { is_active: false } }),
        error: null,
      }),
    );
    await expect(service.tryOn(DIAMOND)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('returns 422 not_a_necklace even when the name says necklace', async () => {
    from.mockReturnValue(
      productQuery({
        data: necklace({
          name: 'Navy Necklace Blazer',
          jewelry_kind: null,
          necklace_length_mm: null,
          necklace_width_mm: null,
          pendant_diameter_mm: null,
        }),
        error: null,
      }),
    );
    await expect(service.tryOn(DIAMOND)).rejects.toMatchObject({
      response: { code: 'not_a_necklace' },
    });
  });

  it('returns 422 when try-on is disabled', async () => {
    from.mockReturnValue(
      productQuery({ data: necklace({ try_on_enabled: false }), error: null }),
    );
    await expect(service.tryOn(DIAMOND)).rejects.toMatchObject({
      response: { code: 'try_on_disabled' },
    });
  });

  it.each([
    null,
    'http://cdn.example.com/a.png',
    'https://cdn.example.com/a.jpg',
  ])('returns 422 try_on_asset_missing for %s', async (url) => {
    from.mockReturnValue(
      productQuery({
        data: necklace({ try_on_asset_url: url }),
        error: null,
      }),
    );
    await expect(service.tryOn(DIAMOND)).rejects.toBeInstanceOf(
      UnprocessableEntityException,
    );
    await expect(service.tryOn(DIAMOND)).rejects.toMatchObject({
      response: { code: 'try_on_asset_missing' },
    });
  });

  it('returns 500 when Supabase errors', async () => {
    from.mockReturnValue(
      productQuery({ data: null, error: { message: 'connection reset' } }),
    );
    await expect(service.tryOn(DIAMOND)).rejects.toBeInstanceOf(
      InternalServerErrorException,
    );
  });
});
