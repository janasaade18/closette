import {
  FITS,
  NEUTRAL_COLORS,
  SEASONS,
  SUBCATEGORY_CATEGORY,
  listsColor,
  normAvailability,
  normFormality,
  normSeason,
  normStyle,
  normToken,
  roleFor,
} from "./constants.js";

const PATTERN_CANONICAL = {
  solid: "solid",
  stripes: "stripes",
  striped: "stripes",
  stripe: "stripes",
  checks: "checks",
  checked: "checks",
  check: "checks",
  plaid: "plaid",
  floral: "floral",
  "polka dot": "polka_dot",
  "polka dots": "polka_dot",
  "polka-dot": "polka_dot",
  "polka-dots": "polka_dot",
  polka_dot: "polka_dot",
  polka_dots: "polka_dot",
  graphic: "graphic_print",
  "graphic print": "graphic_print",
  "graphic-print": "graphic_print",
  graphic_print: "graphic_print",
  animal: "animal_print",
  "animal print": "animal_print",
  "animal-print": "animal_print",
  animal_print: "animal_print",
};

function normPatternKey(value) {
  const token = normToken(value);
  if (!token) return null;
  return PATTERN_CANONICAL[token] ?? token;
}

/**
 * Editable table for deriving style tags when a garment/product has no explicit style_tags.
 * Subcategory names match TAXONOMY / SUBCATEGORY_CATEGORY in constants.js.
 */
export const STYLE_DERIVATION_RULES = {
  minimal: {
    requireSolid: true,
    neutralPrimary: true,
  },
  streetwear: {
    subcategories: ["hoodie", "sweatshirt", "sneakers"],
    patterns: ["graphic_print"],
  },
  polished: {
    subcategories: ["shirt", "polo", "chinos", "blazer", "flats", "boots"],
  },
  sporty: {
    subcategories: ["leggings", "sneakers", "sweatshirt", "hoodie", "tank-top"],
  },
  classic: {
    subcategories: ["shirt", "trousers", "coat", "trench-coat", "blazer", "sweater", "formal-shoes"],
    requirePatternIn: ["solid", "stripes", "checks"],
  },
  boho: {
    patterns: ["floral"],
    coloredSubcategories: {
      subcategories: ["skirt", "dress", "blouse", "sandals"],
      colors: ["brown", "tan", "beige", "olive", "rust", "cream", "khaki", "camel"],
    },
  },
  y2k: {
    patterns: ["animal_print"],
    coloredSubcategories: {
      subcategories: ["skirt", "jeans", "tank-top"],
      colors: ["pink", "lime", "denim"],
    },
  },
  modest: {
    subcategories: ["trousers", "coat", "sweater", "shirt", "dress"],
  },
  elegant: {
    requireSolid: true,
    subcategories: ["heels", "blouse", "dress", "blazer", "coat", "formal-shoes"],
  },
  vintage: {
    patterns: ["plaid", "checks", "polka_dot"],
    subcategories: ["denim-jacket", "denim jacket"],
    coloredSubcategories: {
      subcategories: ["jacket"],
      colors: ["denim"],
    },
  },
};

const ATHLETIC_SUBCATEGORIES = new Set([
  "leggings",
  "sports bra",
  "sports-bra",
  "joggers",
  "track pants",
  "track-pants",
  "running shoes",
  "running-shoes",
  "trainers",
  "sports top",
  "sports-top",
  "sports tops",
  "sports-tops",
]);

/**
 * Infer formality when omitted. Only athletic pieces are inferred; explicit formality always wins.
 */
export function inferFormality(subcategory, explicitFormality) {
  const formality = normFormality(explicitFormality);
  if (formality) return formality;
  const token = normToken(subcategory);
  if (!token) return null;
  const spaced = token.replace(/_/g, " ");
  const hyphened = spaced.replace(/\s+/g, "-");
  if (ATHLETIC_SUBCATEGORIES.has(spaced) || ATHLETIC_SUBCATEGORIES.has(hyphened)) {
    return "athletic";
  }
  return null;
}

/**
 * Derive canonical style tags from subcategory, primary color, and pattern.
 * Accepts either a normalized garment or a raw garment record.
 */
