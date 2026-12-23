import { KNOWN_OCCASIONS, listsColor } from "../schemas/constants.js";
import { DEFAULT_ROTATION_CONFIG, pieceRotationPenalty } from "./rotation.js";
/** Soft formality affinity. Hard rejects live in compatibility_rules, not here. */
export const FORMALITY_RANK = {
  casual: { casual: 1, "smart-casual": 0.75, work: 0.35, formal: 0.1, athletic: 0.7 },
  "smart-casual": { casual: 0.6, "smart-casual": 1, work: 0.75, formal: 0.55, athletic: 0.2 },
  work: { casual: 0.35, "smart-casual": 0.8, work: 1, formal: 0.7, athletic: 0.15 },
  formal: { casual: 0.05, "smart-casual": 0.55, work: 0.65, formal: 1, athletic: 0 },
  athletic: { athletic: 1, casual: 0.6, "smart-casual": 0.15, work: 0.05, formal: 0 },
};

export function formalityAffinity(occasion, formality) {
  const row = FORMALITY_RANK[occasion];
  if (!row || formality == null || row[formality] == null) return null;
  return row[formality];
}

/**
 * Fallback occasions ordered by FORMALITY_RANK affinity to the asked occasion
 * (excluding zero-affinity opposites like formal <-> athletic).
 */
export function occasionFallbackOrder(occasion) {
  const row = FORMALITY_RANK[occasion];
  if (!row) return [];
  return KNOWN_OCCASIONS
    .filter((candidate) => candidate !== occasion && (row[candidate] ?? 0) > 0)
    .sort((a, b) => (row[b] ?? 0) - (row[a] ?? 0));
}

export function itemPreScore(item, context, profile, config = null) {
  let score = 0;
  const affinity = formalityAffinity(context.occasion, item.formality);
  if (affinity != null) score += affinity;
  if (
    profile?.preferredStyles?.length &&
    item.styleTags?.some((tag) => profile.preferredStyles.includes(tag))
  ) {
    score += 1;
  }
  if (item.subcategory && profile.preferredGarmentTypes.includes(item.subcategory)) score += 1;
  if (item.category && profile.preferredGarmentTypes.includes(item.category)) score += 0.5;
  if (listsColor(profile.favoriteColors, item.colors.primary)) score += 1;
  const temp = context.weather?.temperature_c;
  if (typeof temp === "number" && (item.temperatureMin != null || item.temperatureMax != null)) {
    const fits =
      (item.temperatureMin == null || temp >= item.temperatureMin) &&
      (item.temperatureMax == null || temp <= item.temperatureMax);
    if (fits) score += 1;
  }
  const rotationConfig = config?.rotation ?? DEFAULT_ROTATION_CONFIG;
  const penalty = pieceRotationPenalty(item, context?.recentOutfits, rotationConfig);
  if (penalty > 0) {
    score -= penalty * (rotationConfig.preScoreMultiplier ?? 4);
  }
  return score;
}
