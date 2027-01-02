import assert from "node:assert/strict";
import { test } from "node:test";

import { recommend } from "../pipeline.js";
import { proportionPoints } from "../ranking/proportions.js";
import { normalizeGarment } from "../schemas/garment.js";
import { piece, request } from "./helpers.js";

const outfit = (fits) => ({
  items: Object.entries(fits).map(([role, fit]) => ({ id: role, role, fit })),
});
const points = (fits, context = { occasion: "casual" }, styles = []) =>
  proportionPoints(outfit(fits), context, { preferredStyles: styles }).points;

test("one loose piece with one fitted piece gains points, either way round", () => {
  assert.ok(points({ top: "oversized", bottom: "fitted" }) > 0);
  assert.ok(points({ top: "fitted", bottom: "oversized" }) > 0);
});

test("regular pieces and pieces without a fit change nothing", () => {
  assert.equal(points({ top: "regular", bottom: "regular" }), 0);
  assert.equal(points({ top: "oversized", bottom: "regular" }), 0);
  assert.equal(points({ top: null, bottom: null, outerwear: null }), 0);
  assert.equal(points({ one_piece: "oversized" }), 0);
});

test("loose on loose loses points, except for streetwear outside work", () => {
  const both = { top: "oversized", bottom: "oversized" };
  assert.ok(points(both) < 0);
  assert.equal(points(both, { occasion: "casual" }, ["streetwear"]), 0);
  assert.ok(points(both, { occasion: "work" }, ["streetwear"]) < 0);
});

test("a fitted jacket doesn't go over a loose top or dress", () => {
  assert.ok(points({ top: "oversized", bottom: "regular", outerwear: "fitted" }) < 0);
  assert.ok(points({ one_piece: "oversized", outerwear: "fitted" }) < 0);
  assert.equal(points({ top: "fitted", bottom: "regular", outerwear: "fitted" }), 0);
});

test("a fit Muse doesn't know counts as none", () => {
  assert.equal(normalizeGarment(piece("top", "a", { fit: "Oversized" })).fit, "oversized");
  assert.equal(normalizeGarment(piece("top", "a", { fit: "baggy" })).fit, null);
  assert.equal(normalizeGarment(piece("top", "a")).fit, null);
});

const wardrobe = (bottoms) => [
  piece("top", "tee", { fit: "oversized" }),
  ...bottoms,
  piece("shoes", "shoes"),
];

test("with everything else equal, the balanced outfit comes first", () => {
  const body = recommend(
    request(
      wardrobe([piece("bottom", "a-wide", { fit: "oversized" }), piece("bottom", "b-slim", { fit: "fitted" })]),
      { weather: { temperature_c: 22 }, limit: 2 },
    ),
  ).body;
  assert.deepEqual(body.recommendations.map((outfit) => outfit.roles.bottom), ["b-slim", "a-wide"]);
  assert.ok(body.recommendations[0].signals_used.includes("balanced_proportions"));
});

test("a closet with only loose pieces still gets an outfit", () => {
  const body = recommend(
    request(wardrobe([piece("bottom", "wide", { fit: "oversized" })]), { weather: { temperature_c: 22 } }),
  ).body;
  assert.equal(body.recommendations.length, 1);
});
