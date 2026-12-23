/**
 * 14-day DAILY-2 rotation evaluation (fixed seed).
 * Simulates daily calls sending prior days as recent_outfits.
 */
import { defaultConfig } from "../config.js";
import { generateCandidates } from "../candidate_generation/generate.js";
import { outfitViolations, partitionItems } from "../compatibility_rules/rules.js";
import { recommend } from "../pipeline.js";
import { normalizeGarment } from "../schemas/garment.js";
import { applyClimateDefaults } from "../weather/defaults.js";

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildWardrobe(numTops, numBottoms, numShoes, rng) {
  const topSubs = ["t-shirt", "shirt", "polo", "sweater", "hoodie", "blouse", "sweatshirt", "tank-top"];
  const botSubs = ["jeans", "chinos", "trousers", "skirt", "leggings"];
  const shoeSubs = ["sneakers", "flats", "boots", "sandals"];
  const colors = ["white", "black", "navy", "beige", "olive", "grey", "tan", "light blue", "brown", "cream"];
  const patterns = ["solid", "solid", "striped", "checked"];

  const items = [];
  for (let i = 0; i < numTops; i += 1) {
    items.push({
      id: `top-${String(i + 1).padStart(2, "0")}`,
      category: "tops",
      subcategory: topSubs[i % topSubs.length],
      colors: { primary: colors[Math.floor(rng() * colors.length)] },
      pattern: patterns[Math.floor(rng() * patterns.length)],
      formality: "casual",
      temperature_range_c: { min_c: 10, max_c: 32 },
    });
  }
  for (let i = 0; i < numBottoms; i += 1) {
    items.push({
      id: `bot-${String(i + 1).padStart(2, "0")}`,
      category: "bottoms",
      subcategory: botSubs[i % botSubs.length],
      colors: { primary: colors[Math.floor(rng() * colors.length)] },
      pattern: "solid",
      formality: "casual",
      temperature_range_c: { min_c: 10, max_c: 32 },
    });
  }
  for (let i = 0; i < numShoes; i += 1) {
    items.push({
      id: `shoe-${String(i + 1).padStart(2, "0")}`,
      category: "footwear",
      subcategory: shoeSubs[i % shoeSubs.length],
      colors: { primary: colors[Math.floor(rng() * colors.length)] },
      pattern: "solid",
      formality: "casual",
      temperature_range_c: { min_c: 10, max_c: 32 },
    });
  }
  return items;
}

function simulate14Days(wardrobe, { occasion = "casual", tempC = 22, worn = false } = {}) {
  const history = []; // newest last: { day, items, topId }
  const results = [];
  let violations = 0;
  const byId = new Map(
    wardrobe.map((raw) => [raw.id, applyClimateDefaults(normalizeGarment(raw))]),
  );
  const config = defaultConfig();

  for (let day = 1; day <= 14; day += 1) {
    const recent_outfits = history
      .map((entry) => ({
        days_ago: day - entry.day,
        items: entry.items,
        worn,
      }))
      .filter((entry) => entry.days_ago >= 1 && entry.days_ago <= 14);

    const res = recommend({
      user_id: "eval-rotation",
      occasion,
      weather: { temperature_c: tempC },
      wardrobe,
      recent_outfits,
      limit: 3,
    });
    const topOutfit = res.body.recommendations[0] ?? null;
    results.push({ day, outfit: topOutfit, body: res.body });

    if (topOutfit) {
      const items = topOutfit.items.map((id) => byId.get(id)).filter(Boolean);
      const context = { occasion, weather: { temperature_c: tempC } };
      if (outfitViolations({ items }, context).length > 0) violations += 1;
      for (const item of items) {
        if (
          (item.temperatureMin != null && tempC < item.temperatureMin) ||
          (item.temperatureMax != null && tempC > item.temperatureMax)
        ) {
          violations += 1;
        }
        if (
          occasion === "athletic" &&
          (item.subcategory === "heels" ||
            item.subcategory === "formal-shoes" ||
            (item.category === "footwear" && item.formality === "formal"))
        ) {
          violations += 1;
        }
      }
      history.push({ day, items: topOutfit.items, topId: topOutfit.roles.top ?? topOutfit.roles.one_piece });
    }
  }
  return { results, violations };
}

