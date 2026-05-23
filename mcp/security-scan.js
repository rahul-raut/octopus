import { callTool } from './client.js';

/**
 * Run npm dependency audit via the mcp-security-audit MCP server.
 * model-agnostic — result goes to whichever model the pipeline routes to.
 */
export async function runSecurityScan(owner, repo, ref = 'demo-base') {
  // Fetch package.json from demo-base — it always has the vulnerable packages after demo-reset.
  // Using develop or main would read already-patched versions after a previous successful run.
  const fileResult = await callTool('get_file_contents', { owner, repo, path: 'package.json', ref });
  const pkgText = typeof fileResult === 'string' ? fileResult
    : Array.isArray(fileResult) ? fileResult.find(r => r?.resource?.text)?.resource?.text
    : fileResult?.resource?.text ?? fileResult;
  const pkg = JSON.parse(pkgText);
  const dependencies = { ...pkg.dependencies, ...pkg.devDependencies };

  const raw = await callTool('audit_nodejs_dependencies', { dependencies });

  const auditJson = typeof raw === 'string' ? JSON.parse(raw) : raw;
  // MCP tool returns an advisory array; npm audit returns { vulnerabilities: {} }
  const vulnerabilities = Array.isArray(auditJson)
    ? parseAdvisoryArray(auditJson)
    : parseAuditJson(auditJson);

  return {
    raw: JSON.stringify(auditJson),
    parsed: auditJson,
    vulnerabilities,
    totalCount: vulnerabilities.length,
    criticalCount: vulnerabilities.filter((v) => v.severity === 'critical').length,
    highCount: vulnerabilities.filter((v) => v.severity === 'high').length,
  };
}

// Handles the array format returned by mcp-security-audit
function parseAdvisoryArray(advisories) {
  // Deduplicate by package name, keeping highest severity
  const order = { critical: 0, high: 1, moderate: 2, low: 3 };
  const byPkg = new Map();

  for (const adv of advisories) {
    const existing = byPkg.get(adv.name);
    if (!existing || (order[adv.severity] ?? 9) < (order[existing.severity] ?? 9)) {
      byPkg.set(adv.name, {
        package: adv.name,
        severity: adv.severity,
        via: [adv.description?.split('\n')[0] ?? adv.githubAdvisoryId],
        fixAvailable: adv.fixAvailable,
        fixedIn: adv.fixedVersion ?? null,
        range: adv.version,
      });
    }
  }

  return [...byPkg.values()].sort((a, b) => (order[a.severity] ?? 9) - (order[b.severity] ?? 9));
}

function parseAuditJson(auditJson) {
  const vulns = [];
  const raw = auditJson.vulnerabilities ?? {};

  for (const [pkgName, data] of Object.entries(raw)) {
    vulns.push({
      package: pkgName,
      severity: data.severity,
      via: (data.via || []).map((v) => (typeof v === 'string' ? v : v.title || v.name)),
      fixAvailable: !!data.fixAvailable,
      fixedIn: typeof data.fixAvailable === 'object' ? data.fixAvailable.version : null,
      range: data.range,
    });
  }

  const order = { critical: 0, high: 1, moderate: 2, low: 3 };
  return vulns.sort((a, b) => (order[a.severity] ?? 9) - (order[b.severity] ?? 9));
}
