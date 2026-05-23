/**
 * orchestrator-utils.js — shared utilities for security and refactor orchestrators.
 *
 * Extracted from llm-orchestrator.js. Import these rather than duplicating.
 */

import { callTool } from '../mcp/client.js';
import { execSync } from 'child_process';
import { readFile, readdir, stat } from 'fs/promises';
import { fileURLToPath } from 'url';
import { dirname, join, basename } from 'path';
import { EventTypes } from '../context/context-schema.js';
import { storeWrite } from '../context/mission-store.js';

const { GITHUB_OWNER, GITHUB_REPO } = process.env;

// ─── Resilience helpers ───────────────────────────────────────────────────────

// Errors that will never succeed on retry — fail fast
export function isFatalError(err) {
  const msg = (err.message ?? '').toLowerCase();
  if (msg.includes('premature close') || msg.includes('econnreset') ||
      msg.includes('etimedout') || msg.includes('enotfound'))
    return false; // always retryable — network blips
  return msg.includes('401') || msg.includes('403') ||
         msg.includes('unauthorized') || msg.includes('forbidden') ||
         msg.includes('invalid token') || msg.includes('bad credentials') ||
         msg.includes('422') || msg.includes('validation failed') ||
         msg.includes('unprocessable') || msg.includes('are required');
}

// Retry fn up to maxAttempts with exponential backoff (1s → 3s → 9s)
export async function withRetry(fn, toolName, maxAttempts = 3) {
  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (isFatalError(err)) throw err; // don't retry auth/permission errors
      if (attempt < maxAttempts) {
        const delay = 1000 * Math.pow(3, attempt - 1); // 1s, 3s, 9s
        console.warn(`[${toolName}] attempt ${attempt}/${maxAttempts} failed: ${err.message} — retrying in ${delay}ms`);
        await new Promise(r => setTimeout(r, delay));
      }
    }
  }
  throw lastErr;
}

