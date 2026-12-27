import {
  ResolvedPiece,
  TryOnSlot,
  orderForTryOn,
  outfitProblem,
  outfitSignature,
  resumePoint,
  slotForClosetGarment,
  slotForProductCategory,
  stepCacheKeys,
} from './tryon-plan';

function piece(
  slot: TryOnSlot,
  id = slot,
  imagePath = `${id}.png`,
): ResolvedPiece {
  return {
    source: 'closet',
    id,
    slot,
    name: id,
    imageBucket: 'wardrobe-images',
    imagePath,
    imageUrl: null,
    brandId: null,
    brandName: null,
    price: null,
  };
}

describe('tryon-plan', () => {
  it('maps closet garments by group, then by type', () => {
    expect(slotForClosetGarment('tops', 'shirt')).toBe('top');
    expect(slotForClosetGarment('one-piece', null)).toBe('dress');
    expect(slotForClosetGarment(null, 'blazer')).toBe('outer');
    expect(slotForClosetGarment('footwear', 'sneakers')).toBeNull();
  });

  it('maps brand product categories', () => {
    expect(slotForProductCategory('Tops')).toBe('top');
    expect(slotForProductCategory('Dresses')).toBe('dress');
    expect(slotForProductCategory('Outerwear')).toBe('outer');
    expect(slotForProductCategory('Shoes')).toBeNull();
  });

  it('accepts valid outfits', () => {
    expect(outfitProblem(['top'])).toBeNull();
    expect(outfitProblem(['top', 'bottom', 'outer'])).toBeNull();
    expect(outfitProblem(['dress', 'outer'])).toBeNull();
  });

  it('rejects empty, duplicate and dress-plus-top outfits', () => {
    expect(outfitProblem([])).toMatch(/at least one/);
    expect(outfitProblem(['top', 'top'])).toMatch(/only one top/);
    expect(outfitProblem(['dress', 'bottom'])).toMatch(/dress takes the place/);
  });

  it('applies the bottom first and the outer layer last', () => {
    const ordered = orderForTryOn([
      piece('outer'),
      piece('top'),
      piece('bottom'),
    ]);
    expect(ordered.map((p) => p.slot)).toEqual(['bottom', 'top', 'outer']);
  });

  it('shares cache keys for a common prefix and changes them after it', () => {
    const base = [piece('bottom'), piece('top')];
    const withJacket = stepCacheKeys(
      'me.jpg',
      [...base, piece('outer', 'jacket')],
      'v1',
    );
    const withCoat = stepCacheKeys(
      'me.jpg',
      [...base, piece('outer', 'coat')],
      'v1',
    );
    expect(withJacket.slice(0, 2)).toEqual(withCoat.slice(0, 2));
    expect(withJacket[2]).not.toEqual(withCoat[2]);
  });

  it('invalidates keys on a new photo, model or garment image', () => {
    const outfit = [piece('top')];
    const [key] = stepCacheKeys('me.jpg', outfit, 'v1');
    expect(stepCacheKeys('me-2.jpg', outfit, 'v1')[0]).not.toEqual(key);
    expect(stepCacheKeys('me.jpg', outfit, 'v2')[0]).not.toEqual(key);
    expect(
      stepCacheKeys('me.jpg', [piece('top', 'top', 'new.png')], 'v1')[0],
    ).not.toEqual(key);
  });

  it('resumes after the latest cached step', () => {
    const keys = ['a', 'b', 'c'];
    expect(resumePoint(keys, new Map())).toEqual({
      startIndex: 0,
      cachedPath: null,
    });
    expect(resumePoint(keys, new Map([['a', 'a.png']]))).toEqual({
      startIndex: 1,
      cachedPath: 'a.png',
    });
    expect(
      resumePoint(
        keys,
        new Map([
          ['a', 'a.png'],
          ['b', 'b.png'],
        ]),
      ),
    ).toEqual({ startIndex: 2, cachedPath: 'b.png' });
    expect(resumePoint(keys, new Map([['c', 'c.png']]))).toEqual({
      startIndex: 3,
      cachedPath: 'c.png',
    });
  });

  it('does not reuse a look after the cutout was fixed by hand', () => {
    const top = piece('top');
    const url = 'https://x/top.webp';
    const look = (imageUrl: string | null) =>
      outfitSignature('me.webp', [{ ...top, imageUrl }]);
    // Looks made before "Fix cutout" existed stay valid.
    expect(look(url)).toEqual(look(null));
    expect(look(`${url}?v=a1`)).not.toEqual(look(url));
    expect(look(`${url}?v=a1`)).not.toEqual(look(`${url}?v=a2`));
    // The size on the outfit board doesn't change how it is worn.
    expect(look(`${url}?v=a1&z=1.5`)).toEqual(look(`${url}?v=a1`));
  });

  it('builds a model-independent outfit signature sensitive to photo and garments', () => {
    const base = [piece('bottom'), piece('top')];
    expect(outfitSignature('me.webp', base)).toEqual(
      outfitSignature('me.webp', [piece('bottom'), piece('top')]),
    );
    expect(outfitSignature('me-2.webp', base)).not.toEqual(
      outfitSignature('me.webp', base),
    );
    expect(
      outfitSignature('me.webp', [
        piece('bottom'),
        piece('top', 'top', 'v2.png'),
      ]),
    ).not.toEqual(outfitSignature('me.webp', base));
  });
});
