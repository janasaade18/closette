import { BadRequestException } from '@nestjs/common';
import {
  AgentSession,
  executeAgentTool,
  validateRecentOutfits,
} from './muse-agent.tools';
import { asksForOutfit, MuseChatService } from './muse-chat.service';
import { MuseHttpClient, MuseRecommendResult } from './muse-http.client';
import { WeatherClient } from './weather.client';

describe('MuseChatService', () => {
  const muse = {} as MuseHttpClient;
  const weather = {} as WeatherClient;
  const config = { get: jest.fn() };

  it('refuses off-topic coding asks without calling Gemini', async () => {
    const service = new MuseChatService(config as never, muse, weather);
    const result = await service.chat({
      userId: 'user-1',
      message: 'Write python code to scrape a website',
      history: [],
    });
    expect(result.text).toMatch(/fashion and personal styling/i);
    expect(result.outfit).toBeUndefined();
    expect(config.get).not.toHaveBeenCalled();
  });

  it('rejects invalid recent_outfits on chat requests', async () => {
    const service = new MuseChatService(config as never, muse, weather);
    await expect(
      service.chat({
        userId: 'user-1',
        message: 'What should I wear today?',
        history: [],
        recent_outfits: [{ days_ago: 0, items: ['t1'], worn: true }],
      }),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(() =>
      validateRecentOutfits([{ days_ago: 15, items: ['t1'], worn: true }]),
    ).toThrow(BadRequestException);
    expect(() =>
      validateRecentOutfits([{ days_ago: 1.5, items: ['t1'], worn: true }]),
    ).toThrow(BadRequestException);
    expect(() =>
      validateRecentOutfits(
        Array.from({ length: 15 }, (_, i) => ({
          days_ago: (i % 14) + 1,
          items: ['t1'],
          worn: false,
        })),
      ),
    ).toThrow(BadRequestException);
    expect(() =>
      validateRecentOutfits([{ days_ago: 1, items: 't1', worn: true }]),
    ).toThrow(BadRequestException);
  });

  it('passes recent_outfits through to muse.recommend in recommend_outfits', async () => {
    const recommendMock = jest
      .fn<Promise<MuseRecommendResult>, [Record<string, unknown>]>()
      .mockResolvedValue({
        status: 'ok',
        recommendation_id: 'rec-1',
        model_version: 'muse-v1',
        recommendations: [
          {
            outfit_id: 'o1',
            items: ['top-2', 'bot-1', 'shoe-1'],
            roles: { top: 'top-2', bottom: 'bot-1', footwear: 'shoe-1' },
            score: 0.9,
            reasons: ['Fresh look'],
            reason_codes: ['occasion'],
            signals_used: ['occasion_match'],
          },
        ],
      });

    const recent = [
      { days_ago: 1, items: ['top-1', 'bot-1', 'shoe-1'], worn: true },
    ];
    const session: AgentSession = {
      userId: 'user-1',
      wardrobe: [
        { id: 'top-1', category: 'tops', subcategory: 't-shirt' },
        { id: 'top-2', category: 'tops', subcategory: 'shirt' },
        { id: 'bot-1', category: 'bottoms', subcategory: 'jeans' },
        { id: 'shoe-1', category: 'footwear', subcategory: 'sneakers' },
      ],
      context: { occasion: 'casual' },
      recentOutfits: recent,
    };

    await executeAgentTool({
      name: 'recommend_outfits',
      args: { occasion: 'casual' },
      session,
      muse: { recommend: recommendMock } as unknown as MuseHttpClient,
      weather,
    });

    expect(recommendMock).toHaveBeenCalledTimes(1);
    const [[sent]] = recommendMock.mock.calls;
    expect(sent.recent_outfits).toEqual(recent);
  });

  it('passes recent_outfits in swap_piece and prefers lowest rotation penalty (tie -> least recently worn)', async () => {
    const recommendMock = jest
      .fn<Promise<MuseRecommendResult>, [Record<string, unknown>]>()
      .mockResolvedValue({
        status: 'ok',
        recommendation_id: 'rec-2',
        model_version: 'muse-v1',
        recommendations: [
          {
            outfit_id: 'o-worn',
            items: ['top-worn', 'bot-1', 'shoe-1'],
            roles: { top: 'top-worn', bottom: 'bot-1', footwear: 'shoe-1' },
            score: 0.95,
            reasons: ['Worn recently'],
          },
          {
            outfit_id: 'o-older',
            items: ['top-older', 'bot-1', 'shoe-1'],
            roles: { top: 'top-older', bottom: 'bot-1', footwear: 'shoe-1' },
            score: 0.9,
            reasons: ['Worn 10 days ago'],
          },
          {
            outfit_id: 'o-fresh',
            items: ['top-fresh', 'bot-1', 'shoe-1'],
            roles: { top: 'top-fresh', bottom: 'bot-1', footwear: 'shoe-1' },
            score: 0.85,
            reasons: ['Never worn'],
          },
        ],
      });

    const recent = [
      { days_ago: 1, items: ['top-worn'], worn: true },
      { days_ago: 10, items: ['top-older'], worn: true },
    ];
    const session: AgentSession = {
      userId: 'user-1',
      wardrobe: [
        { id: 'top-current', category: 'tops', subcategory: 't-shirt' },
        { id: 'top-worn', category: 'tops', subcategory: 'polo' },
        { id: 'top-older', category: 'tops', subcategory: 'shirt' },
        { id: 'top-fresh', category: 'tops', subcategory: 'sweater' },
        { id: 'bot-1', category: 'bottoms', subcategory: 'jeans' },
        { id: 'shoe-1', category: 'footwear', subcategory: 'sneakers' },
      ],
      context: {
        occasion: 'casual',
        dailyOutfit: {
          pieces: [
            { id: 'top-current', slot: 'top', name: 'tee' },
            { id: 'bot-1', slot: 'bottom', name: 'jeans' },
            { id: 'shoe-1', slot: 'shoes', name: 'sneakers' },
          ],
        },
      },
      recentOutfits: recent,
    };

    const result = await executeAgentTool({
      name: 'swap_piece',
      args: { slot: 'top' },
      session,
      muse: { recommend: recommendMock } as unknown as MuseHttpClient,
      weather,
    });

    const [[sent]] = recommendMock.mock.calls;
    expect(sent.recent_outfits).toEqual(recent);
    // top-worn has penalty 0.30; top-older and top-fresh both have 0 penalty,
    // and tie-break picks never-worn top-fresh (15) over top-older (10).
    expect(result.outfitPayload?.outfit.roles.top).toBe('top-fresh');
  });
});

describe('what Muse chat sends back', () => {
  const wardrobe = [
    { id: 't', category: 'tops', subcategory: 'shirt' },
    { id: 'b', category: 'bottoms', subcategory: 'jeans' },
  ];
  const outfit = {
    status: 'ok',
    recommendation_id: 'r',
    recommendations: [
      { outfit_id: 'o', items: ['t', 'b'], roles: {}, score: 0.9, reasons: [] },
    ],
  };
  const places: Record<string, number> = { Beirut: 18, Paris: 4 };
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });

  /** Gemini gives these answers in turn. A number is an error status. */
  function chat(
    message: string,
    answers: Array<number | { text?: string; call?: [string, object] }>,
  ) {
    const asked: string[] = [];
    global.fetch = ((url: string) => {
      asked.push(/models\/([^:]+):/.exec(url)?.[1] ?? '');
      const next = answers.shift() ?? { text: 'Done.' };
      const status = typeof next === 'number' ? next : 200;
      const part =
        typeof next === 'number'
          ? {}
          : next.call
            ? { functionCall: { name: next.call[0], args: next.call[1] } }
            : { text: next.text };
      return Promise.resolve({
        ok: status === 200,
        status,
        json: () =>
          Promise.resolve(
            status === 200
              ? { candidates: [{ content: { parts: [part] } }] }
              : { error: { message: 'This model is not found' } },
          ),
      });
    }) as unknown as typeof fetch;
    const recommend = jest
      .fn<Promise<unknown>, [Record<string, unknown>]>()
      .mockResolvedValue(outfit);
    const lookup = jest
      .fn<Promise<unknown>, [{ location?: string; date?: string }]>()
      .mockImplementation(({ location = 'Beirut', date }) =>
        Promise.resolve({
          source: 'open-meteo',
          location,
          temperature_c: places[location] + (date ? 1 : 0),
          condition: 'clear',
        }),
      );
    const service = new MuseChatService(
      { get: (key: string) => (key === 'GEMINI_API_KEY' ? 'k' : '') } as never,
      { recommend } as unknown as MuseHttpClient,
      { lookup } as unknown as WeatherClient,
    );
    return service
      .chat({
        userId: 'me',
        message,
        history: [],
        wardrobe,
        location: 'Beirut',
        context: { today: '2026-12-27' },
      })
      .then((reply) => ({ reply, asked, recommend, lookup }));
  }

  it('sends no home city unless the user just set one', async () => {
    const plain = await chat('Do loafers go with jeans?', [{ text: 'Yes.' }]);
    expect(plain.reply.homeLocation).toBeUndefined();
    const moved = await chat('I live in Paris now', [
      { call: ['set_home_location', { city: 'Paris' }] },
      { text: 'Saved.' },
    ]);
    expect(moved.reply.homeLocation).toBe('Paris');
  });

  it('adds an outfit only when one was asked for', async () => {
    const thanks = await chat('Thank you, I love it!', [{ text: 'Enjoy!' }]);
    expect(thanks.reply.outfit).toBeUndefined();
    expect(thanks.recommend).not.toHaveBeenCalled();
    const asked = await chat('What should I wear today?', [{ text: 'This.' }]);
    expect(asked.reply.outfit?.outfit.outfit_id).toBe('o');
  });

  it('tells a request for an outfit from other messages', () => {
    for (const text of [
      'What should I wear today?',
      'Suggest an outfit for formal with this weather',
      'Dress me for the weather at Home',
      'Show me another look',
      'Outfit for a wedding',
      'Can I wear white to it?',
    ]) {
      expect(asksForOutfit(text)).toBe(true);
    }
    for (const text of [
      'thank you',
      'I love this outfit',
      'Do loafers go with jeans',
      'hi',
    ]) {
      expect(asksForOutfit(text)).toBe(false);
    }
  });

  it('moves on when Google has shut a model down', async () => {
    const { reply, asked } = await chat('Do loafers go with jeans?', [
      404,
      { text: 'Yes.' },
    ]);
    expect(reply.text).toBe('Yes.');
    expect(asked).toEqual([
      'gemini-flash-lite-latest',
      'gemini-3.5-flash-lite',
    ]);
  });

  it('dresses for the trip but keeps the weather at home', async () => {
    const { reply, recommend, lookup } = await chat(
      'What should I wear in Paris on Friday?',
      [
        {
          call: ['get_weather', { location: 'Paris', date: '2027-01-01' }],
        },
        { call: ['recommend_outfits', {}] },
        { text: 'A coat.' },
      ],
    );
    expect(lookup.mock.calls[1][0]).toMatchObject({
      location: 'Paris',
      date: '2027-01-01',
    });
    expect(recommend.mock.calls[0][0].weather).toEqual({
      temperature_c: 5,
      condition: 'clear',
    });
    expect(reply.context?.weather).toEqual({
      temperature_c: 18,
      condition: 'clear',
    });
    expect(reply.context?.location).toBe('Beirut');
  });
});
