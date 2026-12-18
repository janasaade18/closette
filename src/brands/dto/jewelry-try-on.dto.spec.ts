import { validate } from 'class-validator';
import { JewelryTryOnDto } from './jewelry-try-on.dto';

function dto(overrides: Partial<JewelryTryOnDto> = {}): JewelryTryOnDto {
  const value = new JewelryTryOnDto();
  value.tryOnEnabled = false;
  Object.assign(value, overrides);
  return value;
}

async function messages(value: JewelryTryOnDto): Promise<string[]> {
  const errors = await validate(value);
  return errors.flatMap((error) => [
    ...(error.constraints ? Object.values(error.constraints) : []),
    ...(error.children ?? []).flatMap((child) =>
      child.constraints ? Object.values(child.constraints) : [],
    ),
  ]);
}

describe('JewelryTryOnDto', () => {
  it('accepts a valid enabled necklace', async () => {
    const errors = await validate(
      dto({
        jewelryKind: 'necklace',
        necklaceLengthMm: 450,
        necklaceWidthMm: 1.5,
        pendantDiameterMm: 8,
        tryOnAssetUrl: 'https://cdn.example.com/overlay.png?token=1',
        tryOnEnabled: true,
      }),
    );
    expect(errors).toHaveLength(0);
  });

  it('accepts boundary measurements and a disabled product without a URL', async () => {
    const low = await validate(
      dto({
        jewelryKind: 'necklace',
        necklaceLengthMm: 250,
        necklaceWidthMm: 0.3,
        pendantDiameterMm: 1,
        tryOnEnabled: false,
      }),
    );
    const high = await validate(
      dto({
        jewelryKind: 'necklace',
        necklaceLengthMm: 1200,
        necklaceWidthMm: 30,
        pendantDiameterMm: 100,
        tryOnAssetUrl: 'https://cdn.example.com/overlay.WEBP',
        tryOnEnabled: false,
      }),
    );
    expect(low).toHaveLength(0);
    expect(high).toHaveLength(0);
  });

  it.each([-10, 0, 249, 1201])(
    'rejects necklace length %s',
    async (necklaceLengthMm) => {
      const found = await messages(
        dto({ jewelryKind: 'necklace', necklaceLengthMm }),
      );
      expect(found.length).toBeGreaterThan(0);
    },
  );

  it.each([0, 0.2, 30.1])(
    'rejects necklace width %s',
    async (necklaceWidthMm) => {
      const found = await messages(
        dto({ jewelryKind: 'necklace', necklaceWidthMm }),
      );
      expect(found.length).toBeGreaterThan(0);
    },
  );

  it.each([0, 0.5, 101])(
    'rejects pendant diameter %s',
    async (pendantDiameterMm) => {
      const found = await messages(
        dto({ jewelryKind: 'necklace', pendantDiameterMm }),
      );
      expect(found.length).toBeGreaterThan(0);
    },
  );

  it('rejects a non-numeric measurement', async () => {
    const found = await messages(
      dto({
        jewelryKind: 'necklace',
        necklaceLengthMm: 'long' as unknown as number,
      }),
    );
    expect(found.length).toBeGreaterThan(0);
  });

  it.each([
    'http://cdn.example.com/a.png',
    'https://cdn.example.com/a.jpg',
    'https://cdn.example.com/a.png.exe',
  ])('rejects overlay URL %s', async (tryOnAssetUrl) => {
    const found = await messages(
      dto({
        jewelryKind: 'necklace',
        tryOnAssetUrl,
        tryOnEnabled: true,
      }),
    );
    expect(found.length).toBeGreaterThan(0);
  });

  it('allows enabled try-on without an overlay URL', async () => {
    const errors = await validate(
      dto({ jewelryKind: 'necklace', tryOnEnabled: true }),
    );
    expect(errors).toHaveLength(0);
  });
});
