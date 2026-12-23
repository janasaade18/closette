/**
 * Deterministic evaluation of Muse styles, occasions, fallback, and athletic rules
 * across synthetic closets generated with a fixed seed.
 */
import { recommend } from "../pipeline.js";

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(rng, list) {
  return list[Math.floor(rng() * list.length)];
}

const POOL = {
  tops: [
    { subcategory: "t-shirt", colors: ["white", "black", "beige", "navy", "olive"], patterns: ["solid", "graphic_print"], formalities: ["casual"] },
    { subcategory: "hoodie", colors: ["grey", "black", "navy", "cream"], patterns: ["solid", "graphic_print"], formalities: ["casual", "athletic"] },
    { subcategory: "sweatshirt", colors: ["beige", "grey", "black"], patterns: ["solid"], formalities: ["casual", "athletic"] },
    { subcategory: "tank-top", colors: ["hot pink", "lime", "white", "black"], patterns: ["solid"], formalities: ["casual", "athletic"] },
    { subcategory: "shirt", colors: ["white", "light blue", "beige", "red"], patterns: ["solid", "striped", "plaid"], formalities: ["smart-casual", "work", "formal"] },
    { subcategory: "polo", colors: ["navy", "white", "olive"], patterns: ["solid"], formalities: ["smart-casual", "work"] },
    { subcategory: "blouse", colors: ["cream", "tan", "white", "red"], patterns: ["solid", "floral", "animal_print"], formalities: ["smart-casual", "work", "formal"] },
    { subcategory: "sweater", colors: ["beige", "navy", "charcoal", "brown"], patterns: ["solid", "checked"], formalities: ["casual", "smart-casual", "work"] },
  ],
  bottoms: [
    { subcategory: "jeans", colors: ["denim", "black", "light blue"], patterns: ["solid"], formalities: ["casual"] },
    { subcategory: "leggings", colors: ["black", "charcoal", "navy"], patterns: ["solid"], formalities: [undefined] },
    { subcategory: "chinos", colors: ["khaki", "beige", "navy"], patterns: ["solid"], formalities: ["smart-casual", "work"] },
    { subcategory: "trousers", colors: ["black", "charcoal", "navy", "brown"], patterns: ["solid", "checked"], formalities: ["work", "formal"] },
    { subcategory: "skirt", colors: ["tan", "olive", "pink", "black"], patterns: ["solid", "floral", "plaid"], formalities: ["casual", "smart-casual"] },
  ],
  footwear: [
    { subcategory: "sneakers", colors: ["white", "black", "grey"], patterns: ["solid"], formalities: ["casual", "athletic"] },
    { subcategory: "flats", colors: ["beige", "black", "tan"], patterns: ["solid"], formalities: ["smart-casual", "work"] },
    { subcategory: "boots", colors: ["brown", "black", "tan"], patterns: ["solid"], formalities: ["casual", "smart-casual"] },
    { subcategory: "sandals", colors: ["tan", "brown", "beige"], patterns: ["solid"], formalities: ["casual"] },
    { subcategory: "formal-shoes", colors: ["black", "brown"], patterns: ["solid"], formalities: ["work", "formal"] },
    { subcategory: "heels", colors: ["black", "beige", "red"], patterns: ["solid"], formalities: ["work", "formal"] },
  ],
  outerwear: [
    { subcategory: "jacket", colors: ["denim", "black", "olive"], patterns: ["solid"], formalities: ["casual"] },
    { subcategory: "blazer", colors: ["navy", "black", "beige"], patterns: ["solid", "checked"], formalities: ["smart-casual", "work", "formal"] },
    { subcategory: "coat", colors: ["camel", "black", "charcoal"], patterns: ["solid"], formalities: ["work", "formal"] },
  ],
};

function makeCloset(index, rng) {
  const casualOnly = index % 4 === 0;
  const items = [];
  let seq = 1;
  const addFrom = (category, templates, count) => {
    for (let i = 0; i < count; i += 1) {
      const tpl = templates[i % templates.length];
      let formality = pick(rng, tpl.formalities);
      if (casualOnly && (formality === "formal" || formality === "work")) {
        formality = "casual";
      }
      const item = {
        id: `c${index}-${category[0]}-${seq++}`,
        category,
        subcategory: tpl.subcategory,
        colors: { primary: pick(rng, tpl.colors) },
        pattern: pick(rng, tpl.patterns),
      };
      if (formality !== undefined) item.formality = formality;
      items.push(item);
    }
  };

  // Pick a diverse set of templates per closet so style and occasion shifts have real options.
  const shuffle = (arr) => [...arr].sort(() => rng() - 0.5);
  addFrom("tops", shuffle(POOL.tops).slice(0, 5), 5);
  addFrom("bottoms", shuffle(POOL.bottoms).slice(0, 4), 4);
  addFrom("footwear", shuffle(POOL.footwear).slice(0, 4), 4);
  addFrom("outerwear", shuffle(POOL.outerwear).slice(0, 2), 2);

  // Ensure every closet has at least one sneaker and one heels/formal-shoes to stress-test athletic rules.
  if (!items.some((i) => i.subcategory === "sneakers")) {
    items.push({
      id: `c${index}-f-snk`,
      category: "footwear",
      subcategory: "sneakers",
      colors: { primary: "white" },
      pattern: "solid",
      formality: "casual",
    });
  }
  if (!items.some((i) => i.subcategory === "heels" || i.subcategory === "formal-shoes")) {
    items.push({
      id: `c${index}-f-heel`,
      category: "footwear",
      subcategory: "heels",
      colors: { primary: "black" },
      pattern: "solid",
      formality: casualOnly ? "smart-casual" : "formal",
    });
  }
  return items;
}

