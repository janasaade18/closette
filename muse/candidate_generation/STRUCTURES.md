# Outfit structures in v1

Required structures:

- `top` + `bottom` + `footwear`
- `one-piece` + `footwear`

Optional, and only when an eligible item exists:

- One outer layer, from at most `outerwear_beam` items (default 2). Added when the temperature is under 18°C, or when the season is fall or winter and no temperature was sent. Temperature wins when both are present, so a warm winter day does not force a coat. A formal or work occasion can also add outerwear whose formality is formal, work, or smart-casual, which covers a blazer on a mild day. A casual jacket is not added just because the occasion is casual.
- Up to three accessories, one per place: a `bag`, a piece of `jewelry` (necklace or earrings), and one other `accessory` (hat, scarf, belt, gloves). They are added in `accessories.js` after the clothes are ranked and chosen, so they never change which clothes are recommended. Each place takes the eligible item that fits the occasion, the profile and the outfit's colors best, and prefers one that an earlier outfit in the same answer does not show. With the shop on, an empty place takes a shop product instead, at most two per outfit. Necklaces, earrings, belts and scarves are left out of athletic outfits.

Pre-score is used only to trim a large wardrobe. It adds formality affinity, preferred type, favorite primary color, and an in-range temperature. Ties break by garment id. If the full set of base outfits is at most `max_candidates` (240), every eligible piece is used. Above that, each required slot keeps `slot_beam` items (8), and the expanded list stops at 240.

An item with no role after the category rules never enters a slot. Muse returns fewer outfits when a required slot is empty.
