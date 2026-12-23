/**
 * Daily rotation penalty math (DAILY-2).
 * Pure functions: soft score decay for recently worn/shown tops, dresses,
 * bottoms, and repeated top+bottom pairs. Never bans pieces or overrides rules.
 */
import { round4 } from "../util.js";

export const NEVER_WORN_DAYS = 15;

export const DEFAULT_ROTATION_CONFIG = {
  top: { penalty: 0.3, days: 5 },
  bottom: { penalty: 0.15, days: 3 },
  pair: { penalty: 0.2, days: 7 },
  shownFactor: 0.5,
  maxOutfitPenalty: 0.4,
  preScoreMultiplier: 4,
};

/**
 * Linear decay from full penalty at day 1 to 0 past the window:
 * penalty * (1 - (days_ago - 1) / days); 0 when days_ago > days.
 */
export function fadePenalty(basePenalty, daysAgo, windowDays) {
  if (!(basePenalty > 0) || !(windowDays > 0)) return 0;
  if (typeof daysAgo !== "number" || daysAgo < 1 || daysAgo > windowDays) return 0;
  return basePenalty * (1 - (daysAgo - 1) / windowDays);
}

function roleRule(role, rotationConfig) {
  if (role === "top" || role === "one_piece") return rotationConfig.top ?? null;
  if (role === "bottom") return rotationConfig.bottom ?? null;
  // Shoes, outerwear, and accessories carry no rotation penalty.
  return null;
}

/**
 * Strongest penalty across recent_outfits for a single garment.
 * Shown-only entries (worn=false) are scaled by shownFactor.
 */
export function pieceRotationPenalty(item, recentOutfits, rotationConfig = DEFAULT_ROTATION_CONFIG) {
  if (!item?.id || !Array.isArray(recentOutfits) || !recentOutfits.length) return 0;
  const cfg = rotationConfig ?? DEFAULT_ROTATION_CONFIG;
  const rule = roleRule(item.role, cfg);
  if (!rule || !(rule.penalty > 0)) return 0;
  const shownFactor = cfg.shownFactor ?? 0.5;
  let strongest = 0;
  for (const entry of recentOutfits) {
    if (!entry?.items?.includes(item.id)) continue;
    const faded = fadePenalty(rule.penalty, entry.days_ago, rule.days);
    const effective = entry.worn ? faded : faded * shownFactor;
    if (effective > strongest) strongest = effective;
  }
  return round4(strongest);
}

/**
 * Extra penalty when the same top and bottom appeared together in one recent entry.
 */
export function pairRotationPenalty(topId, bottomId, recentOutfits, rotationConfig = DEFAULT_ROTATION_CONFIG) {
  if (!topId || !bottomId || !Array.isArray(recentOutfits) || !recentOutfits.length) return 0;
  const cfg = rotationConfig ?? DEFAULT_ROTATION_CONFIG;
  const rule = cfg.pair;
  if (!rule || !(rule.penalty > 0)) return 0;
  const shownFactor = cfg.shownFactor ?? 0.5;
  let strongest = 0;
  for (const entry of recentOutfits) {
    if (!entry?.items?.includes(topId) || !entry.items.includes(bottomId)) continue;
    const faded = fadePenalty(rule.penalty, entry.days_ago, rule.days);
    const effective = entry.worn ? faded : faded * shownFactor;
    if (effective > strongest) strongest = effective;
  }
  return round4(strongest);
}

/**
 * Total outfit rotation penalty: top/dress + bottom + repeated pair,
 * capped at maxOutfitPenalty.
 */
export function outfitRotationPenalty(outfit, recentOutfits, rotationConfig = DEFAULT_ROTATION_CONFIG) {
  if (!outfit?.items?.length || !Array.isArray(recentOutfits) || !recentOutfits.length) return 0;
  const cfg = rotationConfig ?? DEFAULT_ROTATION_CONFIG;
  const cap = cfg.maxOutfitPenalty ?? 0.4;
  if (!(cap > 0)) return 0;
  const topOrDress = outfit.items.find((item) => item.role === "top" || item.role === "one_piece");
  const bottom = outfit.items.find((item) => item.role === "bottom");
  const topPenalty = topOrDress ? pieceRotationPenalty(topOrDress, recentOutfits, cfg) : 0;
  const bottomPenalty = bottom ? pieceRotationPenalty(bottom, recentOutfits, cfg) : 0;
  const pairPenalty =
    topOrDress && topOrDress.role === "top" && bottom
      ? pairRotationPenalty(topOrDress.id, bottom.id, recentOutfits, cfg)
      : 0;
  return round4(Math.min(cap, topPenalty + bottomPenalty + pairPenalty));
}

/**
 * Days since this item was last worn (minimum days_ago across worn=true entries).
 * Never-worn counts as 15 (NEVER_WORN_DAYS).
 */
export function itemDaysSinceWorn(itemId, recentOutfits) {
  if (!itemId || !Array.isArray(recentOutfits) || !recentOutfits.length) return NEVER_WORN_DAYS;
  let minDays = NEVER_WORN_DAYS;
  for (const entry of recentOutfits) {
    if (!entry?.worn || !entry.items?.includes(itemId)) continue;
    if (typeof entry.days_ago === "number" && entry.days_ago < minDays) {
      minDays = entry.days_ago;
    }
  }
  return minDays;
}

/**
 * Minimum days-since-worn across the outfit's items (larger = fresher).
 */
export function outfitDaysSinceWorn(outfit, recentOutfits) {
  if (!outfit?.items?.length || !Array.isArray(recentOutfits) || !recentOutfits.length) {
    return NEVER_WORN_DAYS;
  }
  let minDays = NEVER_WORN_DAYS;
  for (const item of outfit.items) {
    const days = itemDaysSinceWorn(item.id, recentOutfits);
    if (days < minDays) minDays = days;
  }
  return minDays;
}
