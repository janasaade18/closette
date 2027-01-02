import { BadRequestException } from '@nestjs/common';
import { MuseHttpClient, MuseRecommendResult } from './muse-http.client';
import { garmentLabel, mergeMemoryFacts } from './muse-reply.util';
import { WeatherClient } from './weather.client';

export type RecentOutfitEntry = {
  days_ago: number;
  items: string[];
  worn: boolean;
};

/** Same validation rules as muse/schemas/validate.js. */
export function validateRecentOutfits(value: unknown): RecentOutfitEntry[] {
  if (value == null) return [];
  if (!Array.isArray(value)) {
    throw new BadRequestException('recent_outfits must be an array');
  }
  if (value.length > 14) {
    throw new BadRequestException(
      'recent_outfits must contain at most 14 entries',
    );
  }
  const cleaned: RecentOutfitEntry[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const entry: unknown = value[index];
    const field = `recent_outfits[${index}]`;
    if (entry == null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new BadRequestException(`${field} must be an object`);
    }
    const row = entry as Record<string, unknown>;
    if (
      typeof row.days_ago !== 'number' ||
      !Number.isInteger(row.days_ago) ||
      row.days_ago < 1 ||
      row.days_ago > 14
    ) {
      throw new BadRequestException(
        `${field}.days_ago must be an integer from 1 to 14`,
      );
    }
    if (!Array.isArray(row.items)) {
      throw new BadRequestException(
        `${field}.items must be an array of non-empty strings`,
      );
    }
    if (row.items.length > 12) {
      throw new BadRequestException(
        `${field}.items must contain at most 12 items`,
      );
    }
    const items: string[] = [];
    for (const item of row.items) {
      if (typeof item !== 'string' || !item.trim()) {
        throw new BadRequestException(
          `${field}.items must be an array of non-empty strings`,
        );
      }
      items.push(item.trim());
    }
    if (typeof row.worn !== 'boolean') {
      throw new BadRequestException(`${field}.worn must be a boolean`);
    }
    cleaned.push({ days_ago: row.days_ago, items, worn: row.worn });
  }
  return cleaned;
}

/** What someone may call an accessory, and the place it has in an outfit. */
const ACCESSORY_SLOTS: Record<string, string> = {
  bag: 'bag',
  bags: 'bag',
  jewelry: 'jewelry',
  jewellery: 'jewelry',
  necklace: 'jewelry',
  earrings: 'jewelry',
  accessory: 'accessory',
  hat: 'accessory',
  scarf: 'accessory',
  belt: 'accessory',
  gloves: 'accessory',
};

/** Same places as roleFor in muse/schemas/constants.js. */
function accessorySlot(subcategory: string): string {
  return ACCESSORY_SLOTS[subcategory.toLowerCase()] ?? 'accessory';
}

const SWAP_ROTATION_RULES: Record<
  string,
  { penalty: number; days: number } | undefined
> = {
  top: { penalty: 0.3, days: 5 },
  dress: { penalty: 0.3, days: 5 },
  bottom: { penalty: 0.15, days: 3 },
};
const SWAP_SHOWN_FACTOR = 0.5;
const NEVER_WORN_DAYS = 15;

export function swapCandidateRotationPenalty(
  itemId: string,
  slot: string,
  recentOutfits: RecentOutfitEntry[],
): number {
  const rule = SWAP_ROTATION_RULES[slot];
  if (!rule || !recentOutfits.length) return 0;
  let strongest = 0;
  for (const entry of recentOutfits) {
    if (!entry.items.includes(itemId)) continue;
    if (entry.days_ago < 1 || entry.days_ago > rule.days) continue;
    const faded = rule.penalty * (1 - (entry.days_ago - 1) / rule.days);
    const effective = entry.worn ? faded : faded * SWAP_SHOWN_FACTOR;
    if (effective > strongest) strongest = effective;
  }
  return strongest;
}

export function swapCandidateDaysSinceWorn(
  itemId: string,
  recentOutfits: RecentOutfitEntry[],
): number {
  let minDays = NEVER_WORN_DAYS;
  for (const entry of recentOutfits) {
    if (!entry.worn || !entry.items.includes(itemId)) continue;
    if (entry.days_ago < minDays) minDays = entry.days_ago;
  }
  return minDays;
}

/** Gemini function declarations — full stylist surface; executors call Closette/Muse only. */

