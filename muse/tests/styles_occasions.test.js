import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { defaultConfig } from "../config.js";
import { KNOWN_OCCASIONS, STYLE_TAGS, normStyle } from "../schemas/constants.js";
import { deriveStyleTags, normalizeGarment } from "../schemas/garment.js";
import { RULE, itemViolations, outfitViolations } from "../compatibility_rules/rules.js";
import { FORMALITY_RANK, itemPreScore, occasionFallbackOrder } from "../ranking/affinity.js";
import { LEARNED_FEATURE_NAMES, buildLearnedVector } from "../ranking/learned.js";
import { rankOutfits, scoreOutfit } from "../ranking/rank.js";
import { complementScore } from "../marketplace/retrieve.js";
import { normalizeMarketplaceProduct } from "../marketplace/normalize.js";
import { buildProfile, recommend } from "../pipeline.js";
import { piece, request } from "./helpers.js";

function baselineConfig(overrides = {}) {
  const config = defaultConfig();
  config.rankingPolicy = "baseline";
  config.personalization = "baseline";
  Object.assign(config, overrides);
  return config;
}

describe("styles and occasions", () => {
  it("normalizes style labels and keeps Smart casual distinct from occasion smart-casual", () => {
    assert.equal(STYLE_TAGS.length, 10);
    assert.equal(normStyle("Smart casual"), "polished");
    assert.equal(normStyle("smart-casual"), "polished");
    assert.equal(normStyle("Polished"), "polished");
    assert.equal(normStyle("Streetwear"), "streetwear");
    assert.equal(normStyle("Y2K"), "y2k");
    assert.equal(normStyle("unknown-vibe"), null);

    // Profile preferred_styles also normalizes "Smart casual" -> "polished".
    const { profile } = buildProfile({ profile: { preferred_styles: ["Smart casual", "Minimal"] } });
    assert.deepEqual(profile.preferredStyles, ["polished", "minimal"]);

    // A garment tagged "Smart casual" gets "polished", so occasionMatch for "smart-casual"
    // must NOT treat the style tag as a 1.0 occasion match.
    const item = normalizeGarment({
      id: "top-1",
      category: "tops",
      subcategory: "t-shirt",
      formality: "casual",
      style_tags: ["Smart casual"],
    });
    assert.deepEqual(item.styleTags, ["polished"]);
    const scored = scoreOutfit(
      { outfitId: "o1", items: [item], itemIds: [item.id], roles: { top: item.id }, coreIds: [item.id] },
      { occasion: "smart-casual" },
      profile,
      [],
      baselineConfig(),
    );
    // casual formality affinity for smart-casual is 0.6; if styleTag matched occasion it would average to 0.8.
    assert.equal(scored.features.occasion_match, 0.6);
    assert.equal(scored.features.style_match, 1);
  });

  it("derives each of the 10 style tags from subcategory, colors, and pattern", () => {
    assert.ok(deriveStyleTags({ subcategory: "t-shirt", colors: { primary: "beige" }, pattern: "solid" }).includes("minimal"));
    assert.ok(deriveStyleTags({ subcategory: "hoodie", colors: { primary: "red" }, pattern: "solid" }).includes("streetwear"));
    assert.ok(deriveStyleTags({ subcategory: "t-shirt", colors: { primary: "red" }, pattern: "graphic_print" }).includes("streetwear"));
    assert.ok(deriveStyleTags({ subcategory: "chinos", colors: { primary: "navy" }, pattern: "solid" }).includes("polished"));
    assert.ok(deriveStyleTags({ subcategory: "leggings", colors: { primary: "black" }, pattern: "solid" }).includes("sporty"));
    assert.ok(deriveStyleTags({ subcategory: "blazer", colors: { primary: "navy" }, pattern: "striped" }).includes("classic"));
    assert.equal(deriveStyleTags({ subcategory: "blazer", colors: { primary: "navy" }, pattern: "floral" }).includes("classic"), false);
    assert.ok(deriveStyleTags({ subcategory: "dress", colors: { primary: "blue" }, pattern: "floral" }).includes("boho"));
    assert.ok(deriveStyleTags({ subcategory: "skirt", colors: { primary: "olive" }, pattern: "solid" }).includes("boho"));
    assert.ok(deriveStyleTags({ subcategory: "blouse", colors: { primary: "red" }, pattern: "animal_print" }).includes("y2k"));
    assert.ok(deriveStyleTags({ subcategory: "tank-top", colors: { primary: "hot pink" }, pattern: "solid" }).includes("y2k"));
    assert.ok(deriveStyleTags({ subcategory: "trousers", colors: { primary: "red" }, pattern: "solid" }).includes("modest"));
    assert.ok(deriveStyleTags({ subcategory: "heels", colors: { primary: "red" }, pattern: "solid" }).includes("elegant"));
    assert.ok(deriveStyleTags({ subcategory: "shirt", colors: { primary: "red" }, pattern: "plaid" }).includes("vintage"));
    assert.ok(deriveStyleTags({ subcategory: "jacket", colors: { primary: "denim" }, pattern: "solid" }).includes("vintage"));
  });

  it("lets explicit brand/user style_tags replace derived tags", () => {
    const explicit = normalizeGarment({
      id: "hoodie-1",
      category: "tops",
      subcategory: "hoodie",
      colors: { primary: "black" },
      pattern: "solid",
      style_tags: ["Minimal"],
    });
    assert.deepEqual(explicit.styleTags, ["minimal"]);

    const derived = normalizeGarment({
      id: "hoodie-2",
      category: "tops",
      subcategory: "hoodie",
      colors: { primary: "black" },
      pattern: "solid",
      style_tags: [],
    });
    assert.ok(derived.styleTags.includes("streetwear"));
    assert.ok(derived.styleTags.includes("sporty"));
    assert.ok(derived.styleTags.includes("minimal"));
  });

  it("adds +1 in itemPreScore when a garment style tag matches preferredStyles", () => {
    const baseProfile = {
      preferredStyles: ["boho"],
      preferredGarmentTypes: [],
      favoriteColors: [],
      dislikedColors: [],
    };
    const matching = normalizeGarment({
      id: "a",
      category: "tops",
      subcategory: "blouse",
      pattern: "floral",
      formality: "casual",
    });
    const nonMatching = normalizeGarment({
      id: "b",
      category: "tops",
      subcategory: "blouse",
      pattern: "solid",
      colors: { primary: "blue" },
      formality: "casual",
    });
    const ctx = { occasion: "casual" };
    assert.equal(itemPreScore(matching, ctx, baseProfile) - itemPreScore(nonMatching, ctx, baseProfile), 1);
  });

  it("infers athletic formality when missing and preserves explicit formality", () => {
    for (const sub of ["leggings", "sports bra", "joggers", "track pants", "running shoes", "trainers", "sports top"]) {
      const item = normalizeGarment({ id: `x-${sub}`, category: "bottoms", subcategory: sub });
      assert.equal(item.formality, "athletic", sub);
    }
    const explicit = normalizeGarment({
      id: "leg-casual",
      category: "bottoms",
      subcategory: "leggings",
      formality: "casual",
    });
    assert.equal(explicit.formality, "casual");
  });

  it("supports athletic occasion, keeps learned vector length, and rejects heels/formal shoes", () => {
    assert.ok(KNOWN_OCCASIONS.includes("athletic"));
    assert.equal(FORMALITY_RANK.athletic.athletic, 1);
    assert.equal(FORMALITY_RANK.athletic.formal, 0);

    // Learned vector stays length 18 with all-zero occasion one-hot for athletic.
    const vector = buildLearnedVector({}, { occasion: "athletic", season: "spring" }, { itemIds: ["a", "b"] });
    assert.equal(vector.length, LEARNED_FEATURE_NAMES.length);
    assert.deepEqual(vector.slice(8, 12), [0, 0, 0, 0]);

    const config = defaultConfig();
    const emptyProfile = {
      preferredStyles: [],
      favoriteColors: [],
      dislikedColors: [],
      preferredGarmentTypes: [],
      explicitPreferences: [],
      avoidGarmentIds: [],
      avoidSubcategories: [],
      avoidCategories: [],
    };
    const heels = normalizeGarment({ id: "h", category: "footwear", subcategory: "heels", formality: "casual" });
    const oxfords = normalizeGarment({ id: "o", category: "footwear", subcategory: "formal-shoes", formality: "work" });
    const formalBoots = normalizeGarment({ id: "b", category: "footwear", subcategory: "boots", formality: "formal" });
    const sneakers = normalizeGarment({ id: "s", category: "footwear", subcategory: "sneakers", formality: "casual" });

    assert.ok(itemViolations(heels, { occasion: "athletic" }, emptyProfile, config).includes(RULE.occasionFormality));
    assert.ok(itemViolations(oxfords, { occasion: "athletic" }, emptyProfile, config).includes(RULE.occasionFormality));
    assert.ok(itemViolations(formalBoots, { occasion: "athletic" }, emptyProfile, config).includes(RULE.occasionFormality));
    assert.deepEqual(itemViolations(sneakers, { occasion: "athletic" }, emptyProfile, config), []);

    assert.ok(outfitViolations({ items: [heels] }, { occasion: "athletic" }).includes(RULE.occasionFormality));
    assert.ok(outfitViolations({ items: [oxfords] }, { occasion: "athletic" }).includes(RULE.occasionFormality));

    const res = recommend(
      request(
        [
          piece("top", "top-1", { subcategory: "tank-top", formality: "athletic" }),
          piece("bottom", "bot-1", { subcategory: "leggings" }),
          piece("shoes", "heels-1", { subcategory: "heels", formality: "smart-casual" }),
          piece("shoes", "oxfords-1", { subcategory: "formal-shoes", formality: "work" }),
          piece("shoes", "sneakers-1", { subcategory: "sneakers", formality: "athletic" }),
        ],
        { occasion: "athletic", limit: 5 },
      ),
    );
    assert.equal(res.body.status, "ok");
    const used = new Set(res.body.recommendations.flatMap((o) => o.items));
    assert.equal(used.has("heels-1"), false);
    assert.equal(used.has("oxfords-1"), false);
    assert.equal(used.has("sneakers-1"), true);
  });

  it("falls back to the next closest occasion and returns fallback fields", () => {
    assert.deepEqual(occasionFallbackOrder("formal"), ["work", "smart-casual", "casual"]);

    // No fallback needed.
    const direct = recommend(
      request([piece("top", "t"), piece("bottom", "b"), piece("shoes", "s")], { occasion: "casual" }),
    );
    assert.equal(direct.body.occasion_requested, "casual");
    assert.equal(direct.body.occasion_used, "casual");
    assert.equal(direct.body.occasion_fallback, false);

    // Casual-only closet asked for formal -> falls back to work.
    const fallback = recommend(
      request(
        [
          piece("top", "t", { formality: "casual" }),
          piece("bottom", "b", { formality: "casual" }),
          piece("shoes", "s", { formality: "casual" }),
        ],
        { occasion: "formal" },
      ),
    );
    assert.equal(fallback.body.status, "ok");
    assert.equal(fallback.body.occasion_requested, "formal");
    assert.equal(fallback.body.occasion_used, "work");
    assert.equal(fallback.body.occasion_fallback, true);
    assert.equal(fallback.body.recommendations.length, 1);
  });

  it("breaks score ties by style_match desc, then color_preference desc, then outfitId asc", () => {
    const config = baselineConfig({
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
    const profile = {
      preferredStyles: ["minimal"],
      favoriteColors: ["green"],
      dislikedColors: [],
      preferredGarmentTypes: [],
    };
    const mk = (outfitId, styleTags, color) => {
      const item = normalizeGarment({
        id: `i-${outfitId}`,
        category: "tops",
        subcategory: "t-shirt",
        formality: "casual",
        style_tags: styleTags,
        colors: { primary: color },
      });
      return { outfitId, items: [item], itemIds: [item.id], roles: { top: item.id }, coreIds: [item.id] };
    };
    // All four have identical occasion_match (1.0) -> identical score (1.0).
    const candidates = [
      mk("outfit-z", ["boho"], "olive"), // style 0.25, color 1.0
      mk("outfit-b", ["minimal"], "blue"), // style 1.0, color 0.45
      mk("outfit-a", ["minimal"], "olive"), // style 1.0, color 1.0
      mk("outfit-c", ["minimal"], "blue"), // style 1.0, color 0.45 (same as b, loses on outfitId)
    ];
    const ranked = rankOutfits(candidates, { occasion: "casual" }, profile, [], config);
    assert.deepEqual(
      ranked.map((row) => row.outfitId),
      ["outfit-a", "outfit-b", "outfit-c", "outfit-z"],
    );
  });

  it("scores marketplace complements using preferred style and favorite colors", () => {
    const wardrobe = [
      normalizeGarment(piece("top", "w-top", { formality: "casual", colors: { primary: "white" } })),
      normalizeGarment(piece("bottom", "w-bot", { formality: "casual", colors: { primary: "black" } })),
    ];
    const profile = {
      preferredStyles: ["boho"],
      favoriteColors: ["green"],
      dislikedColors: [],
    };
    const bohoOlive = normalizeMarketplaceProduct({
      id: "mkt-1",
      category: "footwear",
      subcategory: "sandals",
      colors: { primary: "olive" },
      pattern: "solid",
      formality: "casual",
      price: 80,
      in_stock: true,
    });
    const plainBlue = normalizeMarketplaceProduct({
      id: "mkt-2",
      category: "footwear",
      subcategory: "sandals",
      colors: { primary: "blue" },
      pattern: "solid",
      formality: "casual",
      price: 80,
      in_stock: true,
    });
    const s1 = complementScore(bohoOlive, wardrobe, { occasion: "casual" }, { budgetMax: 150 }, profile);
    const s2 = complementScore(plainBlue, wardrobe, { occasion: "casual" }, { budgetMax: 150 }, profile);
    assert.equal(s1.parts.style, 1);
    assert.equal(s1.parts.favoriteColor, 1);
    assert.ok(s1.score > s2.score);
  });
});
