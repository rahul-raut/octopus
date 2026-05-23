// Pre-scripted LLM responses for demo rehearsal (MOCK_LLM=true).
// Keyed by skill name — must match the JSON/text format each skill's real output produces.

export const MOCK_RESPONSES = {
  'vulnerability-analyst': JSON.stringify([
    { package: 'lodash',       action: 'patch',         targetVersion: '4.17.21', reason: 'Prototype pollution CVE-2021-23337 — exploitable via merge in booking flow',         riskIfUnpatched: 'Attacker could pollute Object prototype via lodash merge',              moduleContext: 'payment-processing — lodash used for deep merges' },
    { package: 'axios',        action: 'patch',         targetVersion: '1.6.0',   reason: 'SSRF via redirect CVE-2023-45857 — GDS API calls route through axios',              riskIfUnpatched: 'Attacker could redirect outbound GDS requests to internal infra',       moduleContext: 'flight-search — all GDS calls route through axios' },
    { package: 'semver',       action: 'patch',         targetVersion: '7.5.4',   reason: 'ReDoS CVE-2022-25883 — semver used in version checks',                             riskIfUnpatched: 'Denial of service via crafted version string',                         moduleContext: 'dependency tooling' },
    { package: 'express',      action: 'skip',          targetVersion: null,      reason: 'No critical CVEs in current version, core framework',                              riskIfUnpatched: 'n/a',                                                                  moduleContext: 'api-gateway' },
    { package: 'jsonwebtoken', action: 'manual-review', targetVersion: null,      reason: 'Algorithm confusion CVE-2022-23529 — requires code changes beyond version bump',   riskIfUnpatched: 'JWT forgery possible if algorithm not enforced',                       moduleContext: 'auth — all session tokens' },
  ]),

  'code-refactorer': `// Refactored cart.js
export function calculateTotal(items) {
  if (!items || items.length === 0) return 0;
  return items.reduce((sum, item) => sum + (item.price ?? 0) * (item.qty ?? 1), 0);
}

export function applyDiscount(total, discountPct) {
  if (discountPct < 0 || discountPct > 100) throw new Error('Invalid discount percentage');
  return total * (1 - discountPct / 100);
}`,

  'code-reviewer': JSON.stringify({
    approved: true,
    comments: [
      'Edge case handled: empty array returns 0 instead of throwing',
      'Discount validation prevents negative totals',
    ],
    suggestions: [
      'Consider adding JSDoc for public API surface',
    ],
  }),

  'test-writer': `import { calculateTotal, applyDiscount } from './cart.js';

describe('cart', () => {
  describe('calculateTotal', () => {
    it('returns 0 for empty cart', () => expect(calculateTotal([])).toBe(0));
    it('returns 0 for null', () => expect(calculateTotal(null)).toBe(0));
    it('sums items correctly', () => {
      expect(calculateTotal([{ price: 10, qty: 2 }, { price: 5, qty: 1 }])).toBe(25);
    });
  });

  describe('applyDiscount', () => {
    it('applies 20% discount', () => expect(applyDiscount(100, 20)).toBe(80));
    it('throws on invalid discount', () => {
      expect(() => applyDiscount(100, -5)).toThrow();
    });
  });
});`,

  'release-notes-writer': `## v1.0.1 — Security Patch

### Fixed
- **lodash** upgraded 4.17.15 → 4.17.21 (CVE-2021-23337 prototype pollution)
- **axios** upgraded 0.21.1 → 1.6.0 (CVE-2023-45857 SSRF via redirect)

### Reviewed (no action)
- **debug** 2.6.9 — dev-only, no production exposure confirmed
- **express** 4.18.2 — no critical CVEs in current version`,

  'test-evaluator': JSON.stringify({
    score: 87,
    coverage: 'Good — happy path and key edge cases covered',
    missing: ['Integration test for discount + total combined', 'Test for non-numeric price values'],
  }),
};
