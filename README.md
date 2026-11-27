[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/ehsanef/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/ehsanef/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

# png-squeeze — smallest lossless PNG for screenshots

A fast, deterministic PNG optimizer for 1280×720 screenshots, built for
make.fun's ["Squeeze screenshots into the smallest PNG, 27 November 2026"](https://make.fun/bounty/png-squeeze-01-run-20261127)
bounty ($100 in USDC).

`main.ts` (Node 22, built-ins only) reads each `/input/<id>/image.png`,
re-encodes it losslessly, and writes `/output/<id>/image.png`:

- **Colour-form reduction** — palette (≤256 colours), grey / grey+alpha,
  RGB when fully opaque, RGBA otherwise; a single transparent colour can be
  keyed with `tRNS` instead of an alpha channel.
- **Per-row filter choice** — all five PNG filters tried per row, picked by
  minimum-absolute-sum, fewest distinct byte pairs, and brute force (each
  filter actually compressed against the preceding 32 KiB).
- **Screening** — candidates ranked by a fast deflate, the best few
  re-ranked at level 6, the winner written at level 9 (default and filtered
  strategies, smaller kept).

Practice set (kit): **697,622 / 1,000,000**, all 8 instances exact, ~18 s
for the set (house baseline fixed-Paeth scores 420,399). A freshly drawn
set scored 689,712. Two runs produce byte-identical output.

## Run locally

```sh
mkdir -p out
MAKEFUN_INPUT_DIR=path/to/input MAKEFUN_OUTPUT_DIR=out node main.ts
```
