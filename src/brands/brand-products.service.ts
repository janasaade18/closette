import {
  HttpException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { SupabaseService } from '../supabase/supabase.service';
import {
  BrandProduct,
  isTryOnAssetUrl,
  necklaceDefaultScale,
  NECKLACE_MAX_SCALE,
  NECKLACE_MIN_SCALE,
  serializeBrandProduct,
} from './brand-product';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type BrandEmbed = { is_active?: boolean | null } | null;

type TryOnRow = BrandProduct & {
  brands?: BrandEmbed | BrandEmbed[];
};

export type NecklaceTryOn = {
  productId: string;
  name: string;
  kind: 'necklace';
  assetUrl: string;
  assetFormat: 'image';
  specs: {
    necklaceLengthMm: number | null;
    necklaceWidthMm: number | null;
    pendantDiameterMm: number | null;
  };
  placement: {
    alignTo: 'neck';
    defaultScale: number;
    minScale: number;
    maxScale: number;
  };
};

@Injectable()
export class BrandProductsService {
  private readonly logger = new Logger(BrandProductsService.name);

  constructor(private readonly supabase: SupabaseService) {}

  async tryOn(id: string): Promise<NecklaceTryOn> {
    if (!UUID.test(id)) {
      throw new NotFoundException({
        message: 'Product not found.',
        code: 'product_not_found',
      });
    }

    let row: TryOnRow | null;
    try {
      const { data, error } = await this.supabase
        .getClient()
        .from('brand_products')
        .select(
          'id, name, is_active, jewelry_kind, necklace_length_mm, necklace_width_mm, pendant_diameter_mm, try_on_asset_url, try_on_enabled, brands(is_active)',
        )
        .eq('id', id)
        .maybeSingle();
      if (error) {
        this.logger.error(error);
        throw new InternalServerErrorException({
          message: 'Could not load the try-on for this product.',
        });
      }
      row = data;
    } catch (error) {
      if (error instanceof HttpException) throw error;
      this.logger.error(error);
      throw new InternalServerErrorException({
        message: 'Could not load the try-on for this product.',
      });
    }

    if (!row || row.is_active === false || !brandIsActive(row.brands)) {
      throw new NotFoundException({
        message: 'Product not found.',
        code: 'product_not_found',
      });
    }

    const product = serializeBrandProduct(row);
    if (product.jewelryKind !== 'necklace') {
      throw new UnprocessableEntityException({
        message: 'This product is not a necklace.',
        code: 'not_a_necklace',
      });
    }
    if (product.tryOnEnabled !== true) {
      throw new UnprocessableEntityException({
        message: 'Try-on is turned off for this product.',
        code: 'try_on_disabled',
      });
    }
    if (!isTryOnAssetUrl(product.tryOnAssetUrl)) {
      throw new UnprocessableEntityException({
        message: 'This product has no try-on overlay.',
        code: 'try_on_asset_missing',
      });
    }

    return {
      productId: product.id,
      name: product.name,
      kind: 'necklace',
      assetUrl: product.tryOnAssetUrl,
      assetFormat: 'image',
      specs: {
        necklaceLengthMm: product.necklaceLengthMm,
        necklaceWidthMm: product.necklaceWidthMm,
        pendantDiameterMm: product.pendantDiameterMm,
      },
      placement: {
        alignTo: 'neck',
        defaultScale: necklaceDefaultScale(product.necklaceLengthMm),
        minScale: NECKLACE_MIN_SCALE,
        maxScale: NECKLACE_MAX_SCALE,
      },
    };
  }
}

function brandIsActive(brands: TryOnRow['brands']): boolean {
  const brand = Array.isArray(brands) ? brands[0] : brands;
  return brand?.is_active === true;
}