export const AGENT_TOOL_DECLARATIONS = [
  {
    name: 'get_wardrobe_snapshot',
    description:
      'List the user Closette wardrobe garments available in this session (ids, categories, colors, formality, fit). Use before styling advice or compatibility questions. Never invent garments.',
    parameters: {
      type: 'object',
      properties: {
        category: {
          type: 'string',
          description:
            'Optional filter: tops, bottoms, outerwear, footwear, one-piece, accessories',
        },
      },
    },
  },
  {
    name: 'get_profile_snapshot',
    description:
      'Read Closette style preferences for this user (gender, preferred styles/colors/garment types).',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'get_weather',
    description:
      'Fetch the weather. Omit location to use the user home city from the session. Only pass location when the user explicitly named a different city for a trip. Pass date when they asked about another day. Never invent famous cities.',
    parameters: {
      type: 'object',
      properties: {
        location: {
          type: 'string',
          description:
            'Only a city the user just named (trip/destination). Leave empty for home weather.',
        },
        date: {
          type: 'string',
          description:
            'YYYY-MM-DD, up to 15 days ahead. Leave empty for right now.',
        },
        latitude: { type: 'number' },
        longitude: { type: 'number' },
      },
    },
  },
  {
    name: 'recommend_outfits',
    description:
      'REQUIRED source of outfits. Calls Closette Muse recommend (MLP ranker + LinUCB + hard rules + optional marketplace gap-fill). Never invent outfit item ids.',
    parameters: {
      type: 'object',
      properties: {
        occasion: {
          type: 'string',
          description:
            'casual | smart-casual | work | formal | athletic | wedding | or short label',
        },
        season: {
          type: 'string',
          description: 'spring | summer | fall | winter',
        },
        temperature_c: { type: 'number' },
        condition: {
          type: 'string',
          description: 'clear | cloudy | rain | snow | cold | …',
        },
        limit: { type: 'integer', description: '1–6 candidate outfits' },
        prefer_another: {
          type: 'boolean',
          description: 'Avoid garments from the last shown outfit',
        },
        enable_marketplace: {
          type: 'boolean',
          description:
            'On unless you pass false: the shop fills only what the closet lacks (a layer, a bag, jewelry). Pass false when the user wants their own clothes only.',
        },
        notes: {
          type: 'string',
          description: 'Short styling intent for logging',
        },
      },
    },
  },
  {
    name: 'swap_piece',
    description:
      'Replace ONE piece (slot) in Today’s outfit while keeping all other pieces fixed. Use when the user asks to swap a single item (e.g. shoes, outer layer, top, bottom, dress, bag, necklace, belt).',
    parameters: {
      type: 'object',
      properties: {
        slot: {
          type: 'string',
          description:
            'outer | top | bottom | dress | shoes | bag | jewelry (necklace or earrings) | accessory (hat, scarf, belt, gloves)',
        },
        current_piece_id: {
          type: 'string',
          description: 'Optional id of the piece being replaced',
        },
        enable_marketplace: {
          type: 'boolean',
          description: 'Allow choosing a replacement from the shop catalog',
        },
        notes: {
          type: 'string',
          description:
            'Short reason or direction for the swap (e.g. warmer, dressier)',
        },
      },
      required: ['slot'],
    },
  },
  {
    name: 'plan_travel_pack',
    description:
      'Multi-day travel packing via Closette Muse travel pack (Phase 4). Provide destination and trip days with optional per-day occasion/weather.',
    parameters: {
      type: 'object',
      properties: {
        destination: { type: 'string' },
        days: {
          type: 'array',
          description: 'Trip days',
          items: {
            type: 'object',
            properties: {
              date: { type: 'string', description: 'YYYY-MM-DD' },
              label: { type: 'string' },
              occasion: { type: 'string' },
              temperature_c: { type: 'number' },
              condition: { type: 'string' },
            },
            required: ['date'],
          },
        },
        max_items: { type: 'integer' },
        enable_marketplace: { type: 'boolean' },
      },
      required: ['days'],
    },
  },
  {
    name: 'submit_outfit_feedback',
    description:
      'Send feedback to Muse for LinUCB personalization. Use Muse recommendation_id and outfit_id from a prior recommend_outfits result.',
    parameters: {
      type: 'object',
      properties: {
        recommendation_id: { type: 'string' },
        outfit_id: { type: 'string' },
        action: {
          type: 'string',
          description: 'like | save | dislike | dismiss | worn | purchase',
        },
        note: { type: 'string' },
      },
      required: ['recommendation_id', 'outfit_id', 'action'],
    },
  },
  {
    name: 'remember_about_user',
    description:
      'Save lasting stylist memory about this user (likes, dislikes, fit, occasions, sizing, brands). Use when they share a preference that should survive future chats.',
    parameters: {
      type: 'object',
      properties: {
        facts: {
          type: 'array',
          description:
            'Short durable facts, e.g. "prefers sneakers over heels"',
          items: { type: 'string' },
        },
        summary: {
          type: 'string',
          description: 'Optional one-line updated memory summary',
        },
      },
      required: ['facts'],
    },
  },
  {
    name: 'set_home_location',
    description:
      'Save the user home city for live weather. Call whenever they name the city they are in (e.g. Beirut, Paris). Then call get_weather with no location arg.',
    parameters: {
      type: 'object',
      properties: {
        city: {
          type: 'string',
          description: 'City or place name the user stated',
        },
      },
      required: ['city'],
    },
  },
] as const;

