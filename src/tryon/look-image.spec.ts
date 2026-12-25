import sharp from 'sharp';
import {
  computeTryOnCropBox,
  encodeLook,
  isOldLook,
  lookPath,
  shrinkPhoto,
  thumbPath,
} from './look-image';

function photo(width: number, height: number) {
  return sharp({
    create: { width, height, channels: 3, background: '#b0584a' },
  });
}

describe('look images', () => {
  it('stores a look as WebP with a small copy beside it', async () => {
    const png = await photo(768, 1024).png().toBuffer();
    const { full, thumb } = await encodeLook(png);
    expect(await sharp(full).metadata()).toMatchObject({
      format: 'webp',
      width: 768,
      height: 1024,
    });
    expect(await sharp(thumb).metadata()).toMatchObject({
      format: 'webp',
      width: 270,
      height: 360,
    });
    expect(lookPath('user', 'key')).toBe('user/key.webp');
    expect(thumbPath('user/key.webp')).toBe('user/key.thumb.webp');
  });

  it('recognises looks saved before this format', () => {
    expect(isOldLook('user/key.png')).toBe(true);
    expect(isOldLook('user/key.webp')).toBe(false);
  });

  it('shrinks a phone photo and turns it upright', async () => {
    const sideways = await photo(4000, 3000)
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toBuffer();
    expect(await sharp(await shrinkPhoto(sideways)).metadata()).toMatchObject({
      format: 'webp',
      width: 1152,
      height: 1536,
    });
  });

  it('does not enlarge a small photo', async () => {
    const small = await photo(600, 800).jpeg().toBuffer();
    expect(await sharp(await shrinkPhoto(small)).metadata()).toMatchObject({
      width: 600,
      height: 800,
    });
  });

  it('rejects a file that is not an image', async () => {
    await expect(shrinkPhoto(Buffer.from('nope'))).rejects.toThrow();
  });

  it('computes the center 3:4 crop box matching tryon/imaging.py', () => {
    expect(computeTryOnCropBox(768, 1024)).toEqual([0, 0, 1, 1]);
    expect(computeTryOnCropBox(400, 300)).toEqual([0.2188, 0, 0.5625, 1]);
    expect(computeTryOnCropBox(900, 1600)).toEqual([0, 0.125, 1, 0.75]);
  });
});
