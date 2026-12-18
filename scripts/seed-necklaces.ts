import { readFile } from 'fs/promises';
import { createClient } from '@supabase/supabase-js';
import {
  assertOverlayTransparent,
  generateNecklaceAssets,
} from './necklace-assets/generate';
import { loadEnv } from './load-env';
import { NECKLACE_SEEDS } from './necklace-products';

const OVERLAY_BUCKET = 'try-on-assets';
const PHOTO_BUCKET = 'brand-product-images';

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(
      `Missing ${name}. Add it to .env before seeding necklaces.`,
    );
  }
  return value;
}

async function assertImage(
  url: string,
  label: string,
  overlay: boolean,
): Promise<void> {
  const response = await fetch(url);
  const type = (response.headers.get('content-type') ?? '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  const allowed = overlay
    ? ['image/png', 'image/webp']
    : ['image/png', 'image/webp', 'image/jpeg'];
  if (response.status !== 200 || !allowed.includes(type)) {
    throw new Error(
      `${label} ${url} returned HTTP ${response.status} content-type ${type || 'missing'}. Expected ${allowed.join(' or ')}.`,
    );
  }
}

async function main(): Promise<void> {
  loadEnv();
  const supabaseUrl = requiredEnv('SUPABASE_URL').replace(/\/$/, '');
  const serviceKey = requiredEnv('SUPABASE_SERVICE_ROLE_KEY');
  const client = createClient(supabaseUrl, serviceKey);
  const assets = await generateNecklaceAssets();

  const { data: brands, error: brandError } = await client
    .from('brands')
    .select('id, name')
    .in('name', ['Zara', 'Bershka']);
  if (brandError) {
    throw new Error(`Could not look up brands: ${brandError.message}`);
  }
  const brandId = new Map(
    (brands ?? []).map((brand) => [brand.name as string, brand.id as string]),
  );
  for (const name of ['Zara', 'Bershka']) {
    if (!brandId.get(name)) {
      throw new Error(
        `Brand "${name}" was not found. Run the marketplace seed first (supabase/migrations/20261118_muse_marketplace_seed.sql). Do not create a duplicate brand.`,
      );
    }
  }

  for (const product of NECKLACE_SEEDS) {
    const brand = brandId.get(product.brandName);
    if (!brand) {
      throw new Error(`Brand "${product.brandName}" was not found.`);
    }
    const files = assets.get(product.id);
    if (!files) throw new Error(`Missing generated assets for ${product.name}`);

    const overlayPath = `${brand}/${product.id}.png`;
    const photoPath = `${brand}/${product.id}.jpg`;
    await assertOverlayTransparent(files.overlayPath, product.name);
    const overlayBytes = await readFile(files.overlayPath);
    const photoBytes = await readFile(files.photoPath);

    const overlayUpload = await client.storage
      .from(OVERLAY_BUCKET)
      .upload(overlayPath, overlayBytes, {
        contentType: 'image/png',
        upsert: true,
        cacheControl: '60',
      });
    if (overlayUpload.error) {
      throw new Error(
        `Overlay upload failed for ${product.name}: ${overlayUpload.error.message}`,
      );
    }
    const photoUpload = await client.storage
      .from(PHOTO_BUCKET)
      .upload(photoPath, photoBytes, {
        contentType: 'image/jpeg',
        upsert: true,
      });
    if (photoUpload.error) {
      throw new Error(
        `Photo upload failed for ${product.name}: ${photoUpload.error.message}`,
      );
    }

    const tryOnAssetUrl = client.storage
      .from(OVERLAY_BUCKET)
      .getPublicUrl(overlayPath).data.publicUrl;
    const imageUrl = client.storage.from(PHOTO_BUCKET).getPublicUrl(photoPath)
      .data.publicUrl;

    const { error } = await client.from('brand_products').upsert(
      {
        id: product.id,
        brand_id: brand,
        name: product.name,
        description: product.description,
        price: product.price,
        category: 'Jewelry',
        subcategory: 'necklace',
        measure_status: 'manual',
        measure_confidence: null,
        measure_model_version: null,
        image_url: imageUrl,
        is_active: true,
        primary_color: product.primaryColor,
        formality: product.formality,
        style_tags: product.styleTags,
        gender: 'unisex',
        jewelry_kind: 'necklace',
        necklace_length_mm: product.lengthMm,
        necklace_width_mm: product.widthMm,
        pendant_diameter_mm: product.pendantMm,
        try_on_asset_url: tryOnAssetUrl,
        try_on_enabled: product.tryOnEnabled,
      },
      { onConflict: 'id' },
    );
    if (error) {
      throw new Error(`Upsert failed for ${product.name}: ${error.message}`);
    }
    console.log(
      `${product.id} ${product.name} image=${imageUrl} overlay=${tryOnAssetUrl}`,
    );
  }

  for (const product of NECKLACE_SEEDS) {
    const { data, error } = await client
      .from('brand_products')
      .select('image_url, try_on_asset_url')
      .eq('id', product.id)
      .single();
    if (error || !data?.image_url || !data.try_on_asset_url) {
      throw new Error(`Seeded URLs missing for ${product.name}`);
    }
    await assertImage(data.image_url, `${product.name} product photo`, false);
    await assertImage(data.try_on_asset_url, `${product.name} overlay`, true);
  }
  console.log(`Seeded ${NECKLACE_SEEDS.length} necklaces.`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
