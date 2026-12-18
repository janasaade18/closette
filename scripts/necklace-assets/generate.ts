import { mkdir } from 'fs/promises';
import { join } from 'path';
import sharp from 'sharp';
import { NECKLACE_SEEDS, NecklaceSeed } from '../necklace-products';

const SIZE = 1024;

export function necklaceAssetDir(): string {
  return join(__dirname, 'out');
}

type Point = { x: number; y: number };
type Metal = { dark: string; light: string };

function metalFor(name: string): Metal {
  if (name === 'Classic Gold Chain' || name === 'Long Coin Pendant') {
    return { dark: '#C9A227', light: '#F3DC7A' };
  }
  if (name === 'Pearl Pendant Necklace') {
    return { dark: '#E6D3A3', light: '#FFF6DC' };
  }
  return { dark: '#B8BCC4', light: '#F4F6F8' };
}

function cubic(t: number, p0: Point, p1: Point, p2: Point, p3: Point): Point {
  const u = 1 - t;
  return {
    x:
      u * u * u * p0.x +
      3 * u * u * t * p1.x +
      3 * u * t * t * p2.x +
      t * t * t * p3.x,
    y:
      u * u * u * p0.y +
      3 * u * u * t * p1.y +
      3 * u * t * t * p2.y +
      t * t * t * p3.y,
  };
}

function chainGeometry(lengthMm: number): {
  start: Point;
  c1: Point;
  c2: Point;
  end: Point;
  bottom: Point;
} {
  const start = { x: 96, y: 78 };
  const end = { x: SIZE - 96, y: 78 };
  const span = Math.min(1, Math.max(0, (lengthMm - 350) / 350));
  const depth = 360 + span * 400;
  const c1 = { x: start.x + 36, y: depth };
  const c2 = { x: end.x - 36, y: depth };
  let bottom = start;
  for (let step = 0; step <= 40; step += 1) {
    const point = cubic(step / 40, start, c1, c2, end);
    if (point.y > bottom.y) bottom = point;
  }
  return { start, c1, c2, end, bottom };
}

function diamondPendant(cx: number, cy: number, diameter: number): string {
  const r = diameter / 2;
  const top = `${cx},${(cy - r).toFixed(1)}`;
  const right = `${(cx + r * 0.8).toFixed(1)},${(cy - r * 0.05).toFixed(1)}`;
  const bottom = `${cx},${(cy + r).toFixed(1)}`;
  const left = `${(cx - r * 0.8).toFixed(1)},${(cy - r * 0.05).toFixed(1)}`;
  const tableL = `${(cx - r * 0.32).toFixed(1)},${(cy - r * 0.34).toFixed(1)}`;
  const tableR = `${(cx + r * 0.32).toFixed(1)},${(cy - r * 0.34).toFixed(1)}`;
  const tableB = `${cx},${(cy - r * 0.02).toFixed(1)}`;
  const girdleL = `${(cx - r * 0.58).toFixed(1)},${(cy + r * 0.16).toFixed(1)}`;
  const girdleR = `${(cx + r * 0.58).toFixed(1)},${(cy + r * 0.16).toFixed(1)}`;
  const setting = Math.max(3, r * 0.14);
  return `
    <circle cx="${cx}" cy="${cy}" r="${(r + setting).toFixed(1)}" fill="none" stroke="#C5CCD4" stroke-width="${setting.toFixed(1)}"/>
    <polygon points="${left} ${top} ${right} ${girdleR} ${bottom} ${girdleL}" fill="#E7EEF6"/>
    <polygon points="${left} ${top} ${tableL} ${girdleL}" fill="#C9DDF3"/>
    <polygon points="${top} ${right} ${girdleR} ${tableR}" fill="#F7FBFF"/>
    <polygon points="${tableL} ${top} ${tableR} ${tableB}" fill="#FFFFFF"/>
    <polygon points="${girdleL} ${tableB} ${girdleR} ${bottom}" fill="#A9C6E6"/>
    <polygon points="${tableL} ${tableB} ${(cx - r * 0.08).toFixed(1)},${(cy - r * 0.55).toFixed(1)}" fill="#FFFFFF"/>
  `;
}

function pearlPendant(cx: number, cy: number, diameter: number): string {
  const r = diameter / 2;
  return `
    <radialGradient id="pearl" cx="34%" cy="32%" r="68%">
      <stop offset="0%" stop-color="#FFFFFF"/>
      <stop offset="48%" stop-color="#F4E6CF"/>
      <stop offset="100%" stop-color="#D5D0C8"/>
    </radialGradient>
    <circle cx="${cx}" cy="${cy}" r="${r.toFixed(1)}" fill="url(#pearl)"/>
  `;
}

