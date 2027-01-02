# Garment taxonomy v3

`taxonomy.json` is the versioned source. Every subcategory id belongs to one category. Ids are kebab-case and are the values the API returns. Display names live in `labels.<id>.name`.

A category is never used as a subcategory. `tops` is a category. `t-shirt` is a subcategory.

## Categories

| id | subcategories |
| --- | --- |
| tops | t-shirt, shirt, polo, blouse, sweater, hoodie, tank-top, sweatshirt |
| bottoms | jeans, trousers, chinos, shorts, skirt, leggings |
| one-piece | dress, jumpsuit, romper |
| outerwear | jacket, coat, blazer, trench-coat, raincoat |
| footwear | sneakers, boots, sandals, formal-shoes, flats, heels |
| accessories | hat, scarf, belt, bag, gloves, necklace, earrings, other-accessories |

Each label has a one-sentence definition and a FashionCLIP prompt in `taxonomy.json`.

`supervision` says how the label can be trained:

- `direct` — a public dataset class maps cleanly onto this id
- `weak` — the source class is broader than this id, so the crop is kept but marked `label_quality=weak`
- `zero-shot` — no honest mapping. FashionCLIP covers it until Closette has its own labels

## Ambiguous cases

**Shirt vs blouse.** A shirt is a structured button-up with a collar. A blouse is a softer or dressier top. Fashionpedia's `shirt, blouse` class is not mapped.

**T-shirt vs polo vs tank top.** A polo has a collar and a placket. A tank top has no sleeves. A t-shirt has sleeves and no collar. DeepFashion2's short-sleeve top mixes these, so that row is weak and lands on `t-shirt` only as a noisy prior.

**Sweater vs sweatshirt vs hoodie.** A sweater is knit. A sweatshirt is fleece or French terry without a hood. A hoodie has a hood. Fashionpedia's combined top class is not mapped, so those three are not collapsed into `t-shirt`.

**Jeans vs trousers vs chinos.** Jeans are denim. Chinos are cotton twill. Trousers are other full-length pants. DeepFashion2 `trousers` and Fashionpedia `pants` mix all three, so they are weak and are not stored as jeans.

**Jacket vs coat vs blazer vs trench vs raincoat.** A jacket ends around the hip. A coat is longer. A blazer is tailored. A trench coat is belted with a storm flap. A raincoat is a waterproof shell that is not a trench.

**Dress vs jumpsuit vs romper.** A dress has a skirt. A jumpsuit has long pants. A romper has shorts. Romper has no clean public-dataset class, so it stays zero-shot.

**Dress vs skirt.** A dress has a bodice. A skirt starts at the waist. A skirt crop that cuts off the waist often looks like a dress. The pipeline rescored the full photo when those scores conflict, and asks for review when dress and skirt stay within 0.08.

**Footwear.** A label that only says "shoe" is skipped. It is not stored as sneakers. A boot covers the ankle. Sandals are open. Heels have a raised heel. Flats do not.

**Vest and cardigan.** DeepFashion2 vest, Fashionpedia vest, and Fashionpedia cardigan are skipped. They are not forced into tank-top or sweater.

**Jewelry.** Necklaces and earrings are the only jewelry types. A watch or bracelet is `other-accessories`. Rings are not detected: `not_supported` in `taxonomy.json` holds a prompt for them that is compared with the labels but never returned, so a ring comes back `unclear` with reason `not_supported` instead of being called earrings. Necklace and earrings ask for review when their scores stay within 0.08.

**Items lying alone.** SegFormer has no jewelry label and can miss a bag, belt, or hat nobody is wearing. When it finds nothing, `inference/plain_item.py` looks for one item on a plain background. On a busy background the whole photo is classified instead, and the answer is at most `review`. Only accessories and footwear are accepted that way.

**Hat vs hood.** A hood sewn onto a hoodie is part of the hoodie, not a hat.

**Not clothing.** The label scores only compare garments with each other, so they can be high on anything: a packet of biscuits was "sandals", over 60%. A limit on that score doesn't help. At 80% it would refuse 28% of real clothes and still accept 7% of random objects.

So every photo is also compared with about 90 everyday things, grouped under `not_clothing` in `taxonomy.json`. The share of the score they take decides, whatever the best label scores. A photo is refused with reason `not_clothing` when that share is:

- 0.6 or more on both the crop and the whole photo (0.5 when SegFormer saw no clothes), or
- 0.8 or more on the whole photo alone, unless a person is in it. Someone at the beach is mostly beach.

A faint SegFormer smear with a best label under 0.50 is refused too, as before.

Measured with the real FashionCLIP and SegFormer weights:

| Photos | Accepted before | Accepted now |
| --- | --- | --- |
| Groceries (56, GroceryStoreDataset) | 27 | 0 |
| Random things (140, imagenet-sample-images) | 63 | 3 |
| Clothes by phone (125, clothing-dataset-small) | 125 | 125 |
| Closet test set (33) | 32 | 32 |

FashionCLIP alone, without the box, refuses none of 400 earrings and necklaces and 0.1% of 713 clothing photos.

The list must stay general. With every food and shop description taken out, groceries were still refused 99% of the time, so don't add a line for each photo that gets through. Leave out things made of cloth, and things that look like a garment or a bag: a pillow, a towel, a suitcase, a statue in a dress. They make the check refuse real pieces.

The abstention list in `labels.*.ambiguous_with` is symmetric. When the top two scores are one of these pairs and are within 0.08, the API returns `review` instead of `success`.
