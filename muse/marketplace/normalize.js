/**
 * Marketplace products are Muse garments plus commerce fields.
 * source is always "marketplace" so mixed outfits stay auditable.
 */
import { normalizeGarment } from "../schemas/garment.js";
import { normToken } from "../schemas/constants.js";

function readMm(value) {
  if (value == null || value === "") return null;
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) ? number : null;
}

function readSizes(raw) {
  if (Array.isArray(raw.sizes)) {
    return raw.sizes.map((entry) => String(entry).trim()).filter(Boolean);
  }
  if (raw.size != null && String(raw.size).trim()) return [String(raw.size).trim()];
  return [];
}

export function normalizeMarketplaceProduct(raw) {
  const base = normalizeGarment(raw);
  const price = typeof raw.price === "number" && Number.isFinite(raw.price) ? raw.price : null;
  const availability = base.availability ?? normToken(raw.stock_status);
  const inStock =
    raw.in_stock === false || availability === "sold_out" || availability === "unavailable"
      ? false
      : true;
  const genderRaw =
    typeof raw.gender === "string"
      ? raw.gender.trim().toLowerCase()
      : typeof raw.target_gender === "string"
        ? raw.target_gender.trim().toLowerCase()
        : "unisex";
  return {
    ...base,
    source: "marketplace",
    name: typeof raw.name === "string" ? raw.name.trim() : null,
    brand: typeof raw.brand === "string" ? raw.brand.trim() : null,
    price,
    currency: typeof raw.currency === "string" ? raw.currency.trim().toUpperCase() : "USD",
    sizes: readSizes(raw),
    inStock,
    productId: base.id,
    gender: genderRaw || "unisex",
    imageUrl:
      typeof raw.image_url === "string"
        ? raw.image_url.trim()
        : typeof raw.imageUrl === "string"
          ? raw.imageUrl.trim()
          : null,
    jewelryKind:
      typeof raw.jewelry_kind === "string"
        ? raw.jewelry_kind
        : typeof raw.jewelryKind === "string"
          ? raw.jewelryKind
          : null,
    necklaceLengthMm: readMm(raw.necklace_length_mm ?? raw.necklaceLengthMm),
    necklaceWidthMm: readMm(raw.necklace_width_mm ?? raw.necklaceWidthMm),
    pendantDiameterMm: readMm(raw.pendant_diameter_mm ?? raw.pendantDiameterMm),
    tryOnAssetUrl:
      typeof raw.try_on_asset_url === "string"
        ? raw.try_on_asset_url
        : typeof raw.tryOnAssetUrl === "string"
          ? raw.tryOnAssetUrl
          : null,
    tryOnEnabled: raw.try_on_enabled === true || raw.tryOnEnabled === true,
  };
}

export function isMarketplaceItem(item) {
  return item?.source === "marketplace";
}
