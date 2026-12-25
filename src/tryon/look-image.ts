import sharp from 'sharp';

/** CatVTON works at 768 x 1024, so twice that is plenty for the person photo. */
const PHOTO_MAX = { width: 1152, height: 1536 };
const THUMB_WIDTH = 270;

/** Looks were stored as PNG at first: about ten times larger, with no small copy. */
export function isOldLook(path: string): boolean {
  return path.endsWith('.png');
}

export function lookPath(userId: string, key: string): string {
  return `${userId}/${key}.webp`;
}

/** The small copy shown in the gallery sits next to the look. */
export function thumbPath(path: string): string {
  return path.replace(/\.webp$/, '.thumb.webp');
}

export async function encodeLook(
  image: Buffer,
): Promise<{ full: Buffer; thumb: Buffer }> {
  const [full, thumb] = await Promise.all([
    sharp(image).webp({ quality: 90 }).toBuffer(),
    sharp(image)
      .resize({ width: THUMB_WIDTH })
      .webp({ quality: 80 })
      .toBuffer(),
  ]);
  return { full, thumb };
}

export type NormalizedBox = [number, number, number, number];

const TRYON_CROP_ASPECT_RATIO = 3 / 4;

/**
 * Normalized [x, y, w, h] center 3:4 crop kept by tryon/imaging.py
 * (ImageOps.fit(image, (768, 1024), centering=(0.5, 0.5))).
 * Mirrors compute_crop_box in ml/garment/quality/person_photo.py.
 */
export function computeTryOnCropBox(
  width: number,
  height: number,
): NormalizedBox {
  if (width <= 0 || height <= 0) {
    return [0, 0, 1, 1];
  }
  const imageAspect = width / height;
  if (Math.abs(imageAspect - TRYON_CROP_ASPECT_RATIO) < 1e-6) {
    return [0, 0, 1, 1];
  }
  const round4 = (n: number) => Math.round(n * 10_000) / 10_000;
  if (imageAspect > TRYON_CROP_ASPECT_RATIO) {
    const cropW = TRYON_CROP_ASPECT_RATIO / imageAspect;
    return [round4((1 - cropW) / 2), 0, round4(cropW), 1];
  }
  const cropH = imageAspect / TRYON_CROP_ASPECT_RATIO;
  return [0, round4((1 - cropH) / 2), 1, round4(cropH)];
}

/** Upright and small enough to download quickly. Throws if it isn't an image. */
export function shrinkPhoto(image: Buffer): Promise<Buffer> {
  return sharp(image)
    .rotate()
    .resize({ ...PHOTO_MAX, fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 90 })
    .toBuffer();
}

export async function photoDimensions(
  image: Buffer,
): Promise<{ width: number; height: number }> {
  const meta = await sharp(image).metadata();
  return { width: meta.width ?? 0, height: meta.height ?? 0 };
}