const rng = mulberry32(20261223);
const NUM_CLOSETS = 40;
const closets = Array.from({ length: NUM_CLOSETS }, (_, idx) => makeCloset(idx + 1, rng));

const STYLE_PAIRS = [
  ["streetwear", "polished"],
  ["sporty", "classic"],
  ["minimal", "boho"],
  ["y2k", "elegant"],
  ["vintage", "minimal"],
];

let styleChanged = 0;
let occasionChanged = 0;
let athleticViolations = 0;
let formalFallbacks = 0;

for (let i = 0; i < closets.length; i += 1) {
  const wardrobe = closets[i];
  const [styleA, styleB] = STYLE_PAIRS[i % STYLE_PAIRS.length];

  const recA = recommend({
    user_id: `eval-${i}`,
    occasion: "casual",
    wardrobe,
    profile: { preferred_styles: [styleA] },
    limit: 3,
  });
  const recB = recommend({
    user_id: `eval-${i}`,
    occasion: "casual",
    wardrobe,
    profile: { preferred_styles: [styleB] },
    limit: 3,
  });
  if (recA.body.recommendations[0]?.outfit_id !== recB.body.recommendations[0]?.outfit_id) {
    styleChanged += 1;
  }

  const recCasual = recommend({
    user_id: `eval-${i}`,
    occasion: "casual",
    wardrobe,
    limit: 3,
  });
  const recWork = recommend({
    user_id: `eval-${i}`,
    occasion: "work",
    wardrobe,
    limit: 3,
  });
  if (recCasual.body.recommendations[0]?.outfit_id !== recWork.body.recommendations[0]?.outfit_id) {
    occasionChanged += 1;
  }

  const recAthletic = recommend({
    user_id: `eval-${i}`,
    occasion: "athletic",
    wardrobe,
    limit: 5,
  });
  const byId = new Map(wardrobe.map((item) => [item.id, item]));
  for (const outfit of recAthletic.body.recommendations ?? []) {
    for (const id of outfit.items) {
      const item = byId.get(id);
      if (
        item?.subcategory === "heels" ||
        item?.subcategory === "formal-shoes" ||
        (item?.category === "footwear" && item?.formality === "formal")
      ) {
        athleticViolations += 1;
      }
    }
  }

  const recFormal = recommend({
    user_id: `eval-${i}`,
    occasion: "formal",
    wardrobe,
    limit: 3,
  });
  if (recFormal.body.occasion_fallback) {
    formalFallbacks += 1;
  }
}

// Two distinct user profiles on the exact same closet.
const sharedCloset = closets[1];
const profileOne = recommend({
  user_id: "profile-1",
  occasion: "casual",
  wardrobe: sharedCloset,
  profile: { preferred_styles: ["streetwear", "sporty"], favorite_colors: ["black", "grey"] },
  limit: 3,
});
const profileTwo = recommend({
  user_id: "profile-2",
  occasion: "casual",
  wardrobe: sharedCloset,
  profile: { preferred_styles: ["Smart casual", "classic"], favorite_colors: ["beige", "navy"] },
  limit: 3,
});
const twoProfilesDifferent =
  profileOne.body.recommendations[0]?.outfit_id !== profileTwo.body.recommendations[0]?.outfit_id;

const pct = (n) => `${((n / NUM_CLOSETS) * 100).toFixed(1)}% (${n}/${NUM_CLOSETS})`;

console.log(`Muse Styles & Occasions Evaluation (${NUM_CLOSETS} synthetic closets, seed=20261223)`);
console.log(`- Changing preferred style changes top outfit: ${pct(styleChanged)} (target >= 50%)`);
console.log(`- Changing casual -> work changes top outfit:  ${pct(occasionChanged)} (target >= 50%)`);
console.log(`- Two profiles, same closet -> different top outfit: ${twoProfilesDifferent ? "yes" : "no"}`);
console.log(`- Athletic outfits containing heels/formal shoes: ${athleticViolations} (must be 0)`);
console.log(`- Closets where "formal" needed a fallback:    ${pct(formalFallbacks)}`);

if (athleticViolations !== 0) {
  process.exitCode = 1;
}
