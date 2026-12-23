import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { defaultConfig } from "../config.js";
import { itemPreScore } from "../ranking/affinity.js";
import { rankOutfits, scoreOutfit } from "../ranking/rank.js";
import {
  DEFAULT_ROTATION_CONFIG,
  fadePenalty,
  itemDaysSinceWorn,
  outfitDaysSinceWorn,
  outfitRotationPenalty,
  pairRotationPenalty,
  pieceRotationPenalty,
} from "../ranking/rotation.js";
import { normalizeGarment } from "../schemas/garment.js";
import { recommend } from "../pipeline.js";
import { piece, request } from "./helpers.js";

function baselineConfig(overrides = {}) {
  const config = defaultConfig();
  config.rankingPolicy = "baseline";
  config.personalization = "baseline";
  Object.assign(config, overrides);
  return config;
}

describe("DAILY-2 rotation", () => {
  it("fades linearly by day (day 1 full, middle partial, 0 past window)", () => {
    assert.equal(fadePenalty(0.3, 1, 5), 0.3);
    assert.ok(Math.abs(fadePenalty(0.3, 3, 5) - 0.18) < 1e-9);
    assert.ok(Math.abs(fadePenalty(0.3, 5, 5) - 0.06) < 1e-9);
    assert.equal(fadePenalty(0.3, 6, 5), 0);
  });

  it("applies half penalty for shown (worn=false) vs worn=true, and uses strongest entry", () => {
    const top = { id: "top-1", role: "top" };
    const dress = { id: "dress-1", role: "one_piece" };
    const shoes = { id: "shoe-1", role: "footwear" };
    const outer = { id: "coat-1", role: "outerwear" };

    const wornDay1 = [{ days_ago: 1, items: ["top-1", "dress-1", "shoe-1", "coat-1"], worn: true }];
    const shownDay1 = [{ days_ago: 1, items: ["top-1", "dress-1", "shoe-1", "coat-1"], worn: false }];

    assert.equal(pieceRotationPenalty(top, wornDay1), 0.3);
    assert.equal(pieceRotationPenalty(top, shownDay1), 0.15);
    assert.equal(pieceRotationPenalty(dress, wornDay1), 0.3);
    assert.equal(pieceRotationPenalty(shoes, wornDay1), 0);
    assert.equal(pieceRotationPenalty(outer, wornDay1), 0);

    // Strongest entry wins: shown day 1 (0.15) vs worn day 2 (0.3 * 4/5 = 0.24) -> 0.24.
    const mixed = [
      { days_ago: 1, items: ["top-1"], worn: false },
      { days_ago: 2, items: ["top-1"], worn: true },
    ];
    assert.equal(pieceRotationPenalty(top, mixed), 0.24);
  });

  it("applies pair penalty only when top and bottom appeared together and caps total at 0.40", () => {
    const outfit = {
      items: [
        { id: "top-1", role: "top" },
        { id: "bot-1", role: "bottom" },
        { id: "shoe-1", role: "footwear" },
      ],
    };

    // Together on day 1 worn: top 0.30 + bottom 0.15 + pair 0.20 = 0.65 -> capped at 0.40.
    const together = [{ days_ago: 1, items: ["top-1", "bot-1", "shoe-1"], worn: true }];
    assert.equal(pairRotationPenalty("top-1", "bot-1", together), 0.2);
    assert.equal(outfitRotationPenalty(outfit, together), 0.4);

    // Separate entries -> no pair penalty!
    const separate = [
      { days_ago: 3, items: ["top-1", "bot-2"], worn: true }, // top: 0.18
      { days_ago: 2, items: ["top-2", "bot-1"], worn: true }, // bot: 0.10
    ];
    assert.equal(pairRotationPenalty("top-1", "bot-1", separate), 0);
    assert.equal(outfitRotationPenalty(outfit, separate), 0.28);

    // All penalties 0 -> rotation off.
    const offCfg = {
      top: { penalty: 0, days: 5 },
      bottom: { penalty: 0, days: 3 },
      pair: { penalty: 0, days: 7 },
      shownFactor: 0.5,
      maxOutfitPenalty: 0.4,
      preScoreMultiplier: 4,
    };
    assert.equal(outfitRotationPenalty(outfit, together, offCfg), 0);
  });

  it("subtracts rotation penalty LAST after clamping to 1.0 and records rotation signal/feature", () => {
    const coat = normalizeGarment(piece("coat", "coat-1", { colors: { primary: "beige" }, formality: "casual" }));
    const top = normalizeGarment(piece("top", "top-1", { colors: { primary: "white" }, formality: "casual" }));
    const bot = normalizeGarment(piece("bottom", "bot-1", { colors: { primary: "black" }, formality: "casual" }));
    const shoe = normalizeGarment(piece("shoes", "shoe-1", { colors: { primary: "white" }, formality: "casual" }));
    const outfit = {
      outfitId: "o1",
      items: [top, bot, shoe, coat],
      itemIds: [top.id, bot.id, shoe.id, coat.id],
      roles: { top: top.id, bottom: bot.id, footwear: shoe.id, outerwear: coat.id },
      coreIds: [top.id, bot.id, shoe.id],
    };
    const profile = {
      preferredStyles: ["minimal"],
      favoriteColors: ["white", "black", "beige"],
      dislikedColors: [],
      preferredGarmentTypes: [],
    };
    // Cold day (+0.12 + 0.10 coat boost) pushes raw score past 1.0 before clamping.
    const contextBase = { occasion: "casual", weather: { temperature_c: 5 } };
    const cfg = baselineConfig();
    const fresh = scoreOutfit(outfit, contextBase, profile, [], cfg);
    assert.equal(fresh.score, 1);
    assert.equal(fresh.features.rotation_penalty, 0);
    assert.equal(fresh.signals_used.includes("rotation"), false);

    // Worn yesterday -> penalty 0.40 subtracted AFTER clamping to 1.0 -> score is 0.60, not > 0.60.
    const contextRecent = {
      ...contextBase,
      recentOutfits: [{ days_ago: 1, items: ["top-1", "bot-1", "shoe-1"], worn: true }],
    };
    const rotated = scoreOutfit(outfit, contextRecent, profile, [], cfg);
    assert.equal(rotated.features.rotation_penalty, 0.4);
    assert.equal(rotated.score, 0.6);
    assert.equal(rotated.signals_used.includes("rotation"), true);
  });

  it("applies preScoreMultiplier in itemPreScore so unworn pieces survive early cuts", () => {
    const profile = {
      preferredStyles: [],
      preferredGarmentTypes: [],
      favoriteColors: [],
      dislikedColors: [],
    };
    const wornTop = normalizeGarment(piece("top", "top-worn", { formality: "casual" }));
    const freshTop = normalizeGarment(piece("top", "top-fresh", { formality: "casual" }));
    const ctx = {
      occasion: "casual",
      recentOutfits: [{ days_ago: 1, items: ["top-worn"], worn: true }],
    };
    const cfg = defaultConfig();
    const diff = itemPreScore(freshTop, ctx, profile, cfg) - itemPreScore(wornTop, ctx, profile, cfg);
    assert.ok(Math.abs(diff - DEFAULT_ROTATION_CONFIG.top.penalty * DEFAULT_ROTATION_CONFIG.preScoreMultiplier) < 1e-9);
  });

  it("tie-breaks equal scores by least recently worn (never-worn = 15)", () => {
    const recentOutfits = [
      { days_ago: 8, items: ["top-a"], worn: true },
      { days_ago: 12, items: ["top-b"], worn: true },
    ];
    assert.equal(itemDaysSinceWorn("top-a", recentOutfits), 8);
    assert.equal(itemDaysSinceWorn("top-b", recentOutfits), 12);
    assert.equal(itemDaysSinceWorn("top-c", recentOutfits), 15);

    const cfg = baselineConfig({
      weights: {
        occasion_match: 1,
        style_match: 0,
        garment_type_preference: 0,
        color_preference: 0,
        color_harmony: 0,
        weather_suitability: 0,
        context_layer: 0,
      },
    });
    const profile = { preferredStyles: [], favoriteColors: [], dislikedColors: [], preferredGarmentTypes: [] };
    const mk = (outfitId, topId) => {
      const item = normalizeGarment(piece("top", topId, { formality: "casual", colors: { primary: "white" } }));
      return { outfitId, items: [item], itemIds: [item.id], roles: { top: item.id }, coreIds: [item.id] };
    };
    // All 3 are past the 5-day penalty window (0 penalty, equal score 1.0),
    // so least-recently-worn breaks the tie: top-c (15) > top-b (12) > top-a (8).
    const ranked = rankOutfits(
      [mk("outfit-1", "top-a"), mk("outfit-2", "top-b"), mk("outfit-3", "top-c")],
      { occasion: "casual", recentOutfits },
      profile,
      [],
      cfg,
    );
    assert.equal(outfitDaysSinceWorn(ranked[0], recentOutfits), 15);
    assert.deepEqual(
      ranked.map((r) => r.outfitId),
      ["outfit-3", "outfit-2", "outfit-1"],
    );
  });

  it("still returns the only valid outfit every day for a 1-outfit closet", () => {
    const wardrobe = [
      piece("top", "only-top"),
      piece("bottom", "only-bot"),
      piece("shoes", "only-shoe"),
    ];
    const res = recommend(
      request(wardrobe, {
        recent_outfits: [
          { days_ago: 1, items: ["only-top", "only-bot", "only-shoe"], worn: true },
          { days_ago: 2, items: ["only-top", "only-bot", "only-shoe"], worn: true },
        ],
      }),
    );
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.status, "ok");
    assert.equal(res.body.recommendations.length, 1);
    assert.deepEqual(res.body.recommendations[0].items, ["only-top", "only-bot", "only-shoe"]);
    assert.ok(res.body.recommendations[0].signals_used.includes("rotation"));
  });

  it("returns identical results when recent_outfits is omitted or empty", () => {
    const wardrobe = [
      piece("top", "t1", { colors: { primary: "white" } }),
      piece("top", "t2", { colors: { primary: "navy" } }),
      piece("bottom", "b1", { colors: { primary: "black" } }),
      piece("shoes", "s1", { colors: { primary: "white" } }),
    ];
    const omitted = recommend(request(wardrobe, { weather: { temperature_c: 20 }, limit: 3 }));
    const empty = recommend(request(wardrobe, { weather: { temperature_c: 20 }, limit: 3, recent_outfits: [] }));
    assert.deepEqual(empty.body, omitted.body);
  });

  it("rejects invalid recent_outfits payloads with 400 invalid_request", () => {
    const wardrobe = [piece("top", "t"), piece("bottom", "b"), piece("shoes", "s")];
    const badPayloads = [
      [{ days_ago: 0, items: ["t"], worn: true }],
      [{ days_ago: 15, items: ["t"], worn: true }],
      [{ days_ago: 1.5, items: ["t"], worn: true }],
      Array.from({ length: 15 }, (_, i) => ({ days_ago: (i % 14) + 1, items: ["t"], worn: false })),
      [{ days_ago: 1, items: "t", worn: true }],
      [{ days_ago: 1, items: Array.from({ length: 13 }, (_, i) => `i-${i}`), worn: true }],
      [{ days_ago: 1, items: ["t"], worn: "yes" }],
    ];
    for (const recent_outfits of badPayloads) {
      const res = recommend(request(wardrobe, { recent_outfits }));
      assert.equal(res.statusCode, 400);
      assert.equal(res.body.error, "invalid_request");
    }
  });

  it("never breaks hard rules (weather, occasion, athletic footwear) to satisfy rotation", () => {
    const wardrobe = [
      piece("top", "tank-1", { subcategory: "tank-top", formality: "athletic" }),
      piece("bottom", "leg-1", { subcategory: "leggings" }),
      piece("shoes", "snk-1", { subcategory: "sneakers", formality: "athletic" }),
      piece("shoes", "heels-1", { subcategory: "heels", formality: "smart-casual" }),
    ];
    const res = recommend(
      request(wardrobe, {
        occasion: "athletic",
        weather: { temperature_c: 22 },
        recent_outfits: [{ days_ago: 1, items: ["tank-1", "leg-1", "snk-1"], worn: true }],
        limit: 3,
      }),
    );
    assert.equal(res.body.status, "ok");
    const used = new Set(res.body.recommendations.flatMap((o) => o.items));
    assert.equal(used.has("heels-1"), false);
    assert.equal(used.has("snk-1"), true);
  });
});