export type AgentSession = {
  userId: string;
  wardrobe: Record<string, unknown>[];
  profile?: Record<string, unknown>;
  context: Record<string, unknown>;
  marketplaceProducts?: Record<string, unknown>[];
  location?: string;
  latitude?: number;
  longitude?: number;
  /** Latest user utterance — used to allow travel-city weather overrides. */
  latestUserMessage?: string;
  /** Everything the user wrote in this chat, for the same check. */
  userWords?: string;
  /** Weather for a trip or another day. Used for this reply's outfit only. */
  plannedWeather?: { temperature_c: number; condition?: string };
  memorySummary?: string;
  memoryFacts?: string[];
  recentOutfits?: RecentOutfitEntry[];
  lastRecommend?: MuseRecommendResult;
  lastOutfit?: MuseRecommendResult['recommendations'][number];
};

export type ToolExecution = {
  name: string;
  response: Record<string, unknown>;
  outfitPayload?: {
    recommendationId: string;
    outfit: MuseRecommendResult['recommendations'][number];
    title: string;
    score: number;
  };
  travel?: Record<string, unknown>;
  contextPatch?: Record<string, unknown>;
  memoryPatch?: {
    summary?: string;
    facts?: string[];
  };
  homeLocation?: string;
};

/** Safe string for unknown wardrobe / tool fields (avoids "[object Object]"). */
function asText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return '';
}

/**
 * A new outfit may use the shop for what the closet lacks, such as a bag or
 * earrings. Today's look is closet only unless the user turned the shop on.
 */
function usesShop(
  args: Record<string, unknown>,
  context: Record<string, unknown>,
): boolean {
  if (typeof args.enable_marketplace === 'boolean') {
    return args.enable_marketplace;
  }
  return context.enableMarketplace !== false;
}

