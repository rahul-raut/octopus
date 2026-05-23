/**
 * context-builder-security.js — context builders for the security flow.
 *
 * Contains ONLY the functions needed by the security orchestrator and its agents:
 *   forOrchestrator, forVulnerabilityAnalyst, forTestEvaluator, forReleaseNotesWriter
 */

import { readFile } from 'fs/promises';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { storeSummary } from './mission-store.js';

const __dir = dirname(fileURLToPath(import.meta.url));
const PRODUCT_DIR = join(__dir, 'product');

async function loadProductContext() {
  return readFile(join(PRODUCT_DIR, 'product-context.md'), 'utf-8');
}

async function loadModuleContext(moduleName) {
  try {
    return await readFile(join(PRODUCT_DIR, `modules/${moduleName}.md`), 'utf-8');
  } catch {
    return '';
  }
}

function resolveModuleContextFromJira(jiraDescription, targetFile) {
  const known = ['auth', 'app', 'flight-search', 'map-utils'];
  const base = targetFile?.split('/').pop()?.replace(/\.[^.]+$/, '').toLowerCase() ?? '';
  if (known.includes(base)) return base;
  for (const name of known) {
    if (jiraDescription?.toLowerCase().includes(name.replace('-', ' ')) ||
        jiraDescription?.toLowerCase().includes(name)) return name;
  }
  return 'app';
}

// ─── Orchestrator ─────────────────────────────────────────────────────────────

/**
 * gpt-oss:20b sees: goal + compact mission state + available tools.
 * Never sees raw tool output — only the structured store summary.
 */
export function forOrchestrator(store, tools) {
  const toolList = tools.map((t) => `- ${t.name}`).join('\n');

  return `
Goal: ${store.goal}

Current mission state:
${storeSummary(store)}

Available MCP tools:
${toolList}

Based on the current state, what is your next action? Return JSON only.
`.trim();
}

// ─── Claude/vulnerability-analyst ─────────────────────────────────────────────

/**
 * Claude/vulnerability-analyst gets:
 * - Full CVE advisory data (from store.vulnerabilities)
 * - Product context (what SkyRoute is)
 * - Module context (which modules are affected)
 *
 * Claude owns the reasoning — give it everything about the vulnerabilities.
 * It does NOT get orchestrator conversation history.
 */
export async function forVulnerabilityAnalyst(store) {
  const productCtx = await loadProductContext();

  const affectedPackages = (store.vulnerabilities || []).map((v) => v.package);
  const moduleMap = { axios: 'flight-search', lodash: 'flight-search', jsonwebtoken: 'auth', semver: 'app', express: 'flight-search' };
  const affectedModules = [...new Set(affectedPackages.map((p) => moduleMap[p]).filter(Boolean))];

  const moduleContexts = await Promise.all(affectedModules.map(loadModuleContext));

  return `
## Product Context
${productCtx}

${affectedModules.length > 0 ? `## Affected Module Context\n${moduleContexts.filter(Boolean).join('\n\n---\n\n')}` : ''}

## Vulnerability Report
\`\`\`json
${JSON.stringify(store.vulnerabilities, null, 2)}
\`\`\`

Triage these vulnerabilities for SkyRoute. Assess real business impact per module.
`.trim();
}

// ─── Claude/test-evaluator ────────────────────────────────────────────────────

/**
 * Claude/test-evaluator gets:
 * - Build result
 * - What was patched (so it understands what the build is validating)
 *
 * It does NOT get the full analyst reasoning — just the patch summary.
 */
export function forTestEvaluator(store) {
  const patches = (store.analystDecisions || [])
    .filter((d) => d.action === 'patch')
    .map((d) => ({ package: d.package, to: d.targetVersion, reason: d.reason }));

  return `
## Build Result
\`\`\`json
${JSON.stringify(store.buildResult, null, 2)}
\`\`\`

## What this build is validating
${JSON.stringify(patches, null, 2)}

Evaluate whether to merge, hold, or reject.
`.trim();
}

// ─── Claude/release-notes-writer ──────────────────────────────────────────────

/**
 * Claude/release-notes-writer gets:
 * - Patched packages with versions and severities
 * - Analyst decisions (for residual risk section)
 * - Jira ticket reference
 *
 * It does NOT get raw CVE data — just the patch summary.
 */
export function forReleaseNotesWriter(store) {
  const patches = (store.analystDecisions || [])
    .filter((d) => d.action === 'patch')
    .map((d) => ({
      package: d.package,
      targetVersion: d.targetVersion,
      severity: store.vulnerabilities?.find((v) => v.package === d.package)?.severity,
      reason: d.reason,
    }));

  const skipped = (store.analystDecisions || []).filter((d) => d.action !== 'patch');

  return `
## Date
${new Date().toISOString().split('T')[0]}

## Jira Ticket
${store.jiraKey} — ${store.jiraUrl}

## Packages Patched
${JSON.stringify(patches, null, 2)}

${skipped.length > 0 ? `## Skipped / Manual Review\n${JSON.stringify(skipped, null, 2)}` : ''}

Write release notes for the SkyRoute security team and engineering leads.
`.trim();
}
