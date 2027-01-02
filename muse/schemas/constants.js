/** Closette vocabulary Muse is allowed to read. Values match ml/garment. */

export const MODEL_VERSION = "muse-v1";
export const API_VERSION = "v1";

export const TAXONOMY = {
  tops: ["t-shirt", "shirt", "polo", "blouse", "sweater", "hoodie", "tank-top", "sweatshirt"],
  bottoms: ["jeans", "trousers", "chinos", "shorts", "skirt", "leggings"],
  "one-piece": ["dress", "jumpsuit", "romper"],
  outerwear: ["jacket", "coat", "blazer", "trench-coat", "raincoat"],
  footwear: ["sneakers", "boots", "sandals", "formal-shoes", "flats", "heels"],
  accessories: ["hat", "scarf", "belt", "bag", "gloves", "necklace", "earrings", "other-accessories"],
};

export const CATEGORY_ROLE = {
  tops: "top",
  bottoms: "bottom",
  "one-piece": "one_piece",
  outerwear: "outerwear",
  footwear: "footwear",
  accessories: "accessory",
};

/**
 * Accessories fill three places in an outfit, so a bag, a piece of jewelry and
 * a belt or scarf can be worn together. Everything else is "accessory".
 */
export const SUBCATEGORY_ROLE = {
  bag: "bag",
  necklace: "jewelry",
  earrings: "jewelry",
};

export const ACCESSORY_ROLES = ["bag", "jewelry", "accessory"];

/** The place a garment fills in an outfit, or null when its category is unknown. */
export function roleFor(category, subcategory) {
  const role = CATEGORY_ROLE[category] ?? null;
  return role === "accessory" ? (SUBCATEGORY_ROLE[subcategory] ?? role) : role;
}

export const SUBCATEGORY_CATEGORY = Object.fromEntries(
  Object.entries(TAXONOMY).flatMap(([category, subs]) => subs.map((sub) => [sub, category])),
);

/**
 * The family each color name belongs to. The names are the shades in
 * ml/garment/color_pattern/color_families.json; change both together.
 */
export const COLOR_FAMILIES = {
  white: "white",
  "off-white": "white",
  "light grey": "grey",
  grey: "grey",
  charcoal: "grey",
  black: "black",
  beige: "beige",
  cream: "beige",
  tan: "beige",
  khaki: "beige",
  brown: "brown",
  "light brown": "brown",
  chocolate: "brown",
  red: "red",
  burgundy: "red",
  brick: "red",
  orange: "orange",
  rust: "orange",
  peach: "orange",
  coral: "orange",
  yellow: "yellow",
  "pale yellow": "yellow",
  mustard: "yellow",
  green: "green",
  "light green": "green",
  lime: "green",
  mint: "green",
  sage: "green",
  olive: "green",
  "dark green": "green",
  blue: "blue",
  "light blue": "blue",
  denim: "blue",
  navy: "blue",
  teal: "blue",
  turquoise: "blue",
  purple: "purple",
  lavender: "purple",
  plum: "purple",
  pink: "pink",
  "light pink": "pink",
  "hot pink": "pink",
  "dusty pink": "pink",
  // Saved before families existed.
  "sky blue": "blue",
};

export const COLOR_NAMES = [...Object.keys(COLOR_FAMILIES), "multicolor"];

/** "green" covers lime and olive; "lime" covers only lime. */
export function listsColor(list, color) {
  return Boolean(color) && (list.includes(color) || list.includes(COLOR_FAMILIES[color]));
}

/** How a piece sits on the body. The user or the brand says, no model guesses. */
export const FITS = ["fitted", "regular", "oversized"];

/** Used only as a soft harmony bonus. Never as a reject list. */
export const NEUTRAL_COLORS = new Set([
  "black",
  "white",
  "off-white",
  "light grey",
  "grey",
  "charcoal",
  "beige",
  "cream",
  "tan",
  "khaki",
  "light brown",
  "brown",
  "chocolate",
  "navy",
  "denim",
]);

export const SEASONS = ["spring", "summer", "fall", "winter"];

export const KNOWN_OCCASIONS = ["casual", "smart-casual", "work", "formal", "athletic"];

export const STYLE_TAGS = [
  "minimal",
  "streetwear",
  "polished",
  "sporty",
  "classic",
  "boho",
  "y2k",
  "modest",
  "elegant",
  "vintage",
];

/**
 * Canonical style tags.
 * "smart-casual" is also an occasion; storing the style as "polished" ensures
 * rank.js occasionMatch (item.styleTags.includes(context.occasion)) never
 * treats a style tag as a perfect occasion match.
 */
export const STYLE_CANONICAL = {
  minimal: "minimal",
  minimalist: "minimal",
  streetwear: "streetwear",
  street: "streetwear",
  "smart casual": "polished",
  "smart-casual": "polished",
  smart_casual: "polished",
  polished: "polished",
  sporty: "sporty",
  classic: "classic",
  boho: "boho",
  bohemian: "boho",
  y2k: "y2k",
  modest: "modest",
  elegant: "elegant",
  vintage: "vintage",
};

export function normStyle(value) {
  const token = normToken(value);
  if (!token) return null;
  return STYLE_CANONICAL[token] ?? null;
}

export const FEEDBACK_ACTIONS = ["like", "save", "dislike", "dismiss", "worn", "purchase"];
export const FEEDBACK_SOURCES = ["wardrobe", "marketplace"];

/** A reason code that names what was wrong. "other" stays weak. */
export const SPECIFIC_DISLIKE_REASONS = new Set(["color", "formality", "weather", "style", "comfort"]);

export const ROLE_ORDER = ["one_piece", "top", "bottom", "footwear", "outerwear", ...ACCESSORY_ROLES];

export function normToken(value) {
  if (typeof value !== "string") return null;
  const token = value.trim().toLowerCase().replace(/\s+/g, " ");
  return token.length ? token : null;
}

export function normSeason(value) {
  const token = normToken(value);
  if (token === "autumn") return "fall";
  return token;
}

export function normFormality(value) {
  const token = normToken(value);
  if (token === "smart casual") return "smart-casual";
  return token;
}

export function normAvailability(value) {
  const token = normToken(value);
  if (token === "in laundry" || token === "in_laundry") return "laundry";
  return token;
}
