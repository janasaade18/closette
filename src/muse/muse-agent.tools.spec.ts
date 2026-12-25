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

  it('remembers the change for the next swap', async () => {
    const { contextPatch } = await swap('bag', all);
    const next = contextPatch?.dailyOutfit as { pieces: Array<{ id: string }> };
    expect(next.pieces.map((piece) => piece.id)).toEqual([
      'shirt',
      'jeans',
      'boots',
      'clutch',
      'chain',
      'belt',
    ]);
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

describe('accessories from the shop in chat', () => {
  const recommend = async (
    args: Record<string, unknown>,
    context: Record<string, unknown>,
  ) => {
    let body: Record<string, unknown> = {};
    const muse = {
      recommend: (sent: Record<string, unknown>) => {
        body = sent;
        return Promise.resolve({
          status: 'ok',
          recommendation_id: 'r',
          recommendations: [
            {
              outfit_id: 'o',
              items: ['shirt', 'p1'],
              roles: { top: 'shirt', jewelry: 'p1' },
              score: 0.9,
              reasons: [],
              marketplace_items: [{ product_id: 'p1', name: 'Gold hoops' }],
            },
          ],
        });
      },
    } as unknown as MuseHttpClient;
    const session = {
      userId: 'me',
      wardrobe,
      context,
      marketplaceProducts: [{ id: 'p1' }],
    } as unknown as AgentSession;
    const { response } = await executeAgentTool({
      name: 'recommend_outfits',
      args,
      session,
      muse,
      weather: {} as WeatherClient,
    });
    return {
      shop: (body.marketplace as { enabled: boolean }).enabled,
      pieces: (response.outfit as { pieces: Array<{ label: string }> }).pieces,
    };
  };

  it('may use the shop for a new outfit, but not for the closet-only daily look', async () => {
    expect((await recommend({}, {})).shop).toBe(true);
    expect((await recommend({ enable_marketplace: false }, {})).shop).toBe(
      false,
    );
    expect((await recommend({}, { enableMarketplace: false })).shop).toBe(
      false,
    );
    expect(
      (
        await recommend(
          { enable_marketplace: true },
          { enableMarketplace: false },
        )
      ).shop,
    ).toBe(true);
  });

  it('tells Muse which piece is from the shop', async () => {
    const { pieces } = await recommend({}, {});
    expect(pieces[1].label).toBe('Gold hoops (from the shop)');
  });
});