export async function executeAgentTool(input: {
  name: string;
  args: Record<string, unknown>;
  session: AgentSession;
  muse: MuseHttpClient;
  weather: WeatherClient;
}): Promise<ToolExecution> {
  const { name, args, session, muse, weather } = input;

  switch (name) {
    case 'get_wardrobe_snapshot': {
      const category =
        typeof args.category === 'string' ? args.category.toLowerCase() : null;
      const rows = session.wardrobe
        .filter((item) => {
          if (!category) return true;
          return asText(item.category).toLowerCase() === category;
        })
        .slice(0, 80)
        .map((item, index) => ({
          ref: `G${index + 1}`,
          label: garmentLabel(item),
          category: item.category,
          subcategory: item.subcategory,
          colors: item.colors,
          formality: item.formality,
          pattern: item.pattern,
          fit: item.fit,
          // Internal only — never repeat to the user.
          _id: item.id,
        }));
      return {
        name,
        response: {
          count: rows.length,
          garments: rows,
          note: 'Speak using label only (e.g. "black coat"). Never show _id, UUIDs, or refs to the user.',
        },
      };
    }
    case 'get_profile_snapshot':
      return {
        name,
        response: {
          profile: session.profile ?? {},
          context: {
            occasion: session.context.occasion,
            occasionLabel: session.context.occasionLabel,
            weather: session.context.weather,
            scheduleLabel: session.context.scheduleLabel,
          },
          location: session.location ?? null,
          memory: {
            summary: session.memorySummary ?? '',
            facts: session.memoryFacts ?? [],
          },
        },
      };
    case 'remember_about_user': {
      const rawFacts = Array.isArray(args.facts) ? args.facts : [];
      const facts = mergeMemoryFacts(
        session.memoryFacts,
        rawFacts.filter((item): item is string => typeof item === 'string'),
      );
      const summary =
        typeof args.summary === 'string' && args.summary.trim()
          ? args.summary.trim().slice(0, 500)
          : session.memorySummary;
      session.memoryFacts = facts;
      if (summary) session.memorySummary = summary;
      return {
        name,
        response: {
          ok: true,
          saved: facts.length,
          summary: session.memorySummary ?? '',
          facts,
        },
        memoryPatch: {
          summary: session.memorySummary,
          facts,
        },
      };
    }
    case 'set_home_location': {
      const city =
        typeof args.city === 'string' ? args.city.trim().slice(0, 120) : '';
      if (city.length < 2) {
        return {
          name,
          response: {
            ok: false,
            error: 'Provide a real city name from the user.',
          },
        };
      }
      const snapshot = await weather.lookup({ location: city });
      if (snapshot.source !== 'open-meteo' || snapshot.temperature_c == null) {
        return {
          name,
          response: {
            ok: false,
            error:
              snapshot.reason ??
              `Could not verify “${city}” for live weather. Ask them to rephrase the city.`,
            tried: city,
          },
        };
      }
      const resolved = snapshot.location?.trim() || city;
      session.location = resolved;
      session.memoryFacts = mergeMemoryFacts(session.memoryFacts, [
        `home city: ${resolved}`,
      ]);
      return {
        name,
        response: {
          ok: true,
          location: resolved,
          weather: {
            temperature_c: snapshot.temperature_c,
            condition: snapshot.condition,
            source: snapshot.source,
          },
          note: 'Home city saved for this user. Use this weather; do not ask for the city again.',
        },
        homeLocation: resolved,
        contextPatch: {
          location: resolved,
          weather: {
            temperature_c: snapshot.temperature_c,
            ...(snapshot.condition ? { condition: snapshot.condition } : {}),
          },
        },
        memoryPatch: {
          summary: session.memorySummary,
          facts: session.memoryFacts,
        },
      };
    }
    case 'get_weather': {
      const requested =
        typeof args.location === 'string' ? args.location.trim() : '';
      const place = resolveWeatherPlace(requested, session);
      const home = session.location?.trim();
      const isHome = !home || place === home;
      const date =
        typeof args.date === 'string' &&
        /^\d{4}-\d{2}-\d{2}$/.test(args.date.trim())
          ? args.date.trim()
          : undefined;
      const snapshot = await weather.lookup({
        location: place,
        // The home city's own pin, when there is one.
        latitude: isHome ? session.latitude : undefined,
        longitude: isHome ? session.longitude : undefined,
        date,
      });
      if (snapshot.location && snapshot.source === 'open-meteo' && !requested) {
        session.location = snapshot.location;
      }
      const weatherPatch =
        snapshot.source === 'open-meteo' &&
        typeof snapshot.temperature_c === 'number'
          ? {
              temperature_c: snapshot.temperature_c,
              ...(snapshot.condition ? { condition: snapshot.condition } : {}),
            }
          : undefined;
      // Another city or day dresses this reply only. The weather shown in the
      // app, and used after this, stays the one at home now.
      const planned = !isHome || Boolean(date);
      if (planned) session.plannedWeather = weatherPatch;
      return {
        name,
        response: {
          ...snapshot,
          home_location: session.location ?? null,
          used_location: place ?? snapshot.location ?? null,
          note:
            snapshot.source === 'open-meteo'
              ? 'Live weather — do not invent different temps or cities.'
              : 'Live weather unavailable — do not invent rain/sun; ask the user or style without claiming current weather.',
        },
        contextPatch: planned
          ? undefined
          : weatherPatch
            ? {
                location: session.location ?? place,
                weather: weatherPatch,
              }
            : { location: session.location ?? place },
      };
    }
    case 'swap_piece': {
      const rawSlot = asText(args.slot).toLowerCase();
      let slot =
        rawSlot === 'outerwear' || rawSlot === 'outer'
          ? 'outer'
          : rawSlot === 'footwear' || rawSlot === 'shoes'
            ? 'shoes'
            : rawSlot === 'one_piece' ||
                rawSlot === 'one-piece' ||
                rawSlot === 'dress'
              ? 'dress'
              : rawSlot === 'bottoms' || rawSlot === 'bottom'
                ? 'bottom'
                : ACCESSORY_SLOTS[rawSlot] ||
                  (rawSlot === 'accessories' ? 'accessory' : 'top');

      const slotToRole: Record<string, string> = {
        outer: 'outerwear',
        top: 'top',
        bottom: 'bottom',
        dress: 'one_piece',
        shoes: 'footwear',
        bag: 'bag',
        jewelry: 'jewelry',
        accessory: 'accessory',
      };
      const slotCategories: Record<string, string[]> = {
        outer: ['outerwear'],
        top: ['tops'],
        bottom: ['bottoms'],
        dress: ['one-piece', 'dresses'],
        shoes: ['footwear', 'shoes'],
        bag: ['accessories', 'bags'],
        jewelry: ['accessories', 'jewelry'],
        accessory: ['accessories'],
      };
      const fitsSlot = (item: Record<string, unknown>) =>
        !ACCESSORY_SLOTS[slot] ||
        accessorySlot(asText(item.subcategory)) === slot;

      const dailyOutfitCtx =
        typeof session.context.dailyOutfit === 'object' &&
        session.context.dailyOutfit
          ? (session.context.dailyOutfit as {
              recommendationId?: string;
              outfitId?: string;
              pieces?: Array<{ id?: string; slot?: string; name?: string }>;
            })
          : null;
      const basePieces = Array.isArray(dailyOutfitCtx?.pieces)
        ? dailyOutfitCtx.pieces
            .filter((p) => typeof p?.id === 'string')
            // The app sends every accessory as "accessory". The bag, the
            // jewelry and the rest each have their own place in an outfit.
            .map((p) => {
              if (p.slot !== 'accessory') return p;
              const item = [
                ...session.wardrobe,
                ...(session.marketplaceProducts ?? []),
              ].find((known) => asText(known.id) === p.id);
              return { ...p, slot: accessorySlot(asText(item?.subcategory)) };
            })
        : [];

      // "Swap the accessory" means the one that is there.
      if (slot === 'accessory' && !basePieces.some((p) => p.slot === slot)) {
        const worn = basePieces.filter((p) => ACCESSORY_SLOTS[p.slot ?? '']);
        if (worn.length === 1) slot = worn[0].slot as string;
      }

      const existingForSlot = basePieces.find((p) => p.slot === slot);
      const excludeId =
        asText(args.current_piece_id) || asText(existingForSlot?.id);
      const enableMarket =
        args.enable_marketplace === true ||
        session.context.enableMarketplace === true;

      const wantedCats = slotCategories[slot] ?? ['tops'];
      const wardrobeCandidates = session.wardrobe.filter((item) => {
        const id = asText(item.id);
        if (!id || id === excludeId) return false;
        const cat = asText(item.category).toLowerCase();
        return wantedCats.includes(cat) && fitsSlot(item);
      });

      const marketCandidates = enableMarket
        ? (session.marketplaceProducts ?? []).filter((item) => {
            const id = asText(item.id);
            if (!id || id === excludeId) return false;
            const cat = asText(item.category).toLowerCase();
            return wantedCats.includes(cat) && fitsSlot(item);
          })
        : [];

      const recentOutfits = session.recentOutfits?.length
        ? session.recentOutfits
        : validateRecentOutfits(session.context.recent_outfits);

      let replacement: Record<string, unknown> | null = null;
      let replacementSource: 'wardrobe' | 'marketplace' = 'wardrobe';

      const rankSwapPool = (
        pool: Array<{
          item: Record<string, unknown>;
          source: 'wardrobe' | 'marketplace';
          order: number;
        }>,
      ) =>
        [...pool].sort((a, b) => {
          const idA = asText(a.item.id);
          const idB = asText(b.item.id);
          const penDiff =
            swapCandidateRotationPenalty(idA, slot, recentOutfits) -
            swapCandidateRotationPenalty(idB, slot, recentOutfits);
          if (penDiff !== 0) return penDiff;
          const daysDiff =
            swapCandidateDaysSinceWorn(idB, recentOutfits) -
            swapCandidateDaysSinceWorn(idA, recentOutfits);
          if (daysDiff !== 0) return daysDiff;
          return a.order - b.order;
        });

      // Ask Muse recommend with the current piece excluded to prefer a ranked compatible piece.
      if (wardrobeCandidates.length > 0 || marketCandidates.length > 0) {
        const weatherCtx =
          typeof session.context.weather === 'object' && session.context.weather
            ? (session.context.weather as Record<string, unknown>)
            : {};
        try {
          const rec = await muse.recommend({
            user_id: session.userId,
            wardrobe: session.wardrobe,
            occasion: normalizeChatOccasion(session.context.occasion, 'casual'),
            weather: weatherCtx,
            limit: 4,
            profile: session.profile,
            preferences_override: {
              ...(session.profile ?? {}),
              avoid_garment_ids: excludeId ? [excludeId] : [],
            },
            personalization: 'linucb',
            marketplace: {
              enabled:
                enableMarket && Boolean(session.marketplaceProducts?.length),
              include_mixed:
                enableMarket && Boolean(session.marketplaceProducts?.length),
              max_products: 48,
            },
            ...(enableMarket && session.marketplaceProducts?.length
              ? { marketplace_products: session.marketplaceProducts }
              : {}),
            ...(recentOutfits.length ? { recent_outfits: recentOutfits } : {}),
          });
          const targetRole = slotToRole[slot];
          const recChoices: Array<{
            item: Record<string, unknown>;
            source: 'wardrobe' | 'marketplace';
            order: number;
          }> = [];
          const seen = new Set<string>();
          let order = 0;
          for (const cand of rec.recommendations ?? []) {
            const pickedId = cand.roles?.[targetRole];
            if (!pickedId || pickedId === excludeId || seen.has(pickedId)) {
              continue;
            }
            const fromCloset = wardrobeCandidates.find(
              (w) => asText(w.id) === pickedId,
            );
            if (fromCloset) {
              seen.add(pickedId);
              recChoices.push({
                item: fromCloset,
                source: 'wardrobe',
                order: order++,
              });
              continue;
            }
            const fromMarket = marketCandidates.find(
              (m) => asText(m.id) === pickedId,
            );
            if (fromMarket) {
              seen.add(pickedId);
              recChoices.push({
                item: fromMarket,
                source: 'marketplace',
                order: order++,
              });
            }
          }
          const best = rankSwapPool(recChoices)[0];
          if (best) {
            replacement = best.item;
            replacementSource = best.source;
          }
        } catch {
          // Fallback to direct compatible candidate selection below.
        }
      }

      if (!replacement) {
        if (wardrobeCandidates.length > 0) {
          const best = rankSwapPool(
            wardrobeCandidates.map((item, order) => ({
              item,
              source: 'wardrobe' as const,
              order,
            })),
          )[0];
          replacement = best.item;
          replacementSource = 'wardrobe';
        } else if (marketCandidates.length > 0) {
          const best = rankSwapPool(
            marketCandidates.map((item, order) => ({
              item,
              source: 'marketplace' as const,
              order,
            })),
          )[0];
          replacement = best.item;
          replacementSource = 'marketplace';
        }
      }

      if (!replacement) {
        return {
          name,
          response: {
            ok: false,
            message: `No other ${slot} found in ${enableMarket ? 'your closet or the shop' : 'your closet'} to swap in.`,
          },
        };
      }

      const replacementId = asText(replacement.id);
      const roles: Record<string, string> = {};
      const items: string[] = [];
      let swapped = false;

      for (const piece of basePieces) {
        const pieceSlot = piece.slot ?? 'top';
        const roleKey = slotToRole[pieceSlot] ?? pieceSlot;
        if (!swapped && pieceSlot === slot) {
          roles[roleKey] = replacementId;
          items.push(replacementId);
          swapped = true;
        } else if (piece.id) {
          roles[roleKey] = piece.id;
          items.push(piece.id);
        }
      }
      if (!swapped) {
        roles[slotToRole[slot] ?? slot] = replacementId;
        items.push(replacementId);
      }

      const replacementLabel = garmentLabel(replacement);
      const marketplaceItems =
        replacementSource === 'marketplace'
          ? [
              {
                product_id: replacementId,
                role: slotToRole[slot] ?? slot,
                category: asText(replacement.category),
                subcategory: asText(replacement.subcategory),
                name: asText(replacement.name) || replacementLabel,
                price:
                  typeof replacement.price === 'number'
                    ? replacement.price
                    : undefined,
                currency: asText(replacement.currency) || 'USD',
                brand: asText(replacement.brand) || undefined,
                image_url: asText(replacement.image_url) || undefined,
              },
            ]
          : undefined;

      const reason = `Swapped in ${replacementLabel} while keeping the rest of today's look.`;
      const outfitId = `swap-${slot}-${replacementId.slice(0, 8)}`;
      const recommendationId =
        dailyOutfitCtx?.recommendationId || `daily-swap-${Date.now()}`;

      return {
        name,
        response: {
          ok: true,
          swapped_slot: slot,
          replacement_label: replacementLabel,
          source: replacementSource,
          kept_pieces: basePieces
            .filter((p) => p.slot !== slot)
            .map((p) => p.name),
        },
        outfitPayload: {
          recommendationId,
          outfit: {
            outfit_id: outfitId,
            items,
            roles,
            score: 0.9,
            reasons: [reason],
            reason_codes: ['swap_piece'],
            signals_used: ['swap_piece'],
            model_version: 'muse-swap-v1',
            mixed: replacementSource === 'marketplace',
            marketplace_items: marketplaceItems,
          },
          title: `Swapped ${slot}`,
          score: 0.9,
        },
        contextPatch: {
          lastOutfitItemIds: items,
          // The next swap starts from this look, not from the first one.
          ...(dailyOutfitCtx && swapped
            ? {
                dailyOutfit: {
                  ...dailyOutfitCtx,
                  pieces: basePieces.map((p) =>
                    p === existingForSlot
                      ? {
                          ...p,
                          id: replacementId,
                          name: replacementLabel,
                          source:
                            replacementSource === 'marketplace'
                              ? 'shop'
                              : 'closet',
                        }
                      : p,
                  ),
                },
              }
            : {}),
        },
      };
    }
    case 'recommend_outfits': {
      if (!session.wardrobe.length) {
        return {
          name,
          response: {
            ok: false,
            status: 'empty_wardrobe',
            message: 'Closet is empty in this session.',
          },
        };
      }
      const preferAnother = Boolean(args.prefer_another);
      const avoided = new Set<string>([
        ...asStringArray(session.context.avoidedGarmentIds),
        ...(preferAnother
          ? asStringArray(session.context.lastOutfitItemIds)
          : []),
      ]);
      const weatherCtx: Record<string, unknown> =
        session.plannedWeather ??
        (typeof session.context.weather === 'object' && session.context.weather
          ? (session.context.weather as Record<string, unknown>)
          : {});
      // Prefer grounded session weather over model-invented temps/cities.
      const temperature_c =
        typeof weatherCtx.temperature_c === 'number'
          ? weatherCtx.temperature_c
          : typeof args.temperature_c === 'number'
            ? args.temperature_c
            : undefined;
      const condition =
        typeof weatherCtx.condition === 'string'
          ? weatherCtx.condition
          : typeof args.condition === 'string'
            ? args.condition
            : undefined;
      const enableMarket =
        usesShop(args, session.context) &&
        Boolean(session.marketplaceProducts?.length);

      const recentOutfits = session.recentOutfits?.length
        ? session.recentOutfits
        : validateRecentOutfits(session.context.recent_outfits);

      const body: Record<string, unknown> = {
        user_id: session.userId,
        wardrobe: session.wardrobe,
        occasion: normalizeChatOccasion(
          typeof args.occasion === 'string'
            ? args.occasion
            : session.context.occasion,
          'smart-casual',
        ),
        season: typeof args.season === 'string' ? args.season : undefined,
        weather: {
          ...(typeof temperature_c === 'number' ? { temperature_c } : {}),
          ...(condition ? { condition } : {}),
        },
        limit: clampInt(Number(args.limit ?? 4), 1, 6),
        profile: session.profile,
        preferences_override: {
          ...(session.profile ?? {}),
          avoid_garment_ids: [...avoided],
        },
        personalization: 'linucb',
        marketplace: {
          enabled: enableMarket,
          include_mixed: enableMarket,
          max_products: 48,
        },
        ...(recentOutfits.length ? { recent_outfits: recentOutfits } : {}),
      };
      if (enableMarket && session.marketplaceProducts?.length) {
        body.marketplace_products = session.marketplaceProducts;
      }

      const result = await muse.recommend(body);
      const picked = pickOutfit(result, avoided);
      session.lastRecommend = result;
      session.lastOutfit = picked;

      const contextPatch: Record<string, unknown> = {
        occasion: body.occasion,
        occasionLabel: formatOccasionLabel(String(body.occasion)),
        ...(session.plannedWeather ? {} : { weather: body.weather }),
        lastOutfitItemIds: picked?.items ?? [],
      };

      if (!picked) {
        return {
          name,
          response: {
            ok: false,
            status: result.status,
            message: result.message ?? 'No outfit candidates from Muse',
            ranking: result.ranking ?? null,
          },
          contextPatch,
        };
      }

      const title = picked.reasons?.[0]?.replace(/\.$/, '') ?? 'Your Muse look';
      const wardrobeById = new Map(
        session.wardrobe.map((item) => [asText(item.id), item]),
      );
      const shopById = new Map(
        (picked.marketplace_items ?? []).map((item) => [
          asText(item.product_id),
          item,
        ]),
      );
      const pieces = (picked.items ?? []).map((id) => {
        const item = wardrobeById.get(id);
        const product = shopById.get(id);
        const role =
          Object.entries(picked.roles ?? {}).find(
            ([, value]) => value === id,
          )?.[0] ?? 'piece';
        return {
          role,
          label: item
            ? garmentLabel(item)
            : product
              ? `${asText(product.name) || asText(product.subcategory)} (from the shop)`
              : 'closet piece',
        };
      });
      return {
        name,
        response: {
          ok: true,
          status: result.status,
          recommendation_id: result.recommendation_id,
          model_version: result.model_version,
          ranking: result.ranking ?? null,
          outfit: {
            outfit_id: picked.outfit_id,
            pieces,
            score: picked.score,
            reasons: picked.reasons?.slice(0, 5) ?? [],
            mixed: Boolean(picked.mixed),
            marketplace_items: picked.marketplace_items ?? [],
          },
          speak_hint:
            'Describe pieces with pieces[].label only. Never mention ids or UUIDs. The app already shows outfit tiles.',
          marketplace_suggestions: (result.marketplace_suggestions ?? []).slice(
            0,
            5,
          ),
        },
        outfitPayload: {
          recommendationId: result.recommendation_id,
          outfit: picked,
          title,
          score: picked.score,
        },
        contextPatch,
      };
    }
    case 'plan_travel_pack': {
      if (!session.wardrobe.length) {
        return {
          name,
          response: { ok: false, message: 'Closet is empty in this session.' },
        };
      }
      const days = Array.isArray(args.days) ? args.days : [];
      if (!days.length) {
        return {
          name,
          response: { ok: false, message: 'Provide at least one trip day.' },
        };
      }
      const enableMarket =
        (args.enable_marketplace === true ||
          session.context.enableMarketplace === true) &&
        Boolean(session.marketplaceProducts?.length);
      const body: Record<string, unknown> = {
        user_id: session.userId,
        wardrobe: session.wardrobe,
        profile: session.profile,
        destination: {
          name: typeof args.destination === 'string' ? args.destination : null,
        },
        trip: {
          days: days.map((day) => {
            const row = day as Record<string, unknown>;
            return {
              date: row.date,
              label: row.label,
              occasion: normalizeChatOccasion(row.occasion, 'smart-casual'),
              weather: {
                ...(typeof row.temperature_c === 'number'
                  ? { temperature_c: row.temperature_c }
                  : {}),
                ...(typeof row.condition === 'string'
                  ? { condition: row.condition }
                  : {}),
              },
            };
          }),
        },
        luggage: {
          max_items:
            typeof args.max_items === 'number' ? args.max_items : undefined,
          prefer_rewear: true,
        },
        marketplace: {
          enabled: enableMarket,
          include_mixed: enableMarket,
        },
      };
      if (enableMarket && session.marketplaceProducts?.length) {
        body.marketplace_products = session.marketplaceProducts;
      }
      const result = await muse.travelPack(body);
      return {
        name,
        response: {
          ok: result.status === 'ok' || result.status === 'partial',
          status: result.status,
          model_version: result.model_version,
          day_plans: (result.day_plans ?? []).slice(0, 14),
          packing_list: (result.packing_list ?? []).slice(0, 40),
          marketplace_suggestions: (result.marketplace_suggestions ?? []).slice(
            0,
            8,
          ),
          message: result.message ?? null,
        },
        travel: result as unknown as Record<string, unknown>,
      };
    }
    case 'submit_outfit_feedback': {
      const action = asText(args.action);
      const allowed = new Set([
        'like',
        'save',
        'dislike',
        'dismiss',
        'worn',
        'purchase',
      ]);
      if (!allowed.has(action)) {
        return {
          name,
          response: { ok: false, message: `Unsupported action ${action}` },
        };
      }
      const result = await muse.feedback({
        recommendation_id: args.recommendation_id,
        outfit_id: args.outfit_id,
        action,
        user_id: session.userId,
        reason: typeof args.note === 'string' ? { note: args.note } : undefined,
      });
      return { name, response: { ok: true, result } };
    }
    default:
      return {
        name,
        response: {
          ok: false,
          message: `Unknown tool ${name}. Use Closette tools only.`,
        },
      };
  }
}

