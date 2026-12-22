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

/** Upright and small enough to download quickly. Throws if it isn't an image. */
export function shrinkPhoto(image: Buffer): Promise<Buffer> {
  return sharp(image)
    .rotate()
    .resize({ ...PHOTO_MAX, fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 90 })
    .toBuffer();
}