// Idempotency: recover "already exists" failures by fetching the existing resource
export async function callToolIdempotent(toolName, args) {
  try {
    return await callTool(toolName, args);
  } catch (err) {
    const msg = (err.message ?? '').toLowerCase();
    const alreadyExists = msg.includes('already exists') || msg.includes('reference already exists') || msg.includes('conflict');

    if (toolName === 'create_branch' && alreadyExists) {
      console.warn(`[create_branch] branch already exists — fetching existing ref`);
      // Return a shape that persistToolResult can handle
      return JSON.stringify({ ref: `refs/heads/${args.branch ?? args.ref ?? ''}`, name: args.branch ?? args.ref });
    }

    if (toolName === 'create_pull_request' && alreadyExists) {
      console.warn(`[create_pull_request] PR already exists for this branch — listing open PRs`);
      try {
        const prs = await callTool('list_pull_requests', {
          owner: args.owner, repo: args.repo, head: args.head, state: 'open',
        });
        const existing = Array.isArray(prs) ? prs[0] : (typeof prs === 'string' ? JSON.parse(prs)[0] : null);
        if (existing) return JSON.stringify(existing);
      } catch { /* fall through to original error */ }
    }

    throw err;
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

export function parseDecision(raw) {
  try {
    const s = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
    const start = s.indexOf('{');
    const end = s.lastIndexOf('}');
    if (start === -1 || end === -1) throw new Error('no JSON');
    return JSON.parse(s.slice(start, end + 1));
  } catch {
    const lower = raw.toLowerCase();
    if (lower.includes('delegate') && lower.includes('vulnerability-analyst'))
      return { action: 'delegate', model: 'claude', skill: 'vulnerability-analyst', reason: 'inferred' };
    if (lower.includes('done') || lower.includes('complete') || lower.includes('finished'))
      return { action: 'done', summary: raw.slice(0, 200) };
    return { action: 'blocked', reason: `Could not parse orchestrator response: ${raw.slice(0, 200)}` };
  }
}

export function stripJson(raw) {
  let s = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const arrStart = s.indexOf('[');
  const objStart = s.indexOf('{');
  if (arrStart !== -1 && (objStart === -1 || arrStart < objStart)) {
    const end = s.lastIndexOf(']');
    if (end !== -1) return s.slice(arrStart, end + 1);
  } else if (objStart !== -1) {
    const end = s.lastIndexOf('}');
    if (end !== -1) return s.slice(objStart, end + 1);
  }
  return s;
}

export function applySurgicalChanges(original, raw) {
  let result = original;

  // Extract all CHANGE: blocks
  const changePattern = /CHANGE:(ADD_IMPORT|REMOVE_BLOCK|REPLACE_BLOCK):\n([\s\S]*?)(?=\nCHANGE:|$)/g;
  for (const match of raw.matchAll(changePattern)) {
    const [, type, content] = match;
    const body = content.trim();

    if (type === 'ADD_IMPORT') {
      // Add after the last existing import line
      const lastImport = result.lastIndexOf('\nimport ');
      const insertAt = lastImport === -1 ? 0 : result.indexOf('\n', lastImport + 1);
      result = result.slice(0, insertAt) + '\n' + body + result.slice(insertAt);
    }

    if (type === 'REMOVE_BLOCK') {
      // Remove the exact block if found
      if (result.includes(body)) {
        result = result.replace(body, '');
      } else {
        // Try first line of block as anchor
        const firstLine = body.split('\n')[0].trim();
        const idx = result.indexOf(firstLine);
        if (idx !== -1) {
          const end = result.indexOf('\n};', idx);
          if (end !== -1) result = result.slice(0, idx) + result.slice(end + 3);
        }
      }
    }

    if (type === 'REPLACE_BLOCK') {
      const [oldBlock, newBlock] = body.split('\n---REPLACE_WITH---\n');
      if (oldBlock && newBlock && result.includes(oldBlock.trim())) {
        result = result.replace(oldBlock.trim(), newBlock.trim());
      }
    }
  }

  return result;
}

export function splitReasoningAndCode(raw, codeMarker = 'CODE') {
  const reasoning = raw.match(/^REASONING:\s*([\s\S]*?)(?=\n[A-Z]+:)/i)?.[1]?.trim()
    ?? raw.slice(0, raw.search(/\n[A-Z]+:/)).replace(/^REASONING:\s*/i, '').trim()
    ?? null;

  // Multi-file format: CODE:filename.js: ... CODE:other.js: ...
  const multiPattern = new RegExp(`${codeMarker}:([\\w./\\-]+):\\s*([\\s\\S]*?)(?=${codeMarker}:[\\w./\\-]+:|$)`, 'g');
  const matches = [...raw.matchAll(multiPattern)];

  const stripFences = (s) => s.trim().replace(/^```[\w]*\n?/, '').replace(/\n?```$/, '').trim();
  if (matches.length > 1) {
    const [first, ...rest] = matches;
    return {
      reasoning,
      code: stripFences(first[2]),
      extraFiles: rest.map((m) => ({ path: m[1].trim(), content: stripFences(m[2]) })),
    };
  }

  // Single file: CODE: or CODE:filename:
  const singlePattern = new RegExp(`${codeMarker}:(?:[\\w./\\-]+:)?\\s*([\\s\\S]*)$`);
  const single = raw.match(singlePattern);
  const rawCode = single?.[1]?.trim() ?? raw.trim();
  // Strip markdown code fences GPT sometimes wraps code in
  const code = rawCode.replace(/^```[\w]*\n?/, '').replace(/\n?```$/, '').trim();
  return { reasoning, code, extraFiles: [] };
}

// Pricing per 1M tokens (USD) — update as providers reprice
export const MODEL_PRICING = {
  'claude-opus-4-5':  { input: 15.00, output: 75.00 },
  'claude-opus-4-7':  { input: 15.00, output: 75.00 },
  'gemini-2.5-flash': { input: 0.15,  output: 0.60  },
  'gpt-4o':           { input: 5.00,  output: 15.00 },
};

export function buildCostTable(tokenUsage) {
  const rows = [];
  let totalCost = 0;
  for (const [slot, data] of Object.entries(tokenUsage)) {
    const pricing = MODEL_PRICING[data.model];
    if (!pricing || (!data.inputTokens && !data.outputTokens)) continue;
    const cost = (data.inputTokens / 1_000_000) * pricing.input
               + (data.outputTokens / 1_000_000) * pricing.output;
    totalCost += cost;
    rows.push(`| ${slot} (${data.model}) | ${data.inputTokens.toLocaleString()} | ${data.outputTokens.toLocaleString()} | $${cost.toFixed(4)} |`);
  }
  return [
    '## Token Usage & Cost',
    '',
    '| Model | Input tokens | Output tokens | Cost (USD) |',
    '|-------|-------------|---------------|------------|',
    ...rows,
    `| **Total** | | | **$${totalCost.toFixed(4)}** |`,
  ].join('\n');
}

export function truncate(val, max = 300) {
  if (val === undefined || val === null) return '';
  const s = typeof val === 'string' ? val : JSON.stringify(val);
  if (!s) return '';
  return s.length > max ? s.slice(0, max) + '…' : s;
}

export async function resolveLocalPath(filePath) {
  const base = process.env.LOCAL_REPO_PATH;
  const normalised = (filePath ?? '').replace(/^\/+/, '');

  // Try exact match and common prefixes first
  const candidates = [
    join(base, normalised),
    ...['skyroute-ui', 'skyroute-server', 'skyroute-ui/src', 'skyroute-ui/src/components']
      .map((prefix) => join(base, prefix, normalised)),
  ];
  for (const candidate of candidates) {
    try { await stat(candidate); return candidate.replace(base + '/', ''); } catch { /* try next */ }
  }

  // Fall back to recursive search by filename
  const fileName = basename(normalised);
  const found = await findFile(base, fileName);
  return found ? found.replace(base + '/', '') : normalised;
}

export async function findFile(dir, name) {
  const skip = new Set(['.git', 'node_modules', '.DS_Store', 'dist', 'build']);
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      if (skip.has(e.name)) continue;
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        const result = await findFile(full, name);
        if (result) return result;
      } else if (e.name === name) {
        return full;
      }
    }
  } catch { /* skip unreadable dirs */ }
  return null;
}

