import { serializeBrandProduct } from './brand-product';

describe('serializeBrandProduct', () => {
  it('converts numeric strings to numbers', () => {
    const view = serializeBrandProduct({
      id: 'd1000000-0000-4000-8000-000000000001',
      brand_id: 'brand-1',
      name: 'Diamond Necklace',
      price: '189.00',
      jewelry_kind: 'necklace',
      necklace_length_mm: '450.0',
      necklace_width_mm: '1.50',
      pendant_diameter_mm: '8.0',
      try_on_asset_url: 'https://cdn.example.com/a.png',
      try_on_enabled: true,
    });

    expect(view.necklaceLengthMm).toBe(450);
    expect(view.necklaceWidthMm).toBe(1.5);
    expect(view.pendantDiameterMm).toBe(8);
    expect(view.price).toBe(189);
    expect(view.jewelryKind).toBe('necklace');
    expect(view.tryOnEnabled).toBe(true);
  });

  it('serializes a non-jewelry product with null jewelry fields', () => {
    const view = serializeBrandProduct({
      id: 'a1000000-0000-4000-8000-000000000001',
      name: 'Navy Suit Jumpsuit',
      category: 'Dresses',
      subcategory: 'jumpsuit',
    });

    expect(view.jewelryKind).toBeNull();
    expect(view.necklaceLengthMm).toBeNull();
    expect(view.necklaceWidthMm).toBeNull();
    expect(view.pendantDiameterMm).toBeNull();
    expect(view.tryOnAssetUrl).toBeNull();
    expect(view.tryOnEnabled).toBe(false);
  });
});
