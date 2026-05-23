import { readFile } from 'fs/promises';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dir = dirname(fileURLToPath(import.meta.url));
const PRODUCT_DIR = join(__dir, '../../context/product');

async function loadProductContext() {
  return readFile(join(PRODUCT_DIR, 'product-context.md'), 'utf-8');
}

async function loadModuleContext(moduleName) {
  return readFile(join(PRODUCT_DIR, `modules/${moduleName}.md`), 'utf-8');
}

/**
 * Claude gets: full CVE data + product context + relevant module context.
 * Claude owns the reasoning — give it everything.
 */
export async function forVulnerabilityAnalyst(rawAuditJson, affectedModules = [], currentPkgJson = null) {
  const productCtx = await loadProductContext();
  const moduleContexts = await Promise.all(
    affectedModules.map(async (m) => {
      try { return await loadModuleContext(m); }
      catch { return ''; }
    })
  );

  // Give Claude the exact installed versions so targetVersion is a real upgrade, not a guess
  let currentVersionsBlock = '';
  if (currentPkgJson) {
    try {
      const pkg = typeof currentPkgJson === 'string' ? JSON.parse(currentPkgJson) : currentPkgJson;
      const all = { ...pkg.dependencies, ...pkg.devDependencies };
      currentVersionsBlock = `
## Currently Installed Versions
${Object.entries(all).map(([name, ver]) => `- ${name}: ${ver}`).join('\n')}

IMPORTANT: Set \`targetVersion\` to the latest safe published npm version that resolves the CVE. It MUST differ from the currently installed version above.
`;
    } catch { /* non-fatal */ }
  }

  return `
## Product Context
${productCtx}

## Affected Module Context
${moduleContexts.join('\n\n---\n\n')}
${currentVersionsBlock}
## Raw npm audit output
\`\`\`json
${typeof rawAuditJson === 'string' ? rawAuditJson : JSON.stringify(rawAuditJson, null, 2)}
\`\`\`

Triage these vulnerabilities for SkyRoute. Apply the product and module context to assess real-world business impact.
`.trim();
}

/**
 * Claude gets: source code + module context.
 * Claude refactors with full awareness of business rules.
 */
export async function forCodeRefactorer(sourceCode, moduleName) {
  const moduleCtx = await loadModuleContext(moduleName);

  return `
## Module Context
${moduleCtx}

## Source Code to Refactor
\`\`\`javascript
${sourceCode}
\`\`\`

Refactor this code following the module context and your skill constraints.
`.trim();
}

/**
 * Gemini gets: the diff + Claude's decisions + module context.
 * Gemini reviews — it does NOT get the full CVE data to avoid anchoring on Claude's analysis.
 */
export async function forCodeReviewer(originalCode, refactoredCode, moduleName, claudeDecisions) {
  const moduleCtx = await loadModuleContext(moduleName);

  const diff = buildSimpleDiff(originalCode, refactoredCode);

  return `
## Module Context
${moduleCtx}

## What the refactor was trying to achieve
${JSON.stringify(claudeDecisions, null, 2)}

## Diff (original → refactored)
\`\`\`diff
${diff}
\`\`\`

Review this change. Focus on correctness, security, and edge cases. Do not re-do the refactor — review it.
`.trim();
}

/**
 * GPT gets: refactored code + Gemini's review + module context.
 * GPT writes tests — it sees what the review flagged so it can cover those cases.
 */
export async function forTestWriter(refactoredCode, reviewFeedback, moduleName) {
  const moduleCtx = await loadModuleContext(moduleName);

  return `
## Module Context
${moduleCtx}

## Code to Test
\`\`\`javascript
${refactoredCode}
\`\`\`

## Code Review Feedback (cover these in your tests)
${JSON.stringify(reviewFeedback, null, 2)}

Write a complete test suite for this module.
`.trim();
}

/**
 * Claude gets: build result + analyst decisions for test evaluation.
 */
export async function forTestEvaluator(buildResult, analystDecisions) {
  return `
## Build Result
\`\`\`json
${JSON.stringify(buildResult, null, 2)}
\`\`\`

## Context: what this build is testing
${JSON.stringify(analystDecisions, null, 2)}

Evaluate whether to merge, hold, or reject this PR based on the build result.
`.trim();
}

/**
 * Claude gets: all decisions + patched packages for release notes.
 */
export async function forReleaseNotesWriter(analystDecisions, patchedPackages, date) {
  const patchTable = patchedPackages.length > 0
    ? patchedPackages.map((p) =>
        `| ${p.package} | ${p.fromVersion ?? '?'} | ${p.targetVersion} | ${(p.severity ?? '').toUpperCase()} | ${p.module ?? '—'} |`
      ).join('\n')
    : '| — | — | — | — | — |';

  return `
## Date
${date || new Date().toISOString().split('T')[0]}

## Packages Patched
| Package | Before | After | Severity | Module |
|---------|--------|-------|----------|--------|
${patchTable}

## Full Analyst Decisions
${JSON.stringify(analystDecisions, null, 2)}

Write release notes for the SkyRoute security team and engineering leads.
`.trim();
}

function buildSimpleDiff(original, refactored) {
  const origLines = original.split('\n');
  const newLines = refactored.split('\n');
  const lines = [];

  const maxLen = Math.max(origLines.length, newLines.length);
  for (let i = 0; i < maxLen; i++) {
    const o = origLines[i];
    const n = newLines[i];
    if (o === n) {
      lines.push(` ${o ?? ''}`);
    } else {
      if (o !== undefined) lines.push(`-${o}`);
      if (n !== undefined) lines.push(`+${n}`);
    }
  }
  return lines.join('\n');
}
