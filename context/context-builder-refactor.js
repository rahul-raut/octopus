/**
 * context-builder-refactor.js — context builders for the refactor flow.
 *
 * Contains ONLY the functions needed by the refactor orchestrator and its agents:
 *   forOrchestrator, forCodeRefactorer, forCodeReviewer, forTestWriter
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

async function loadRepoStructure() {
  return readFile(join(__dir, 'repo-structure.md'), 'utf-8').catch(() => '');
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

function buildTechContext(moduleName, sources) {
  const sigs = extractExportedSignatures(sources);
  return sigs ? `Module: ${moduleName}\n\nExported signatures:\n${sigs}` : `Module: ${moduleName}`;
}

function summariseReviewFeedback(reviewFeedback) {
  if (!reviewFeedback) return 'No review feedback.';
  const { issues = [], suggestions = [], securityConcerns = [] } = reviewFeedback;
  const parts = [];
  if (issues.length)           parts.push(`Blocking issues:\n${issues.map((i) => `- ${i}`).join('\n')}`);
  if (securityConcerns.length) parts.push(`Security:\n${securityConcerns.map((s) => `- ${s}`).join('\n')}`);
  if (suggestions.length)      parts.push(`Suggestions:\n${suggestions.map((s) => `- ${s}`).join('\n')}`);
  return parts.join('\n\n') || 'No issues found.';
}

function extractExportedSignatures(sources) {
  const sigs = [];
  for (const src of sources) {
    if (!src) continue;
    for (const m of src.matchAll(/^export (?:async )?function (\w+)\s*\(([^)]*)\)/gm)) {
      sigs.push(`export function ${m[1]}(${m[2].replace(/\s+/g, ' ').trim()})`);
    }
  }
  return sigs.length ? sigs.join('\n') : '';
}

function extractRelevantSection(code, jiraDescription) {
  const lines = code.split('\n');
  if (lines.length <= 300) return `\`\`\`javascript\n${code}\n\`\`\``;

  // Extract keywords: capitalized words (component names), quoted filenames, backtick identifiers
  const keywords = [];
  if (jiraDescription) {
    const caps    = jiraDescription.match(/\b[A-Z][a-zA-Z]{4,}\b/g) ?? [];
    const files   = jiraDescription.match(/`([^`]+)`/g)?.map((s) => s.replace(/`/g, '')) ?? [];
    const quoted  = jiraDescription.match(/"([^"]+)"/g)?.map((s) => s.replace(/"/g, '')) ?? [];
    keywords.push(...caps, ...files, ...quoted);
  }

  // Find import block end (last consecutive import line)
  let importEnd = 0;
  for (let i = 0; i < Math.min(lines.length, 60); i++) {
    if (lines[i].startsWith('import ') || lines[i].startsWith('//') || lines[i].trim() === '') {
      if (lines[i].startsWith('import ')) importEnd = i;
    } else if (importEnd > 0) break;
  }
  const importBlock = lines.slice(0, importEnd + 1);

  // Find line ranges containing keywords (chunks of 50 around each hit)
  const WINDOW = 50;
  const included = new Set(importBlock.map((_, i) => i));

  for (const kw of [...new Set(keywords)]) {
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].includes(kw)) {
        const start = Math.max(0, i - WINDOW);
        const end   = Math.min(lines.length - 1, i + WINDOW);
        for (let j = start; j <= end; j++) included.add(j);
      }
    }
  }

  // If no keyword hits found beyond imports, scan source for top-level component definitions.
  // This handles extraction tasks where Jira keywords (e.g. "Navigation") don't appear in the
  // target file — but the inline components that need removing (e.g. ModelSwitcher, TopBar) do.
  if (included.size <= importEnd + 1) {
    const componentRx = /^(?:export\s+(?:default\s+)?)?(?:function|const)\s+[A-Z][a-zA-Z]+\s*[=(]/;
    for (let i = importEnd + 1; i < lines.length; i++) {
      if (componentRx.test(lines[i])) {
        // Include 5 lines before (likely a comment) + 80 lines of the function body
        const start = Math.max(0, i - 5);
        const end   = Math.min(lines.length - 1, i + 80);
        for (let j = start; j <= end; j++) included.add(j);
      }
    }
    // Also include last 150 lines where the main component references inline definitions
    for (let j = Math.max(0, lines.length - 150); j < lines.length; j++) included.add(j);

    // If still nothing (no components found), true fallback
    if (included.size <= importEnd + 1) {
      const fallback = [...importBlock, '// ... (middle omitted — no keyword matches found) ...', ...lines.slice(-150)];
      return `(file has ${lines.length} lines — showing imports + last 150 lines)\n\`\`\`javascript\n${fallback.join('\n')}\n\`\`\``;
    }
  }

  // Build output: sorted line indices with gap markers
  const sorted = [...included].sort((a, b) => a - b);
  const output = [];
  let prev = -1;
  for (const idx of sorted) {
    if (prev !== -1 && idx > prev + 1) output.push(`// ... (lines ${prev + 2}–${idx} omitted) ...`);
    output.push(lines[idx]);
    prev = idx;
  }

  const pct = Math.round((included.size / lines.length) * 100);
  return `(file has ${lines.length} lines — showing ${included.size} relevant lines [${pct}%] based on Jira keywords)\n\`\`\`javascript\n${output.join('\n')}\n\`\`\``;
}

function buildSimpleDiff(original, refactored, contextLines = 4) {
  const origLines = (original || '').split('\n');
  const newLines  = (refactored || '').split('\n');
  const maxLen = Math.max(origLines.length, newLines.length);

  // Collect changed line indices
  const changed = new Set();
  for (let i = 0; i < maxLen; i++) {
    if (origLines[i] !== newLines[i]) changed.add(i);
  }

  if (changed.size === 0) return '(no changes)';

  // Expand changed lines to include context
  const included = new Set();
  for (const idx of changed) {
    for (let c = Math.max(0, idx - contextLines); c <= Math.min(maxLen - 1, idx + contextLines); c++) {
      included.add(c);
    }
  }

  const sortedIndices = [...included].sort((a, b) => a - b);
  const out = [];
  let prev = -1;
  for (const i of sortedIndices) {
    if (prev !== -1 && i > prev + 1) out.push('...');
    const o = origLines[i];
    const n = newLines[i];
    if (o === n) {
      out.push(` ${o ?? ''}`);
    } else {
      if (o !== undefined) out.push(`-${o}`);
      if (n !== undefined) out.push(`+${n}`);
    }
    prev = i;
  }
  return out.join('\n');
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

// ─── Claude/code-refactorer ───────────────────────────────────────────────────

/**
 * Claude/code-refactorer gets:
 * - Source code to refactor
 * - Module context (business rules for this module)
 *
 * Does NOT get review feedback — it refactors first, review comes after.
 */