function pickOutfit(result: MuseRecommendResult, avoided: Set<string>) {
  const rows = [...(result.recommendations ?? [])];
  if (!rows.length) return undefined;
  rows.sort((a, b) => {
    let scoreA = a.score ?? 0;
    let scoreB = b.score ?? 0;
    if (a.mixed) scoreA -= 0.15;
    if (b.mixed) scoreB -= 0.15;
    if ((a.items ?? []).some((id) => avoided.has(id))) scoreA -= 3;
    if ((b.items ?? []).some((id) => avoided.has(id))) scoreB -= 3;
    return scoreB - scoreA;
  });
  return (
    rows.find(
      (row) => !(row.items ?? []).some((id) => avoided.has(id)) && !row.mixed,
    ) ??
    rows.find((row) => !(row.items ?? []).some((id) => avoided.has(id))) ??
    rows[0]
  );
}

/**
 * Home location wins unless the model asks for a city that the user actually named
 * in this chat (trip / destination).
 */
function resolveWeatherPlace(
  requested: string,
  session: AgentSession,
): string | undefined {
  const home = session.location?.trim();
  if (!requested) return home;

  if (!home) return requested;

  const homeNorm = home.toLowerCase();
  const reqNorm = requested.toLowerCase();
  if (homeNorm.includes(reqNorm) || reqNorm.includes(homeNorm.split(',')[0])) {
    return home;
  }

  const message = (
    session.userWords ??
    session.latestUserMessage ??
    ''
  ).toLowerCase();
  const cityToken = reqNorm.split(',')[0]?.trim() ?? reqNorm;
  if (cityToken.length >= 3 && message.includes(cityToken)) {
    return requested;
  }

  // Model invented a city — stick to home.
  return home;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

function clampInt(value: number, min: number, max: number) {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, Math.round(value)));
}

const ATHLETIC_OCCASION_RE =
  /\b(gym|workout|work\s*out|sport|sports|sporty|training|train|fitness|running|run|jog|jogging|yoga|pilates|exercise|athletic)\b/i;

export function normalizeChatOccasion(
  value: unknown,
  fallback = 'smart-casual',
): string {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return fallback;
  if (ATHLETIC_OCCASION_RE.test(raw)) return 'athletic';
  return raw;
}

function formatOccasionLabel(value: string) {
  return value
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}
