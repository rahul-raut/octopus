# Module: Auth

## Responsibility
Issues and validates JWT session tokens for authenticated users. Handles login, token refresh, and logout.

## Key Dependencies
- **jsonwebtoken** — signs and verifies JWTs. Any vulnerability here directly compromises session security for all 2M users. Algorithm confusion attacks and weak secret handling are the primary concerns.

## Token Design
- Algorithm: RS256 (asymmetric — private key signs, public key verifies)
- Payload: `{ userId, email, role, iat, exp }`
- Expiry: 1 hour access token, 30 day refresh token
- Refresh tokens stored in Redis with revocation support

## Security Notes
- `algorithm` is hardcoded to `RS256` in verify call — not taken from token header (prevents algorithm confusion)
- Private key loaded from env var `JWT_PRIVATE_KEY`, never committed
- `jsonwebtoken` < 9.0.0 has known vulnerabilities — version must be >= 9.0.0

## Failure Modes
- Compromised `jsonwebtoken` version → token forgery possible → full auth bypass
- Algorithm confusion attack → attacker signs token with public key using HS256 if algorithm not pinned
- Token replay after logout → mitigated by Redis blacklist on logout
