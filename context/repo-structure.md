# SkyRoute Repository Structure

**Last updated:** 2026-05-15

This file is the authoritative map of every source file in the SkyRoute project.
Before importing, referencing, or creating any file, consult this document.
Do NOT invent file paths that are not listed here.

---

## Root
```
skyroute/
├── Jenkinsfile              # CI pipeline (vitest)
├── Jenkinsfile.cd           # CD pipeline (deploy to AWS)
├── package.json             # root scripts: start (mock server), dev (ui)
├── readme.md
├── Navigation.jsx           # ⚠ root-level copy — canonical is skyroute-ui/src/Navigation.jsx
└── Navigation.test.jsx      # ⚠ root-level copy — tests for Navigation
```

## skyroute-server/
```
skyroute-server/
└── mock-flight-server.js    # Express mock GDS — runs on port 3001
                             # Exposes: GET /api/airports, GET /api/flights, GET /health
```

## skyroute-ui/src/  ← all UI source lives here
```
skyroute-ui/src/
├── main.jsx                 # React entry point
├── App.jsx                  # Main component — search, results, world map, Rufus advisor
│                            #   Key inline functions: formatPrice(amount, currency)
│                            #   Key inline components: ModelSwitcher, Arc, WorldMap,
│                            #     ScanLayer, FlightCard, ChatFlightCard, RufusAdvisor,
│                            #     FilterBar, TopBar, MobileResults
├── Navigation.jsx           # Top navigation bar — imported by App.jsx as ./Navigation
├── map-utils.js             # Pure geometry helpers for SVG world map
│                            #   Exports: project(lon,lat), aptPx(code,airports),
│                            #     arcCtrl(from,to,airports,south), qpt(...), arcPath(...),
│                            #     getRouteHubs(from,to,flights,airports)
├── map-utils.test.js        # Tests for map-utils.js (plain JS, no JSX)
├── test-setup.js            # Vitest global setup
├── App.test.jsx             # Tests for App.jsx (JSX — must be .test.jsx)
├── App.octopus.test.jsx     # Octopus-generated tests
├── assets/
│   ├── hero.png
│   ├── react.svg
│   └── vite.svg
├── FlightCard.jsx
├── WorldMap.jsx
├── FlightDetailPanel.jsx
└── components/
    ├── AppStyles.jsx        # Global CSS-in-JS styles — imported by App.jsx
    ├── HomePage.jsx         # Home/search page — receives WorldMap, ModelSwitcher as props
    ├── HomePage.test.jsx    # Tests for HomePage (JSX)
    └── ResultsPage.jsx      # Results page — receives WorldMap, FilterBar, FlightCard,
                             #   RufusAdvisor, ModelSwitcher, TopBar, MobileResults as props
```

## infrastructure/
```
infrastructure/
├── deploy.js                # AWS CDK/SDK deployment script
├── lambda-handler.js        # Lambda entry for serverless hosting
└── package.json
```

---

## Rules for the Pipeline

1. **Do NOT import from files not listed above.** There is no `Cart.js`, `utils.js`, `helpers.js`, `price-utils.js`, or any other file unless it appears in this list.
2. **Navigation.jsx is at `./Navigation`** (relative to App.jsx in src/) — not `./components/Navigation`.
3. **map-utils.js is at `./map-utils`** — all geometry functions live here, not inline in App.jsx.
4. **Components passed as props** — `ModelSwitcher`, `WorldMap`, `FilterBar`, `FlightCard`, `RufusAdvisor`, `TopBar`, `MobileResults` are defined in App.jsx and passed as props to child components. They are NOT dead code even if you don't see `<ComponentName />` directly in App.jsx's JSX.
5. **Test file extensions** — any test file containing JSX must be `.test.jsx`. Plain JS tests use `.test.js`.
6. **When a new file is extracted by the pipeline**, this document must be updated to include it.
