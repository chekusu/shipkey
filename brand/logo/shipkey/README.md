# shipkey logo (final)

Final mark: **icon i4** (circle-base infinity key) + **wordmark w2a** (humanist lowercase `shipkey`).

**i1** (the same infinity key, without the circle) is kept as an alternate, for lockups and places where a circular badge is too heavy.

Product name is always lowercase: `shipkey`.

## Concept

shipkey ships secrets safely — between agents, and between environments (dev / stage / prod, machines, CI). The mark is two nodes joined as an infinity loop, with a key passing through: a key in transit, not a padlock.

i4 is that mark cut out of a solid circle, so it holds as a GitHub avatar and a 16px favicon. i1 is the open loop alone.

## Colour

Single ink, no brand palette beyond black and white.

- Ink `#0D0D0D`
- White `#FFFFFF` (for use on dark backgrounds; files named `*-white.*`)

All PNGs are transparent. Do not place the white assets on a light background, or the ink assets on a dark one, without a contrasting field.

## Files

`*.svg` is the vector source (flat paths, no raster embeds, no background rectangle). PNG sizes are on the file name.

| File | What |
| --- | --- |
| `shipkey-icon.svg` | Final icon (i4), ink |
| `shipkey-icon-white.svg` | Final icon, white |
| `shipkey-icon-{2048,1024,512,256,32,16}.png` | Final icon, ink, those pixel sizes. `32` and `16` are favicon cuts |
| `shipkey-icon-white-{2048,1024,512,256,32,16}.png` | Final icon, white |
| `shipkey-icon-alt.svg` | Alternate icon (i1), ink |
| `shipkey-icon-alt-white.svg` | Alternate icon, white |
| `shipkey-icon-alt-{2048,1024,512,256}.png` | Alternate icon, ink |
| `shipkey-icon-alt-white-{2048,1024,512,256}.png` | Alternate icon, white |
| `shipkey-wordmark.svg` | Final wordmark (w2a), ink |
| `shipkey-wordmark-white.svg` | Final wordmark, white |
| `shipkey-wordmark-{2000,1000}.png` | Wordmark, ink, width in px |
| `shipkey-wordmark-white-{2000,1000}.png` | Wordmark, white |
| `shipkey-lockup.svg` | Horizontal lockup: i4 + w2a, ink |
| `shipkey-lockup-white.svg` | Same lockup, white |
| `shipkey-lockup-{2000,1000}.png` | Same lockup, ink, width in px |
| `shipkey-lockup-white-{2000,1000}.png` | Same lockup, white |
| `shipkey-lockup-alt.svg` | Horizontal lockup: i1 + w2a, ink |
| `shipkey-lockup-alt-white.svg` | Alternate lockup, white |
| `shipkey-lockup-alt-{2000,1000}.png` | Alternate lockup, ink |
| `shipkey-lockup-alt-white-{2000,1000}.png` | Alternate lockup, white |

## Usage

- App icon, GitHub avatar, favicon: use **i4** (`shipkey-icon`). It is already a circle; do not put it inside another circle or rounded square that crops the edge.
- Wordmark in a nav or header: `shipkey-wordmark`. Do not restyle or respell the letters.
- Icon beside the name: prefer `shipkey-lockup` (i4 + w2a). Use `shipkey-lockup-alt` when a circular badge next to the type feels too heavy (print, dense docs, a compact header).
- On dark backgrounds use the `*-white` files. Do not invert the PNGs yourself — the cut-outs in i4 are already transparent.
- Clear space: keep at least a quarter of the icon’s height around the mark; do not add a slogan or a second symbol.
- These files are the brand originals. This folder does not change the app, the site, or `public/`.

Maintained by the 设计师 bot. Please don’t edit these by hand; ask for a new revision instead.