export async function readLocalFile(repoPath, emit) {
  const base = process.env.LOCAL_REPO_PATH;

  // Normalise: strip leading slash the model sometimes adds
  const normalised = (repoPath ?? '').replace(/^\/+/, '');

  // Candidate paths to try in order
  const candidates = normalised
    ? [
        join(base, normalised),
        // Model may omit the top-level dir (e.g. says "src/App.jsx" instead of "skyroute-ui/src/App.jsx")
        ...['skyroute-ui', 'skyroute-server'].map((prefix) => join(base, prefix, normalised)),
      ]
    : [base];

  emit(EventTypes.MCP_CALL, { tool: 'get_file_contents', args: { path: normalised || '(root)' }, reason: 'reading from local repo' });

  for (const fullPath of candidates) {
    try {
      const info = await stat(fullPath);
      if (info.isDirectory()) {
        const entries = await readdir(fullPath, { withFileTypes: true });
        const relBase = fullPath.replace(base + '/', '');
        return JSON.stringify(entries
          .filter((e) => !e.name.startsWith('.'))
          .map((e) => ({
            type: e.isDirectory() ? 'dir' : 'file',
            name: e.name,
            path: relBase ? `${relBase}/${e.name}` : e.name,
          })));
      }
      // Use `git show HEAD:<path>` to read the committed version — avoids reading
      // staged/conflict-state content when the repo is mid-merge.
      const relPath = fullPath.replace(base + '/', '');
      return execSync(`git show HEAD:${relPath}`, { cwd: base, encoding: 'utf-8' });
    } catch {
      // try next candidate
    }
  }

  throw new Error(`Local file read failed for "${repoPath}": not found in ${base}`);
}

export async function jiraTransition(jiraKey, statusName, emit) {
  try {
    const { transitionTicket } = await import('../mcp/jira.js');
    await transitionTicket(jiraKey, statusName);
    emit(EventTypes.MCP_RESULT, { tool: 'jira_workflow', result: `${jiraKey} → ${statusName}` });
  } catch (err) {
    emit(EventTypes.MCP_RESULT, { tool: 'jira_workflow', error: `Transition to "${statusName}" failed: ${err.message}` });
  }
}

export function formatReviewFeedback(feedback) {
  if (!feedback) return null;
  const lines = [
    `**Approved:** ${feedback.approved ? 'Yes' : 'No'}`,
  ];
  if (feedback.issues?.length) {
    lines.push('', '**Issues:**', ...feedback.issues.map((i) => `- ${i}`));
  }
  if (feedback.suggestions?.length) {
    lines.push('', '**Suggestions:**', ...feedback.suggestions.map((s) => `- ${s}`));
  }
  return lines.join('\n');
}

