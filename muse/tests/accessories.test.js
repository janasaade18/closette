import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MemoryMuseStore, recordFeedback } from "../feedback/store.js";
import { recommend } from "../pipeline.js";
import { roleFor } from "../schemas/constants.js";
import { piece, request } from "./helpers.js";

const accessory = (subcategory, id, primary, extra = {}) => ({
  id,
  category: "accessories",
  subcategory,
  colors: { primary },
  ...extra,
});

function clothes() {
  return [
    piece("top", "t-white", { colors: { primary: "white" } }),
    piece("top", "t-navy", { colors: { primary: "navy" } }),
    piece("top", "t-red", { colors: { primary: "red" } }),
    piece("bottom", "b-navy", { colors: { primary: "navy" } }),
    piece("bottom", "b-black", { colors: { primary: "black" } }),
    piece("shoes", "s-white", { colors: { primary: "white" } }),
    piece("shoes", "s-black", { colors: { primary: "black" } }),
  ];
}

const looks = (wardrobe, extra) => recommend(request(wardrobe, extra)).body.recommendations;

describe("accessories", () => {
  it("gives a bag and jewelry their own place", () => {
    assert.equal(roleFor("accessories", "bag"), "bag");
    assert.equal(roleFor("accessories", "necklace"), "jewelry");
    assert.equal(roleFor("accessories", "earrings"), "jewelry");
    assert.equal(roleFor("accessories", "belt"), "accessory");
    assert.equal(roleFor("accessories", null), "accessory");
    assert.equal(roleFor("tops", "shirt"), "top");
    assert.equal(roleFor("unknown", "necklace"), null);
  });

  it("adds a bag, a piece of jewelry and one more accessory to every outfit", () => {
    const extras = [
      accessory("bag", "bag", "brown"),
      accessory("necklace", "necklace", "grey"),
      accessory("earrings", "earrings", "white"),
      accessory("belt", "belt", "black"),
      accessory("hat", "hat", "navy"),
    ];
    const outfits = looks([...clothes(), ...extras]);
    assert.ok(outfits.length > 1);
    for (const outfit of outfits) {
      assert.equal(outfit.roles.bag, "bag");
      assert.ok(["necklace", "earrings"].includes(outfit.roles.jewelry));
      assert.ok(["belt", "hat"].includes(outfit.roles.accessory));
      assert.equal(new Set(outfit.items).size, 6);
      assert.deepEqual([...outfit.items].sort(), Object.values(outfit.roles).sort());
    }
    assert.notEqual(outfits[0].roles.jewelry, outfits[1].roles.jewelry);
  });

  it("does not change which clothes are recommended or their score", () => {
    const core = (rows) => rows.map(({ roles, score }) => [roles.top, roles.bottom, roles.footwear, score]);
    const plain = looks(clothes());
    const dressed = looks([...clothes(), accessory("bag", "bag", "lime"), accessory("earrings", "earrings", "pink")]);
    assert.deepEqual(core(dressed), core(plain));
    assert.notEqual(dressed[0].outfit_id, plain[0].outfit_id);
  });

  it("picks the accessory whose color suits the outfit", () => {
    const wardrobe = [
      piece("top", "t", { colors: { primary: "red" } }),
      piece("bottom", "b", { colors: { primary: "navy" } }),
      piece("shoes", "s", { colors: { primary: "white" } }),
      accessory("bag", "a-lime", "lime"),
      accessory("bag", "z-black", "black"),
    ];
    const outfits = looks(wardrobe);
    assert.equal(outfits[0].roles.bag, "z-black");
  });

  it("leaves out a scarf in the heat, disliked colors, and jewelry at the gym", () => {
    const hot = looks([...clothes(), accessory("scarf", "scarf", "navy")], { weather: { temperature_c: 29 } });
    assert.ok(hot.length && hot.every((outfit) => !outfit.roles.accessory));
    const disliked = looks([...clothes(), accessory("bag", "bag", "brown")], { profile: { disliked_colors: ["brown"] } });
    assert.ok(disliked.length && disliked.every((outfit) => !outfit.roles.bag));
    const gym = looks(
      [
        piece("top", "gt", { formality: "athletic" }),
        piece("bottom", "gb", { subcategory: "leggings", formality: "athletic" }),
        piece("shoes", "gs", { formality: "athletic" }),
        accessory("earrings", "earrings", "white"),
        accessory("bag", "bag", "black"),
      ],
      { occasion: "athletic" },
    );
    assert.equal(gym[0].roles.jewelry, undefined);
    assert.equal(gym[0].roles.bag, "bag");
  });

  it("suggests a shop bag in an outfit only when the closet has none", () => {
    const shopBag = accessory("bag", "shop-bag", "black", { price: 60, in_stock: true, name: "Bag" });
    const ask = (wardrobe) =>
      recommend(
        request(wardrobe, { limit: 10, marketplace: { enabled: true }, marketplace_products: [shopBag] }),
      ).body.recommendations;
    assert.ok(ask([...clothes(), accessory("bag", "own-bag", "brown")]).every((outfit) => outfit.roles.bag === "own-bag"));
    const filled = ask(clothes());
    assert.ok(filled.length > 1);
    for (const outfit of filled) {
      assert.equal(outfit.roles.bag, "shop-bag");
      assert.deepEqual(outfit.marketplace_items.map((item) => item.product_id), ["shop-bag"]);
      assert.equal(outfit.mixed, true);
    }
    assert.ok(looks(clothes()).every((outfit) => !outfit.roles.bag), "no shop, no shop bag");
  });

  it("keeps the clothes and the weather warning as they were, and stops at two shop accessories", () => {
    const shop = [["bag", "p-bag"], ["earrings", "p-ear"], ["belt", "p-belt"]].map(([type, id]) =>
      accessory(type, id, "black", { price: 40, in_stock: true, name: id }),
    );
    const cold = { weather: { temperature_c: 9 } };
    const plain = recommend(request(clothes(), cold)).body;
    const full = recommend(
      request(clothes(), { ...cold, marketplace: { enabled: true }, marketplace_products: shop }),
    ).body;
    const core = (body) => body.recommendations.map((o) => [o.roles.top, o.roles.bottom, o.roles.footwear, o.score].join());
    assert.deepEqual(core(full), core(plain));
    assert.equal(full.status, plain.status);
    assert.ok(full.recommendations.every((outfit) => outfit.marketplace_items.length === 2));
  });

  it("stores accessories apart so they don't weaken what a like says about the clothes", () => {
    const store = new MemoryMuseStore();
    const wardrobe = [...clothes(), accessory("bag", "bag", "black"), accessory("belt", "belt", "black")];
    const body = recommend(request(wardrobe), { store }).body;
    const shown = body.recommendations[0];
    const saved = store.getRecommendation(body.recommendation_id);
    assert.deepEqual(saved.shown[0].accessory_ids, ["bag", "belt"]);
    const cores = saved.eligible_not_shown.map((outfit) => outfit.garment_ids.join());
    assert.ok(!cores.includes([shown.roles.top, shown.roles.bottom, shown.roles.footwear].join()));
    const reply = recordFeedback(
      { recommendation_id: body.recommendation_id, outfit_id: shown.outfit_id, action: "like" },
      { store },
    );
    assert.equal(reply.statusCode, 200);
    assert.deepEqual(reply.body.feedback.accessory_ids, ["bag", "belt"]);
    assert.ok(reply.body.feedback.garment_ids.includes("bag"));
  });
});
