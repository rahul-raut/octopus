# Module: Flight Search

## Responsibility
Queries GDS APIs (Amadeus, Sabre) for live fare availability and returns ranked results to the frontend.

## Key Dependencies
- **axios** — HTTP client for all GDS API calls. Version pinned; any CVE here is critical because axios touches live external APIs on every search.
- **lodash** — Used for result de-duplication and sorting (`_.uniqBy`, `_.orderBy`). Prototype pollution in lodash can corrupt fare ranking logic.

## Critical Paths
- `GET /api/search` → `gdsClient.search()` → parallel axios calls to Amadeus + Sabre → merge + rank → return
- Timeout: 8s per GDS call; fallback to cached results if both fail
- Rate limit: 100 req/min per GDS API key

## Security Notes
- GDS API keys in env vars, never in source
- All GDS responses validated against schema before merge (prevents response injection)
- axios redirect-following disabled — open redirect via 3xx would leak GDS keys in headers

## Failure Modes
- GDS timeout → stale cache response (fares may be expired)
- axios CVE → potential SSRF or header injection on outbound GDS calls
- lodash CVE → prototype pollution could corrupt the fare object before display
