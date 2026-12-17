import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import { HttpExceptionFilter } from '../src/common/filters/http-exception.filter';
import { ResponseInterceptor } from '../src/common/interceptors/response.interceptor';
import { BrandProductsController } from '../src/brands/brand-products.controller';
import { BrandProductsService } from '../src/brands/brand-products.service';
import { SupabaseService } from '../src/supabase/supabase.service';

const DIAMOND = 'd1000000-0000-4000-8000-000000000001';
const CHOKER = 'd1000000-0000-4000-8000-000000000005';

function productQuery(result: { data: unknown; error: unknown }) {
  return {
    select: () => ({
      eq: () => ({
        maybeSingle: () => Promise.resolve(result),
      }),
    }),
  };
}

type ErrorBody = {
  success: boolean;
  statusCode: number;
  message: string;
  code?: string;
  timestamp?: string;
};

describe('GET /brands/products/:id/try-on', () => {
  let app: INestApplication<App>;
  const from = jest.fn();

  beforeEach(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [BrandProductsController],
      providers: [
        BrandProductsService,
        {
          provide: SupabaseService,
          useValue: { getClient: () => ({ from }) },
        },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalFilters(new HttpExceptionFilter());
    app.useGlobalInterceptors(new ResponseInterceptor());
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  it('returns 404 in the project error format', async () => {
    from.mockReturnValue(productQuery({ data: null, error: null }));
    const response = await request(app.getHttpServer())
      .get(`/brands/products/${DIAMOND}/try-on`)
      .expect(404);
    const body = response.body as ErrorBody;

    expect(body.success).toBe(false);
    expect(body.statusCode).toBe(404);
    expect(body.code).toBe('product_not_found');
    expect(typeof body.message).toBe('string');
    expect(body.timestamp).toEqual(expect.any(String));
  });

  it('returns 422 try_on_disabled in the project error format', async () => {
    from.mockReturnValue(
      productQuery({
        data: {
          id: CHOKER,
          name: 'Silver Choker',
          is_active: true,
          jewelry_kind: 'necklace',
          necklace_length_mm: '350.0',
          necklace_width_mm: '4.00',
          pendant_diameter_mm: null,
          try_on_asset_url: 'https://cdn.example.com/choker.png',
          try_on_enabled: false,
          brands: { is_active: true },
        },
        error: null,
      }),
    );
    const response = await request(app.getHttpServer())
      .get(`/brands/products/${CHOKER}/try-on`)
      .expect(422);

    const body = response.body as ErrorBody;
    expect(body).toMatchObject({
      success: false,
      statusCode: 422,
      code: 'try_on_disabled',
    });
    expect(typeof body.message).toBe('string');
  });
});
