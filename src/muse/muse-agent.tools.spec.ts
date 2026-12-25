import { executeAgentTool } from './muse-agent.tools';
import type { AgentSession } from './muse-agent.tools';
import type { MuseHttpClient } from './muse-http.client';
import type { WeatherClient } from './weather.client';

const item = (id: string, category: string, subcategory: string) => ({
  id,
  category,
  subcategory,
  colors: { primary: 'black' },
});

const wardrobe = [
  item('shirt', 'tops', 'shirt'),
  item('jeans', 'bottoms', 'jeans'),
  item('boots', 'footwear', 'boots'),
  item('tote', 'accessories', 'bag'),
  item('clutch', 'accessories', 'bag'),
  item('chain', 'accessories', 'necklace'),
  item('hoops', 'accessories', 'earrings'),
  item('belt', 'accessories', 'belt'),
];

const slots: Record<string, string> = {
  shirt: 'top',
  jeans: 'bottom',
  boots: 'shoes',
};

function swap(slot: string, wearing: string[]) {
  const session = {
    userId: 'me',
    wardrobe,
    context: {
      dailyOutfit: {
        // The app calls every one of them "accessory".
        pieces: wearing.map((id) => ({
          id,
          slot: slots[id] ?? 'accessory',
          name: id,
        })),
      },
    },
  } as unknown as AgentSession;
  const muse = {
    recommend: () => Promise.reject(new Error('offline')),
  } as unknown as MuseHttpClient;
  return executeAgentTool({
    name: 'swap_piece',
    args: { slot },
    session,
    muse,
    weather: {} as WeatherClient,
  });
}

describe('swapping one accessory in chat', () => {
  const all = ['shirt', 'jeans', 'boots', 'tote', 'chain', 'belt'];

  it('changes the bag and keeps the necklace and the belt', async () => {
    const { outfitPayload } = await swap('bag', all);
    expect(outfitPayload?.outfit.roles).toEqual({
      top: 'shirt',
      bottom: 'jeans',
      footwear: 'boots',
      bag: 'clutch',
      jewelry: 'chain',
      accessory: 'belt',
    });
    expect(outfitPayload?.outfit.items).toHaveLength(6);
  });

  it('swaps a necklace for earrings, whatever the word used', async () => {
    for (const word of ['jewelry', 'necklace', 'earrings']) {
      const { outfitPayload } = await swap(word, all);
      expect(outfitPayload?.outfit.roles.jewelry).toBe('hoops');
      expect(outfitPayload?.outfit.roles.bag).toBe('tote');
    }
  });

  it('takes "the accessory" to mean the only one there', async () => {
    const { outfitPayload } = await swap('accessory', [
      'shirt',
      'jeans',
      'boots',
      'tote',
    ]);
    expect(outfitPayload?.outfit.roles).toEqual({
      top: 'shirt',
      bottom: 'jeans',
      footwear: 'boots',
      bag: 'clutch',
    });
  });

  it('says so when there is nothing else to swap in', async () => {
    const result = await swap('belt', all);
    expect(result.response.ok).toBe(false);
  });
});
