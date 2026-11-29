# Crashpad logo

- `crashpad-logo.png`: the approved logo, unchanged (1254 × 1254). The blue around the tile is the image's backdrop, not part of the mark.
- `crashpad-logo.svg`: a vector trace of the mark: a dark rounded tile (`#282d33`) with four light corner brackets and a centre diamond (`#eee6db`). It matches the approved image's shapes with an intersection-over-union of 0.987 (light shapes) and 0.982 (tile); the residue is edge anti-aliasing. Because the tile carries its own background, the same drawing is used on light and dark pages.
- `small-size-check.png`: the favicon at 16 and 32 px on light and dark browser tab colours, and the setup page header on its light and dark backgrounds.

The setup page serves the trace as its header mark and `/favicon.svg`, a 64 px PNG as `/favicon.ico`, and the logo with its backdrop at 180 px as the Apple touch icon (`src/service/brand.ts`).
- `setup-header-light.png`, `setup-header-dark.png`: the setup page with the mark in its header.