const rng = mulberry32(20261223);

// 1) 8 tops, 5 bottoms, 4 shoes — never tapping Wear today (worn=false).
const closet8 = buildWardrobe(8, 5, 4, rng);
const sim8 = simulate14Days(closet8, { worn: false });
let topChanges = 0;
let transitions = 0;
for (let i = 1; i < sim8.results.length; i += 1) {
  const prevTop = sim8.results[i - 1].outfit?.roles?.top;
  const curTop = sim8.results[i].outfit?.roles?.top;
  if (prevTop && curTop) {
    transitions += 1;
    if (curTop !== prevTop) topChanges += 1;
  }
}
const topChangePct = transitions ? (topChanges / transitions) * 100 : 0;

// 2) 1 top, 1 bottom, 1 shoes — suggestion every day (14/14).
const closet1 = buildWardrobe(1, 1, 1, rng);
const sim1 = simulate14Days(closet1, { worn: false });
const daysWithSuggestion = sim1.results.filter((r) => r.outfit != null).length;

// 3) 12 tops, 10 bottoms, 5 shoes — check whether a top cut early on day 1 appears later.
const closet12 = buildWardrobe(12, 10, 5, rng);
const cfg = defaultConfig();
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
const day1Context = { occasion: "casual", weather: { temperature_c: 22 } };
const normalized12 = closet12.map((r) => applyClimateDefaults(normalizeGarment(r)));
const { eligible: elig12 } = partitionItems(normalized12, day1Context, emptyProfile, cfg);
const day1Candidates = generateCandidates(elig12, day1Context, emptyProfile, cfg);
const day1Tops = new Set(day1Candidates.map((o) => o.roles.top).filter(Boolean));
const allTopIds12 = closet12.filter((i) => i.category === "tops").map((i) => i.id);
const cutOnDay1 = allTopIds12.filter((id) => !day1Tops.has(id));

const sim12 = simulate14Days(closet12, { worn: false });
const surfacedTops12 = new Set(sim12.results.map((r) => r.outfit?.roles?.top).filter(Boolean));
const cutTopSurfacedLater = cutOnDay1.some((id) => surfacedTops12.has(id));

// 4) Athletic rule check under rotation.
const athleticCloset = [
  ...buildWardrobe(4, 3, 2, rng),
  {
    id: "heels-trap",
    category: "footwear",
    subcategory: "heels",
    colors: { primary: "black" },
    pattern: "solid",
    formality: "smart-casual",
    temperature_range_c: { min_c: 10, max_c: 32 },
  },
];
const simAth = simulate14Days(athleticCloset, { occasion: "athletic", worn: true });

const totalViolations = sim8.violations + sim1.violations + sim12.violations + simAth.violations;

console.log("DAILY-2 Rotation Evaluation (14 days, seed=20261223)");
console.log(
  `- 8 tops / 5 bottoms / 4 shoes (worn=false): top changed vs previous day on ${topChangePct.toFixed(1)}% (${topChanges}/${transitions}) of transitions (target >= 90%)`,
);
console.log(
  `- 1 top / 1 bottom / 1 shoes: suggestion returned ${daysWithSuggestion}/14 days`,
);
console.log(
  `- 12 tops / 10 bottoms / 5 shoes: ${cutOnDay1.length} top(s) cut on day 1; surfaced later in 14 days: ${cutTopSurfacedLater ? "yes" : "no"}`,
);
console.log(`- Rule violations (weather/occasion/athletic): ${totalViolations} (must be 0)`);

if (totalViolations !== 0 || daysWithSuggestion !== 14) {
  process.exitCode = 1;
}