function coinPendant(cx: number, cy: number, diameter: number): string {
  const r = diameter / 2;
  const ring = Math.max(3, r * 0.1);
  return `
    <circle cx="${cx}" cy="${cy}" r="${r.toFixed(1)}" fill="url(#metal)" stroke="#A68520" stroke-width="${ring.toFixed(1)}"/>
    <circle cx="${cx}" cy="${cy}" r="${(r * 0.72).toFixed(1)}" fill="none" stroke="#F3DC7A" stroke-width="${ring.toFixed(1)}"/>
  `;
}

function pendantMarkup(
  item: NecklaceSeed,
  bottom: Point,
  stroke: number,
): string {
  if (item.pendantMm == null) return '';
  const diameter = item.pendantMm * 6;
  const radius = diameter / 2;
  const cx = bottom.x;
  const cy = bottom.y + stroke / 2 + radius + 8;
  const bail = `
    <rect x="${(cx - stroke * 0.45).toFixed(1)}" y="${(bottom.y - 2).toFixed(1)}" width="${(stroke * 0.9).toFixed(1)}" height="${(radius * 0.55).toFixed(1)}" rx="${(stroke * 0.3).toFixed(1)}" fill="url(#metal)"/>
  `;
  if (item.name === 'Diamond Necklace') {
    return bail + diamondPendant(cx, cy, diameter);
  }
  if (item.name === 'Pearl Pendant Necklace') {
    return bail + pearlPendant(cx, cy, diameter);
  }
  if (item.name === 'Long Coin Pendant') {
    return bail + coinPendant(cx, cy, diameter);
  }
  return '';
}

function necklaceSvg(item: NecklaceSeed, background: boolean): string {
  const metal = metalFor(item.name);
  const stroke = Math.max(4, item.widthMm * 4);
  const { start, c1, c2, end, bottom } = chainGeometry(item.lengthMm);
  const path = `M ${start.x} ${start.y} C ${c1.x} ${c1.y}, ${c2.x} ${c2.y}, ${end.x} ${end.y}`;
  const backdrop = background
    ? `<rect width="${SIZE}" height="${SIZE}" fill="#f4efe8"/>`
    : '';
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">
  <defs>
    <linearGradient id="metal" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${metal.dark}"/>
      <stop offset="42%" stop-color="${metal.light}"/>
      <stop offset="100%" stop-color="${metal.dark}"/>
    </linearGradient>
  </defs>
  ${backdrop}
  <path d="${path}" fill="none" stroke="url(#metal)" stroke-width="${stroke.toFixed(1)}" stroke-linecap="round"/>
  ${pendantMarkup(item, bottom, stroke)}
</svg>`;
}

export async function assertOverlayTransparent(
  file: string,
  productName: string,
): Promise<void> {
  const image = sharp(file);
  const meta = await image.metadata();
  if (meta.hasAlpha !== true || !meta.width || !meta.height) {
    throw new Error(`${productName} overlay is not a transparent PNG`);
  }
  const { data, info } = await image
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const alphaAt = (x: number, y: number): number =>
    data[(y * info.width + x) * info.channels + (info.channels - 1)];
  const points: Array<[number, number]> = [
    [0, 0],
    [info.width - 1, 0],
    [0, info.height - 1],
    [info.width - 1, info.height - 1],
    [Math.floor(info.width / 2), info.height - 1],
  ];
  for (const [x, y] of points) {
    const alpha = alphaAt(x, y);
    if (alpha !== 0) {
      throw new Error(
        `${productName} overlay is not transparent at ${x},${y} (alpha ${alpha})`,
      );
    }
  }
}

async function writeOverlay(svg: string, file: string): Promise<void> {
  await sharp(Buffer.from(svg))
    .resize(SIZE, SIZE, { fit: 'fill' })
    .ensureAlpha()
    .png()
    .toFile(file);
}

export async function generateNecklaceAssets(
  directory = necklaceAssetDir(),
): Promise<Map<string, { overlayPath: string; photoPath: string }>> {
  await mkdir(directory, { recursive: true });
  const written = new Map<
    string,
    { overlayPath: string; photoPath: string }
  >();
  for (const item of NECKLACE_SEEDS) {
    const overlayPath = join(directory, `${item.id}.png`);
    const photoPath = join(directory, `${item.id}.jpg`);
    await writeOverlay(necklaceSvg(item, false), overlayPath);
    await assertOverlayTransparent(overlayPath, item.name);
    await sharp(Buffer.from(necklaceSvg(item, true)))
      .resize(SIZE, SIZE, { fit: 'fill' })
      .jpeg({ quality: 90 })
      .toFile(photoPath);
    written.set(item.id, { overlayPath, photoPath });
  }
  return written;
}

if (require.main === module) {
  generateNecklaceAssets()
    .then((written) => {
      for (const [id, paths] of written) {
        console.log(
          `${id} overlay=${paths.overlayPath} photo=${paths.photoPath}`,
        );
      }
    })
    .catch((error: unknown) => {
      console.error(error);
      process.exit(1);
    });
}