export async function postJiraReasoningComment(store, skill, emit) {
  const reasoningMap = {
    'code-refactorer': { label: 'Claude (code-refactorer)', getValue: (s) => s.claudeReasoning },
    'code-reviewer':   { label: 'Gemini (code-reviewer)',   getValue: (s) => formatReviewFeedback(s.reviewFeedback) },
    'test-writer':     { label: 'GPT-4o (test-writer)',     getValue: (s) => s.gptReasoning },
  };
  const entry = reasoningMap[skill];
  if (!entry) return;
  const reasoning = entry.getValue(store);
  if (!reasoning) return;
  const comment = `## ${entry.label} — Reasoning\n\n${reasoning}`;
  await callTool('jira_comments', { action: 'add', issueKey: store.jiraKey, comment });
  emit(EventTypes.MCP_RESULT, { tool: 'jira_comments', result: `Posted ${entry.label} reasoning` });
}

/**
 * injectRepoArgs — inject standard owner/repo/branch defaults into tool args.
 *
 * NOTE: store is passed as an explicit parameter (was a captured module-level
 * variable in llm-orchestrator.js — that was a bug fixed here).
 */
export function injectRepoArgs(toolName, args, store) {
  if (toolName === 'push_files') {
    const msg = store?.flow === 'refactor'
      ? 'refactor: apply automated code improvements (Octopus)'
      : 'chore(security): apply automated dependency patches';
    return { owner: GITHUB_OWNER, repo: GITHUB_REPO, message: msg, ...args };
  }
  if (toolName === 'create_pull_request') {
    const costTable = store?.tokenUsage ? buildCostTable(store.tokenUsage) : '';
    const existingBody = args?.body ?? '';
    const base = store?.flow === 'security' ? 'develop' : (args?.base ?? 'develop');
    return { owner: GITHUB_OWNER, repo: GITHUB_REPO, ...args, base, body: costTable ? `${existingBody}\n\n---\n${costTable}` : existingBody };
  }
  // Security pipeline branches from demo-base (has low-coverage tests so CI fails first).
  // Refactor pipeline branches from develop (clean).
  if (toolName === 'create_branch') {
    const fromBranch = store?.flow === 'security' ? 'demo-base' : 'develop';
    return { owner: GITHUB_OWNER, repo: GITHUB_REPO, from_branch: fromBranch, ...args };
  }
  if (toolName === 'merge_pull_request') {
    const pullNumber = args?.pullNumber ?? store?.prNumber;
    return { owner: GITHUB_OWNER, repo: GITHUB_REPO, pullNumber, ...args };
  }
  const githubTools = ['get_file_contents', 'pull_request_read', 'list_commits', 'list_branches'];
  if (githubTools.includes(toolName)) return { owner: GITHUB_OWNER, repo: GITHUB_REPO, ...args };
  if (toolName === 'jira_issues') {
    // Only inject create defaults when actually creating — don't pollute get calls with issueType
    if ((args?.action ?? 'create') === 'create') {
      const merged = { action: 'create', issueType: 'Task', ...args, projectKey: process.env.JIRA_PROJECT_KEY };
      if (!merged.summary) merged.summary = `[Octopus] Security patch — ${new Date().toISOString().slice(0, 10)}`;
      return merged;
    }
    return args;
  }
  if (toolName === 'jira_comments') {
    const merged = { action: 'add', ...args };
    if (!merged.issueKey && store?.jiraKey) merged.issueKey = store.jiraKey;
    if (!merged.comment && store?.jiraKey) {
      const branch = store.patchBranch ?? 'unknown-branch';
      const reason = store.buildResult?.consoleOutput?.slice(-300) ?? 'CI failed after all fix attempts';
      merged.comment = `CI pipeline failed after all fix attempts.\n\nBranch: \`${branch}\`\n\nConsole output:\n${reason}\n\nHuman review required.`;
    }
    return merged;
  }
  if (toolName === 'jira_workflow') return { action: 'get_transitions', ...args };
  return args;
}
