# Module: map-utils

Pure geometry helpers for the SkyRoute world-map SVG visualization. No React, no side effects, no module-level data imports.

## Exports

| Function | Signature | Purpose |
|---|---|---|
| `project` | `(lon, lat, W, H)` | Mercator projection → `[x, y]` pixel coords |
| `aptPx` | `(code, airports, W, H)` | Airport code → `[x, y]` or `null` if unknown |
| `arcCtrl` | `(from, to, airports, south?)` | Control point for a quadratic Bézier arc between two airports |
| `qpt` | `(p0, ctrl, p1, t)` | Point on a quadratic Bézier at parameter `t ∈ [0,1]` |
| `arcPath` | `(from, to, airports)` | SVG `d` string for the full arc between two airports |
| `getRouteHubs` | `(itineraries, airports)` | Unique airport codes appearing in a result set |

## Constraints

- **No data imports**: `airports` is always passed as a parameter — never imported from a file.
- **W and H always explicit**: canvas pixel dimensions are passed to every function that needs them, never read from globals.
- **Pure functions**: no module-level state, no side effects, deterministic output.
- **Null-safe**: `aptPx` returns `null` for unknown airport codes. Callers (`arcCtrl`, `arcPath`) must guard against null before rendering.

## Key Invariant

`aptPx("UNKNOWN", airports, W, H)` → `null`. Any function that calls `aptPx` must check for null before using the result.
