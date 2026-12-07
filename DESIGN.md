# Design

The dashboard (`src/ui.html`) is an **observing notebook**: one sheet of paper, written in ink, with
the restock moment as its only colour. Light is the notebook by day; dark is the same notebook at
night, not a different theme.

## Tokens

| Token         | Light                    | Dark                      | Use                                           |
| ------------- | ------------------------ | ------------------------- | --------------------------------------------- |
| `--paper`     | `#F4EEDF`                | `#131824`                 | page                                          |
| `--ink`       | `#1F2A4A` (12.2:1)       | `#E9E2CF` (13.7:1)        | text, rules, primary buttons                  |
| `--ink-2`     | `#45507A` (6.8:1)        | `#BDC0CC`                 | secondary text, labels                        |
| `--ink-3`     | `#5A6280` (5.2:1)        | `#9AA1B6` (6.9:1)         | help, slugs, timestamps; also placeholder     |
| `--margin`    | `rgba(166,61,47,.30)`    | `rgba(229,143,127,.30)`   | the red margin rule                           |
| `--red`       | `#9E3426` (6.1:1)        | `#E58F7F` (7.2:1)         | entry numbers, problems, errors               |
| `--gold`      | `#7A5511` (5.8:1)        | `#D9AE5C` (8.6:1)         | gold _text_ (stock figure, countdown)         |
| `--gold-mark` | `#B8862B`                | `#D9AE5C`                 | gold _marks_ (star, hold line, wash)          |
| `--gold-fill` | `#CFA04A`, ink text 5.9:1 | `#D9AE5C`, paper text 8.6:1 | "Open product" on an alerted entry         |

Secondary inks are tints of the ink hue, never grey. Every pair above is ≥ 4.5:1 on paper and on
the gold wash. **Gold is used only for restock and hold states**: the alerted entry, its star,
track, countdown and "Open product", alert lines in Activity, and the dot on the Log tab.

## Type

- **Cormorant Garamond**: the wordmark (600, `letter-spacing: .14em`), product names, and the
  italic handwritten notes (_Held in your cart_, _observing log_, day headings, empty states).
- **IBM Plex Sans**: interface text, labels, buttons.
- **IBM Plex Mono**, tabular numerals: times, countdowns, stock figures, slugs, setting values,
  source markers (`env` / `dashboard` / `not set`).

All three come from one Google Fonts link (the CSP allows only fonts.googleapis.com and
fonts.gstatic.com).

## Composition

- One centred sheet (max 1100 px) with the red margin rule 80 px from its left edge; writing starts
  at 104 px. Entry numbers and Activity timestamps sit in the margin. On phones the rule moves to
  30 px.
- Masthead: wordmark + _observing log_, "last look · next look", tabs (Log / Channels / Shop /
  Activity; `role=tablist`, arrow keys, Home/End, `#hash` deep links), Look now, the theme toggle,
  Lock. A 2 px ink rule runs across the full page under it.
- Problems are plain red-ink notes under the masthead, each linking to the tab that fixes it. A
  red dot on a tab marks it as needing attention; a gold dot on Log marks a restock.
- No cards, no modals. Settings are ledgers: rows separated by hairlines, fields expanding inline,
  inputs underlined only. The catalog picker opens inline under Products.

## Signature: the observation track

Each Log entry has a hairline with one tick per check (spaced by `intervalSeconds` back from
`checkedAt`) and a heavier "now" tick. When a product is alerted, a gold four-point star marks
`alertedAt`, and a gold line with a wash runs to a dashed tick at `hold.until`. The API has no
per-check history, so the track is reconstructed from those fields and scaled to fit; ticks thin
out when there would be more than about 48.

## Ballpoint constellations

A fixed, `aria-hidden` layer behind every page: Ursa Major, Cassiopeia, Orion, Lyra, Cygnus and
Corona Borealis, projected from real RA/Dec. The strokes are authored with lift-off gaps, slight
bows and occasional retraced passes. Stars are small scribbled dots; the brightest are circled. A
`feTurbulence` + `feDisplacementMap` filter adds wobble, and a fine noise mask adds ink skips. The
labels are in Cormorant italic.

Ballpoint blue `#1838C4` at 19% opacity in light; `#B9C6F2` at 12% in dark. Two figures are
hidden on phones. There is no animation. The generator lives outside the repo; the paths are
inline, about 9 KB.

## Theme

`prefers-color-scheme` by default. The masthead toggle cycles system → light → dark and persists in
`localStorage["stargazer-theme"]`. An inline script in `<head>` applies the theme before first paint.
Selection, caret, scrollbars, focus rings and `<select>` options are themed from the palette.