export async function forCodeRefactorer(store) {
  const moduleCtx = await loadModuleContext(resolveModuleContextFromJira(store.jiraDescription, store.targetFile));
  const repoStructure = await loadRepoStructure();
  const isReIteration = store.reviewIterations > 0 && store.reviewFeedback;

  return `
## Repository Structure (consult before importing or referencing any file)
${repoStructure}

## Module Context
${moduleCtx}

## Jira Story Requirements
${store.jiraDescription ?? 'No requirements provided — apply general refactor rules.'}

${isReIteration ? `## Previous Review Feedback (iteration ${store.reviewIterations} — address these issues)
\`\`\`json
${JSON.stringify(store.reviewFeedback, null, 2)}
\`\`\`

` : ''}## Source Code to Refactor
${store.originalCode ? `\`\`\`javascript\n${store.originalCode}\n\`\`\`` : ''}

${isReIteration ? 'Re-refactor addressing all review feedback above. Use CHANGE: blocks only — never output the full file.' : 'Apply the Jira story requirements above using CHANGE: blocks. If extracting to a new file, output CODE:<full-repo-path>: for the new file (e.g. CODE:skyroute-ui/src/components/FlightCard.jsx:), then CHANGE: blocks for the original.'}

`.trim();
}

// ─── Gemini/code-reviewer ─────────────────────────────────────────────────────

/**
 * Gemini/code-reviewer gets:
 * - Diff of the primary file (original → refactored)
 * - Any newly extracted files in full (they have no "original")
 * - Tech context (exported signatures) + bounded module context
 *
 * Does NOT get the full source file or the full test suite — only what changed.
 */
export async function forCodeReviewer(store) {
  const moduleName = resolveModuleContextFromJira(store.jiraDescription, store.targetFile);
  const moduleCtx  = await loadModuleContext(moduleName);
  const primaryDiff = buildSimpleDiff(store.originalCode, store.refactoredCode);
  const extraFilesBlock = (store.extraFiles ?? [])
    .map((f) => `### New file: ${f.path}\n\`\`\`javascript\n${f.content}\n\`\`\``)
    .join('\n\n');
  const techCtx = buildTechContext(moduleName, [
    store.refactoredCode,
    ...(store.extraFiles ?? []).map((f) => f.content),
  ]);

  return `
## Module Context
${moduleCtx}

## Tech Context
${techCtx}

## Jira Story Requirements
${store.jiraDescription ?? 'No requirements provided.'}

## Diff (original → refactored primary file)
\`\`\`diff
${primaryDiff}
\`\`\`

${extraFilesBlock ? `## New Extracted Files\n${extraFilesBlock}\n\n` : ''}## Test Coverage Summary
Tests written: ${store.tests ? 'yes' : 'no'}
Coverage achieved: ${store.testResults?.coverage ?? '?'}%

