export type NecklaceSeed = {
  id: string;
  name: string;
  brandName: 'Zara' | 'Bershka';
  price: number;
  primaryColor: string;
  formality: string;
  styleTags: string[];
  description: string;
  lengthMm: number;
  widthMm: number;
  pendantMm: number | null;
  tryOnEnabled: boolean;
  chain: string;
  pendant: string | null;
  drop: number;
};

/** Fixed ids. Re-running the seed upserts these rows and does not create brands. */
export const NECKLACE_SEEDS: NecklaceSeed[] = [
  {
    id: 'd1000000-0000-4000-8000-000000000001',
    name: 'Diamond Necklace',
    brandName: 'Zara',
    price: 189,
    primaryColor: 'silver',
    formality: 'formal',
    styleTags: ['classic', 'evening'],
    description:
      '[necklace-seed] Fine silver chain with a small diamond pendant.',
    lengthMm: 450,
    widthMm: 1.5,
    pendantMm: 8,
    tryOnEnabled: true,
    chain: '#d5d5d5',
    pendant: '#f4f7ff',
    drop: 280,
  },
  {
    id: 'd1000000-0000-4000-8000-000000000002',
    name: 'Classic Gold Chain',
    brandName: 'Zara',
    price: 79,
    primaryColor: 'gold',
    formality: 'smart-casual',
    styleTags: ['classic', 'minimal'],
    description: '[necklace-seed] Plain gold chain with no pendant.',
    lengthMm: 500,
    widthMm: 3,
    pendantMm: null,
    tryOnEnabled: true,
    chain: '#c6a15b',
    pendant: null,
    drop: 320,
  },
  {
    id: 'd1000000-0000-4000-8000-000000000003',
    name: 'Pearl Pendant Necklace',
    brandName: 'Bershka',
    price: 64,
    primaryColor: 'cream',
    formality: 'smart-casual',
    styleTags: ['elegant'],
    description: '[necklace-seed] Fine chain with a single pearl pendant.',
    lengthMm: 420,
    widthMm: 1.2,
    pendantMm: 12,
    tryOnEnabled: true,
    chain: '#cfcfcf',
    pendant: '#f7f1e8',
    drop: 250,
  },
  {
    id: 'd1000000-0000-4000-8000-000000000004',
    name: 'Long Coin Pendant',
    brandName: 'Bershka',
    price: 58,
    primaryColor: 'gold',
    formality: 'casual',
    styleTags: ['street'],
    description: '[necklace-seed] Long chain with a coin pendant.',
    lengthMm: 700,
    widthMm: 2,
    pendantMm: 20,
    tryOnEnabled: true,
    chain: '#b9924a',
    pendant: '#e0b85a',
    drop: 460,
  },
  {
    id: 'd1000000-0000-4000-8000-000000000005',
    name: 'Silver Choker',
    brandName: 'Zara',
    price: 45,
    primaryColor: 'silver',
    formality: 'casual',
    styleTags: ['minimal'],
    description:
      '[necklace-seed] Short silver choker. Overlay exists, try-on stays off.',
    lengthMm: 350,
    widthMm: 4,
    pendantMm: null,
    tryOnEnabled: false,
    chain: '#b9b9b9',
    pendant: null,
    drop: 90,
  },
];

/** Existing marketplace seed row that is not a necklace. */
export const NON_NECKLACE_PRODUCT_ID = 'a1000000-0000-4000-8000-000000000001';
