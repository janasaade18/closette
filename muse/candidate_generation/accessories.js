/**
 * Accessories are added after the clothes are ranked.
 *
 * The ranker was trained on outfits without them, so an accessory only ever
 * lowered an outfit's score and never reached the user. Choosing them last
 * keeps the ranking of the clothes as it was, and an outfit can carry a bag, a
 * piece of jewelry and one more accessory.
 */
import { outfitViolations } from "../compatibility_rules/rules.js";
import { itemPreScore } from "../ranking/affinity.js";
import { pairHarmony } from "../ranking/rank.js";
import { ACCESSORY_ROLES } from "../schemas/constants.js";
import { makeOutfit } from "./generate.js";

/** Lets the next outfit in the same answer show a different bag or necklace. */
const ALREADY_SHOWN = 0.6;
/** Nobody wears these to the gym. */
const NOT_FOR_SPORT = new Set(["necklace", "earrings", "belt", "scarf"]);

function harmonyWith(outfit, item) {
  const color = item.colors?.primary;
  const worn = outfit.items.map((piece) => piece.colors?.primary).filter(Boolean);
  if (!color || !worn.length) return 0.55;
  return worn.reduce((sum, other) => sum + pairHarmony(color, other), 0) / worn.length;
}

function best(options, outfit, shown, context, profile, config) {
  const scored = options.map((item) => ({
    item,
    score:
      itemPreScore(item, context, profile, config) +
      harmonyWith(outfit, item) -
      ALREADY_SHOWN * (shown.get(item.id) ?? 0),
  }));
  scored.sort((a, b) => b.score - a.score || a.item.id.localeCompare(b.item.id));
  return scored[0]?.item ?? null;
}

/** `eligible` already passed the item rules (weather, occasion, dislikes). */
export function addAccessories(outfits, eligible, context, profile, config) {
  const sport = context?.occasion === "athletic";
  const byRole = Object.fromEntries(
    ACCESSORY_ROLES.map((role) => [
      role,
      eligible.filter((item) => item.role === role && !(sport && NOT_FOR_SPORT.has(item.subcategory))),
    ]),
  );
  const shown = new Map();
  return outfits.map((outfit) => {
    let dressed = outfit;
    for (const role of ACCESSORY_ROLES) {
      if (dressed.roles[role]) continue; // The shop already filled this place.
      const allowed = byRole[role].filter(
        (item) => outfitViolations({ items: [...dressed.items, item] }, context).length === 0,
      );
      const item = best(allowed, dressed, shown, context, profile, config);
      if (!item) continue;
      const roleMap = Object.fromEntries(dressed.items.map((piece) => [piece.role, piece]));
      const next = makeOutfit({ ...roleMap, [role]: item });
      if (!next) continue;
      shown.set(item.id, (shown.get(item.id) ?? 0) + 1);
      dressed = {
        ...dressed,
        outfitId: next.outfitId,
        items: next.items,
        itemIds: next.itemIds,
        roles: next.roles,
        ...(dressed.item_sources ? { item_sources: { ...dressed.item_sources, [item.id]: "wardrobe" } } : {}),
      };
    }
    return dressed;
  });
}