Review ONLY the changed code and new files above. Check:
1. Fulfils Jira requirements
2. Correct, readable, secure
3. Interface stability (exported signatures unchanged)
4. Edge cases handled
`.trim();
}

// ─── GPT/test-writer ──────────────────────────────────────────────────────────

/**
 * GPT/test-writer gets:
 * - Newly extracted files in full (primary test target)
 * - Diff of the primary file (side-effect context only)
 * - Exported signatures extracted from all changed code
 * - Summarised review feedback (not raw Gemini JSON)
 * - Bounded module context
 *
 * Does NOT get the full refactored source or full prior test suite on re-iterations.
 */
export async function forTestWriter(store) {
  const moduleName = resolveModuleContextFromJira(store.jiraDescription, store.targetFile);
  const moduleCtx  = await loadModuleContext(moduleName);
  const repoStructure = await loadRepoStructure();
  // isCoverageFix is true whenever run_tests has already fired and returned results.
  // testIterations is only incremented AFTER GPT runs (in persistDelegateResult),
  // so we cannot rely on it here — use testResults presence as the signal instead.
  const isCoverageFix = store.testResults !== null && store.testResults !== undefined;

  const exportedSignatures = extractExportedSignatures([
    store.refactoredCode,
    ...(store.extraFiles ?? []).map((f) => f.content),
  ]);

  const extraFilesBlock = (store.extraFiles ?? [])
    .map((f) => `### ${f.path}\n\`\`\`javascript\n${f.content}\n\`\`\``)
    .join('\n\n');

  return `
## Repository Structure (do NOT import from files not listed here)
${repoStructure}

## Module Context
${moduleCtx}

## Jira Story Requirements
${store.jiraDescription ?? 'No requirements provided.'}

${exportedSignatures ? `## Exported Signatures (match these EXACTLY — argument names and counts matter)
\`\`\`
${exportedSignatures}
\`\`\`

` : ''}${extraFilesBlock ? `## New Files to Test (write tests for these)
${extraFilesBlock}

` : ''}## Code to Test
\`\`\`javascript
${store.refactoredCode ?? ''}
\`\`\`

## Review Feedback (cover these in tests)
${summariseReviewFeedback(store.reviewFeedback)}

${isCoverageFix ? `## Your Previous Test Attempt (iteration ${store.testIterations + 1} — DO NOT repeat these mistakes)
\`\`\`javascript
${store.tests ?? ''}
\`\`\`

## Coverage Report — MUST FIX
Target: 70%. Last run: **${store.testResults.coverage}%**

Failing tests:
${store.testResults.failingTests?.length ? store.testResults.failingTests.map((t) => `- ${t}`).join('\n') : 'none'}

Uncovered lines: ${store.testResults.uncoveredLines || 'see raw output below'}

\`\`\`
${store.testResults.rawOutput ?? ''}
\`\`\`

Fix ALL failing tests and add cases to reach ≥70% coverage. Return a COMPLETE replacement test file — do NOT return a partial patch.

` : ''}Write a complete test suite. Target ≥70% statement coverage.
`.trim();
}
