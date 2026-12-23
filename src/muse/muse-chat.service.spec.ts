import { BadRequestException } from '@nestjs/common';
import {
  AgentSession,
  executeAgentTool,
  validateRecentOutfits,
} from './muse-agent.tools';
import { MuseChatService } from './muse-chat.service';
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
