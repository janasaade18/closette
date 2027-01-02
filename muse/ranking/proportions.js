// Points out of 1. Small, so proportions decide between good outfits and never
// take one away.
const BALANCED = 0.03;
const HEAVY = -0.08;
const NO_ROOM = -0.08;

/**
 * How the cuts in an outfit sit together: the points to add to its score, and
 * the signals behind them. Regular, and a piece nobody gave a fit, change nothing.
 */
export function proportionPoints(outfit, context, profile) {
  const find = (role) => outfit.items?.find((item) => item.role === role)?.fit ?? null;
  const top = find("top");
  const bottom = find("bottom");
  const under = top ?? find("one_piece");
  let points = 0;
  const signals = [];

  if (top === "oversized" && bottom === "oversized") {
    // A look of its own for people who like streetwear, unless it has to be smart.
    const streetwear = profile?.preferredStyles?.includes("streetwear");
    const smart = context?.occasion === "work" || context?.occasion === "formal";
    if (!streetwear || smart) {
      points += HEAVY;
      signals.push("heavy_proportions");
    }
  } else if ((top === "oversized" && bottom === "fitted") || (top === "fitted" && bottom === "oversized")) {
    points += BALANCED;
    signals.push("balanced_proportions");
  }

  // A loose sleeve doesn't go into a narrow one.
  if (under === "oversized" && find("outerwear") === "fitted") {
    points += NO_ROOM;
    signals.push("no_room_under_layer");
  }

  return { points, signals };
}
