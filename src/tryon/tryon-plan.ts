import { createHash } from 'crypto';

/**
 * Pure rules for See it on me: which slot a piece fills, whether an outfit is
 * valid, the order layers are applied in, and the cache key of each step.
 * No Supabase or network here, so it is easy to unit test.
 */

export type TryOnSlot = 'top' | 'bottom' | 'dress' | 'outer';
export type ClothType = 'upper' | 'lower' | 'overall' | 'outer';
export type PieceSource = 'closet' | 'shop';

export type ResolvedPiece = {
  source: PieceSource;
  id: string;
  slot: TryOnSlot;
  name: string;
  /** Storage bucket + path of the garment image sent to the model. */
  imageBucket: string;
  imagePath: string;
  imageUrl: string | null;
  brandId: string | null;
  brandName: string | null;
  price: number | null;
};

/** Layers go on bottom first, then top or dress, then the outer layer. */
export const SLOT_ORDER: readonly TryOnSlot[] = [
  'bottom',
  'top',
  'dress',
  'outer',
];

export const CLOTH_TYPE_BY_SLOT: Record<TryOnSlot, ClothType> = {
  top: 'upper',
  bottom: 'lower',
  dress: 'overall',
  outer: 'outer',
};

export const SLOT_LABELS: Record<TryOnSlot, string> = {
  top: 'top',
  bottom: 'bottom',
  dress: 'dress',
  outer: 'outer layer',
};

export const MAX_PIECES = 3;

// Mirrors the closet classifier taxonomy (ml/garment/taxonomy.json).
const CLOSET_GROUP_SLOTS: Record<string, TryOnSlot> = {
  tops: 'top',
  bottoms: 'bottom',
  'one-piece': 'dress',
  outerwear: 'outer',
};

const CLOSET_TYPE_SLOTS: Record<string, TryOnSlot> = {
  't-shirt': 'top',
  shirt: 'top',
  polo: 'top',
  blouse: 'top',
  sweater: 'top',
  hoodie: 'top',
  'tank-top': 'top',
  sweatshirt: 'top',
  jeans: 'bottom',
  trousers: 'bottom',
  chinos: 'bottom',
  shorts: 'bottom',
  skirt: 'bottom',
  leggings: 'bottom',
  dress: 'dress',
  jumpsuit: 'dress',
  romper: 'dress',
  jacket: 'outer',
  coat: 'outer',
  blazer: 'outer',
  'trench-coat': 'outer',
  raincoat: 'outer',
};

// Brand catalog categories (mobile src/features/catalog/types.ts).
const PRODUCT_CATEGORY_SLOTS: Record<string, TryOnSlot> = {
  tops: 'top',
  bottoms: 'bottom',
  dresses: 'dress',
  outerwear: 'outer',
};

function normalise(value: string | null | undefined) {
  return (value ?? '').trim().toLowerCase();
}

export function slotForClosetGarment(
  category: string | null | undefined,
  subcategory: string | null | undefined,
): TryOnSlot | null {
  return (
    CLOSET_GROUP_SLOTS[normalise(category)] ??
    CLOSET_TYPE_SLOTS[normalise(subcategory)] ??
    null
  );
}

export function slotForProductCategory(
  category: string | null | undefined,
): TryOnSlot | null {
  return PRODUCT_CATEGORY_SLOTS[normalise(category)] ?? null;
}

/**
 * Shoes, a bag and accessories that go with the look. The model can't put them
 * on the person, so they are shown next to the picture and never dressed.
 */
export type ExtraKind = 'shoes' | 'bag' | 'accessory';

export const MAX_EXTRAS = 4;

export type LookExtra = {
  source: PieceSource;
  id: string;
  kind: ExtraKind;
  name: string;
  imageUrl: string | null;
  brandId: string | null;
  brandName: string | null;
  price: number | null;
};

// Jewelry is where necklaces were before they joined Accessories.
const EXTRA_KINDS: Record<string, ExtraKind> = {
  footwear: 'shoes',
  shoes: 'shoes',
  bags: 'bag',
  accessories: 'accessory',
  jewelry: 'accessory',
};

/** Null for clothes: those belong on the person. */
export function extraKind(
  category: string | null | undefined,
  subcategory?: string | null,
): ExtraKind | null {
  const kind = EXTRA_KINDS[normalise(category)] ?? null;
  return kind === 'accessory' && normalise(subcategory) === 'bag'
    ? 'bag'
    : kind;
}

/** Returns a message for the user when the outfit can't be tried on, else null. */
export function outfitProblem(slots: readonly TryOnSlot[]): string | null {
  if (slots.length === 0) {
    return 'Pick at least one piece to try on.';
  }
  const seen = new Set<TryOnSlot>();
  for (const slot of slots) {
    if (seen.has(slot)) {
      return `Pick only one ${SLOT_LABELS[slot]}.`;
    }
    seen.add(slot);
  }
  if (seen.has('dress') && (seen.has('top') || seen.has('bottom'))) {
    return 'A dress takes the place of the top and bottom. Remove one of them.';
  }
  if (slots.length > MAX_PIECES) {
    return `An outfit can have at most ${MAX_PIECES} pieces.`;
  }
  return null;
}

export function orderForTryOn<T extends { slot: TryOnSlot }>(
  pieces: readonly T[],
): T[] {
  return [...pieces].sort(
    (a, b) => SLOT_ORDER.indexOf(a.slot) - SLOT_ORDER.indexOf(b.slot),
  );
}

/**
 * Model-independent signature of a full look, used to reuse an already-made
 * look from either worker even when both workers are offline.
 */
export function outfitSignature(
  personPhotoPath: string,
  ordered: readonly ResolvedPiece[],
): string {
  const applied = ordered.map(
    (piece) =>
      `${piece.source}:${piece.id}:${piece.imagePath}:${CLOTH_TYPE_BY_SLOT[piece.slot]}`,
  );
  return JSON.stringify({ person: personPhotoPath, applied });
}

/**
 * One key per step. Step i's key covers the person photo, every garment
 * applied up to and including step i (with its image path, so a new product
 * photo is not served from cache) and the model version.
 */
export function stepCacheKeys(
  personPhotoPath: string,
  ordered: readonly ResolvedPiece[],
  modelVersion: string,
): string[] {
  return ordered.map((_, index) => {
    const applied = ordered
      .slice(0, index + 1)
      .map(
        (piece) =>
          `${piece.source}:${piece.id}:${piece.imagePath}:${CLOTH_TYPE_BY_SLOT[piece.slot]}`,
      );
    return createHash('sha256')
      .update(
        JSON.stringify({ v: modelVersion, person: personPhotoPath, applied }),
      )
      .digest('hex');
  });
}

/**
 * Given which step keys are already cached, the step to start generating from
 * and the cached step whose image to start with. A later cached step wins,
 * because its image already contains every earlier layer.
 */
export function resumePoint(
  keys: readonly string[],
  cached: ReadonlyMap<string, string>,
): { startIndex: number; cachedPath: string | null } {
  for (let index = keys.length - 1; index >= 0; index -= 1) {
    const path = cached.get(keys[index]);
    if (path) {
      return { startIndex: index + 1, cachedPath: path };
    }
  }
  return { startIndex: 0, cachedPath: null };
}
