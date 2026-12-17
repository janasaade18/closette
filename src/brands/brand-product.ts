/** Snake_case brand_products row, including necklace try-on columns. */
export type BrandProduct = {
  id: string;
  brand_id?: string | null;
  name: string;
  description?: string | null;
  price?: number | string | null;
  category?: string | null;
  subcategory?: string | null;
  image_url?: string | null;
  is_active?: boolean | null;
  primary_color?: string | null;
  formality?: string | null;
  style_tags?: string[] | null;
  jewelry_kind?: string | null;
  necklace_length_mm?: number | string | null;
  necklace_width_mm?: number | string | null;
  pendant_diameter_mm?: number | string | null;
  try_on_asset_url?: string | null;
  try_on_enabled?: boolean | null;
};

export type BrandProductView = {
  id: string;
  brandId: string | null;
  name: string;
  description: string | null;
  price: number | null;
  category: string | null;
  subcategory: string | null;
  imageUrl: string | null;
  isActive: boolean;
  primaryColor: string | null;
  formality: string | null;
  styleTags: string[];
  jewelryKind: string | null;
  necklaceLengthMm: number | null;
  necklaceWidthMm: number | null;
  pendantDiameterMm: number | null;
  tryOnAssetUrl: string | null;
  tryOnEnabled: boolean;
};

export const NECKLACE_REFERENCE_LENGTH_MM = 450;
export const NECKLACE_MIN_SCALE = 0.55;
export const NECKLACE_MAX_SCALE = 1.7;

export function toMeasurement(value: unknown): number | null {
  if (value == null || value === '') return null;
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(number) ? number : null;
}

/** https URL whose path ends in .png or .webp. The query string is ignored. */
export function isTryOnAssetUrl(value: unknown): value is string {
  if (typeof value !== 'string' || !/^https:\/\//i.test(value)) return false;
  const path = value.split('?')[0] ?? '';
  return /\.(png|webp)$/i.test(path);
}

export function necklaceDefaultScale(lengthMm: number | null): number {
  if (lengthMm == null) return 1;
  const raw = lengthMm / NECKLACE_REFERENCE_LENGTH_MM;
  const clamped = Math.min(
    NECKLACE_MAX_SCALE,
    Math.max(NECKLACE_MIN_SCALE, raw),
  );
  return Math.round(clamped * 100) / 100;
}

export function serializeBrandProduct(row: BrandProduct): BrandProductView {
  return {
    id: row.id,
    brandId: row.brand_id ?? null,
    name: row.name,
    description: row.description ?? null,
    price: toMeasurement(row.price),
    category: row.category ?? null,
    subcategory: row.subcategory ?? null,
    imageUrl: row.image_url ?? null,
    isActive: row.is_active !== false,
    primaryColor: row.primary_color ?? null,
    formality: row.formality ?? null,
    styleTags: row.style_tags ?? [],
    jewelryKind: row.jewelry_kind ?? null,
    necklaceLengthMm: toMeasurement(row.necklace_length_mm),
    necklaceWidthMm: toMeasurement(row.necklace_width_mm),
    pendantDiameterMm: toMeasurement(row.pendant_diameter_mm),
    tryOnAssetUrl: row.try_on_asset_url ?? null,
    tryOnEnabled: row.try_on_enabled === true,
  };
}