export function deriveStyleTags(garment) {
  const sub = normToken(garment?.subcategory);
  const primary = normToken(garment?.colors?.primary ?? garment?.primary_color);
  const pattern = normPatternKey(garment?.pattern);
  const tags = [];

  for (const [style, rule] of Object.entries(STYLE_DERIVATION_RULES)) {
    let matched = false;
    if (rule.requireSolid) {
      if (pattern !== "solid") continue;
      if (rule.neutralPrimary) {
        matched = Boolean(primary && NEUTRAL_COLORS.has(primary));
      } else if (rule.subcategories) {
        matched = Boolean(sub && rule.subcategories.includes(sub));
      }
    } else if (rule.requirePatternIn) {
      matched = Boolean(
        sub &&
          rule.subcategories?.includes(sub) &&
          pattern &&
          rule.requirePatternIn.includes(pattern),
      );
    } else {
      if (sub && rule.subcategories?.includes(sub)) matched = true;
      if (!matched && pattern && rule.patterns?.includes(pattern)) matched = true;
      if (
        !matched &&
        rule.coloredSubcategories &&
        sub &&
        primary &&
        rule.coloredSubcategories.subcategories.includes(sub) &&
        listsColor(rule.coloredSubcategories.colors, primary)
      ) {
        matched = true;
      }
    }
    if (matched) tags.push(style);
  }

  return tags;
}

function stringList(value) {
  if (!Array.isArray(value)) return [];
  return value.map((entry) => normToken(entry)).filter(Boolean);
}

function styleList(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map((entry) => normStyle(entry)).filter(Boolean))];
}

function readColors(raw) {
  const block = raw.colors && typeof raw.colors === "object" && !Array.isArray(raw.colors) ? raw.colors : {};
  const primary = normToken(block.primary ?? raw.primary_color);
  const secondarySource = Array.isArray(block.secondary)
    ? block.secondary
    : Array.isArray(raw.secondary_colors)
      ? raw.secondary_colors
      : [];
  return {
    primary,
    secondary: secondarySource.map((entry) => normToken(entry)).filter(Boolean),
  };
}

function readSeasons(raw) {
  if (raw.seasons == null && raw.season == null) {
    return { known: false, list: [] };
  }
  const source = raw.seasons != null ? raw.seasons : [raw.season];
  const list = [...new Set((Array.isArray(source) ? source : [source]).map((entry) => normSeason(entry)).filter((entry) => SEASONS.includes(entry)))];
  return { known: list.length > 0, list };
}

function readRange(raw) {
  const range = raw.temperature_range_c;
  if (range == null || typeof range !== "object") {
    return { min: null, max: null };
  }
  return {
    min: typeof range.min_c === "number" ? range.min_c : null,
    max: typeof range.max_c === "number" ? range.max_c : null,
  };
}

/**
 * Copy known garment fields. A known taxonomy subcategory fills a missing category,
 * athletic subcategories fill a missing formality, and empty style_tags are derived.
 * Explicit brand/user style_tags replace derived ones.
 */
export function normalizeGarment(raw) {
  let category = normToken(raw.category);
  const subcategory = normToken(raw.subcategory);
  if (!category && subcategory && SUBCATEGORY_CATEGORY[subcategory]) {
    category = SUBCATEGORY_CATEGORY[subcategory];
  }
  const colors = readColors(raw);
  const pattern = normToken(raw.pattern);
  const seasons = readSeasons(raw);
  const range = readRange(raw);
  const explicitStyles = styleList(raw.style_tags);
  const styleTags = explicitStyles.length
    ? explicitStyles
    : deriveStyleTags({ category, subcategory, colors, pattern });

  return {
    id: String(raw.id).trim(),
    category,
    subcategory,
    colors,
    pattern,
    seasons: seasons.list,
    seasonsKnown: seasons.known,
    temperatureMin: range.min,
    temperatureMax: range.max,
    formality: inferFormality(subcategory, raw.formality),
    fit: FITS.includes(normToken(raw.fit)) ? normToken(raw.fit) : null,
    styleTags,
    availability: normAvailability(raw.availability),
    unsuitableConditions: stringList(raw.unsuitable_conditions),
    incompatibleWith: stringList(raw.incompatible_with),
    role: roleFor(category, subcategory),
  };
}
