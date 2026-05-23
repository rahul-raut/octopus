# Module: App (SkyRoute UI)

## Responsibility
Main React component for the SkyRoute flight booking UI. Handles search, results, world map visualisation, and the Rufus AI advisor panel.

## Important: No Separate Modules Beyond What Is Listed
Do NOT import from files not listed in `repo-structure.md`. There is no `Cart.js`, no `utils.js`, no `helpers.js`. Fare selection is handled inline in App.jsx.

## Key Imports in App.jsx — DO NOT REMOVE ANY OF THESE
- `Navigation` from `./Navigation` — top nav bar (file exists at skyroute-ui/src/Navigation.jsx)
- `HomePage` from `./components/HomePage`
- `ResultsPage` from `./components/ResultsPage`
- `AppStyles` from `./components/AppStyles`
- `{ project, aptPx, arcCtrl, qpt, arcPath, getRouteHubs }` from `./map-utils` — geometry helpers for the world map (file exists at skyroute-ui/src/map-utils.js)
- `{ formatPrice }` from `./price-utils` — price formatting. Use this everywhere money is displayed. There is no `fmt` function anymore — it has been fully removed.

## Inline Components (defined in App.jsx, passed as props to child components)
- `FlightCard` — renders a single flight result card. Props: flight, isHov, isSel, onHover, onSelect, isRT, idx. **No airports prop.**
- `ChatFlightCard` — compact flight card for the advisor chat panel. Props: flight, isRT, onSelect. **No airports prop.**
- `WorldMap` — SVG world map with arcs. Uses AIRPORTS lookup internally.
- `Arc`, `ScanLayer` — sub-components of WorldMap. Not used directly outside WorldMap.
- `RufusAdvisor`, `FilterBar`, `ModelSwitcher`, `TopBar`, `MobileResults` — other inline components passed as props.

## Module-level Constants (defined in App.jsx — do NOT remove, other components use them)
- Color constants: `AMBER`, `BLUE`, `VIOLET`, `GREEN`, `ORANGE`, `RED`
- Route color aliases: `OUTBOUND_COLOR = AMBER`, `INBOUND_COLOR = GREEN`
- `AIRPORTS` — lookup object mapping IATA codes to lat/lon. Used by WorldMap/Arc/ScanLayer only — NOT by FlightCard or ChatFlightCard.
- `W = 1000`, `H = 500` — map canvas dimensions. Used by WorldMap only.

## Business Rules
- `formatPrice` must use `Intl.NumberFormat` with `style: "currency"` — no raw float arithmetic, no hardcoded `$` symbol
- Round only at display time, never during calculation
