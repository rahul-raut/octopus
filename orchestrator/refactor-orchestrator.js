import dotenv from 'dotenv';
dotenv.config({ override: true });

import { appendFileSync } from 'fs';
function _errLog(msg) { try { appendFileSync('/tmp/octopus-orch-error.log', `${new Date().toISOString()} ${msg}\n`); } catch {} }

// ─── EPIPE: once-for-all fix ──────────────────────────────────────────────────
// When the browser tab closes, the SSE pipe breaks. Every write to stdout/stderr
// (logEvent, console.log, console.warn, etc.) throws EPIPE. Patch the write
// methods directly so ALL writes in this process silently swallow EPIPE.
for (const stream of [process.stdout, process.stderr]) {
  const original = stream.write.bind(stream);
  stream.write = (chunk, encoding, cb) => {
    try { return original(chunk, encoding, cb); } catch (err) {
      if (err.code === 'EPIPE') return true;
      throw err;
    }
  };
  stream.on('error', (err) => { if (err.code !== 'EPIPE') throw err; });
}
process.on('uncaughtException',  (err)    => { if (err.code    === 'EPIPE') return; _errLog(`UNCAUGHT: ${err.stack ?? err.message}`); process.exit(1); });
process.on('unhandledRejection', (reason) => { if (reason?.code === 'EPIPE') return; _errLog(`UNHANDLED_REJECTION: ${reason?.stack ?? reason}`); process.exit(1); });

import { readFile, writeFile } from 'fs/promises';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { logEvent } from '../context/mission-context.js';
import { EventTypes } from '../context/context-schema.js';
import { createMissionStore, storeWrite, storeSummary, nextStep } from '../context/mission-store.js';
import { forOrchestrator, forCodeRefactorer, forCodeReviewer, forTestWriter } from '../context/context-builder-refactor.js';
import { init, shutdown, getAllTools } from '../mcp/client.js';
import { ModelRouter } from '../agents/router/model-router.js';
import { storeAccumulateTokens } from '../context/mission-store.js';
import {
  parseDecision, stripJson, truncate, splitReasoningAndCode, applySurgicalChanges,
  withRetry, isFatalError, callToolIdempotent,
  buildCostTable, injectRepoArgs, readLocalFile,
  jiraTransition, formatReviewFeedback, postJiraReasoningComment,
  MODEL_PRICING,
} from './orchestrator-utils.js';

import { callTool } from '../mcp/client.js';

const __dir = dirname(fileURLToPath(import.meta.url));
const SKILLS_DIR = join(__dir, '../agents/skills/refactor');
const MAX_STEPS = 60;
const USE_CLOUD_ORCHESTRATOR = process.env.USE_CLOUD_ORCHESTRATOR === 'true'
  || process.argv.includes('--cloud-orchestrator');
const { GITHUB_OWNER, GITHUB_REPO } = process.env;

// ─── Auto-context helpers ─────────────────────────────────────────────────────

const OCTOPUS_DIR = join(__dir, '..');
const MODULES_DIR = join(OCTOPUS_DIR, 'context/product/modules');
const REPO_STRUCTURE_PATH = join(OCTOPUS_DIR, 'context/repo-structure.md');

/**
 * Extract exported function/const signatures from JS/JSX source.
 */
function extractSigsFromSource(src) {
  const sigs = [];
  for (const m of src.matchAll(/^export (?:async )?function (\w+)\s*\(([^)]*)\)/gm))
    sigs.push(`export function ${m[1]}(${m[2].replace(/\s+/g, ' ').trim()})`);
  for (const m of src.matchAll(/^export const (\w+)\s*=/gm))
    sigs.push(`export const ${m[1]}`);
  return sigs;
}

/**
 * Auto-generate a bounded-context .md for a newly extracted module and write it to
 * octopus/context/product/modules/<name>.md.
 */
async function autoGenerateModuleContext(filePath, content) {
  const fileName = filePath.split('/').pop();
  const isTest   = /\.(test|spec)\.[jt]sx?$/.test(fileName);
  if (isTest) return; // don't generate context for test files

  const name    = fileName.replace(/\.[^.]+$/, '').toLowerCase(); // e.g. price-utils, app (not App)
  const outPath = join(MODULES_DIR, `${name}.md`);

  // Don't overwrite an existing hand-crafted context
  try { await readFile(outPath, 'utf8'); return; } catch (_) { /* file doesn't exist — create */ }

  const sigs = extractSigsFromSource(content);
  const hasJsx = /<[A-Z][A-Za-z]/.test(content) || /import React/.test(content);
  const kind   = hasJsx ? 'React component module' : 'Pure utility module';

  const md = `# Module: ${name}

Auto-generated context for \`${filePath}\`.

${kind} — no side effects expected unless it imports state.

## Exports

${sigs.length ? sigs.map(s => `- \`${s}\``).join('\n') : '_No named exports detected._'}

## Constraints

- Import this module using its exact path as listed in \`repo-structure.md\`.
- Do NOT import from any other path — check \`repo-structure.md\` before adding imports.
`;

  await writeFile(outPath, md, 'utf8');
  console.log(`[orchestrator] Auto-generated module context: context/product/modules/${name}.md`);
}

/**
 * Append new file entries to repo-structure.md (under skyroute-ui/src/).
 */
async function updateRepoStructure(newFiles) {
  if (!newFiles?.length) return;
  try {
    let content = await readFile(REPO_STRUCTURE_PATH, 'utf8');

    for (const { path: filePath } of newFiles) {
      const fileName = filePath.split('/').pop();
      // Skip if already listed
      if (content.includes(fileName)) continue;

      // Determine section to append to
      const entryLine = `├── ${fileName}`;
      // Insert before the closing ``` of the skyroute-ui/src block
      const insertMarker = '└── components/';
      if (content.includes(insertMarker)) {
        content = content.replace(insertMarker, `${entryLine}\n${insertMarker}`);
      }
    }

    // Update the last-updated date
    content = content.replace(/\*\*Last updated:\*\* \d{4}-\d{2}-\d{2}/, `**Last updated:** ${new Date().toISOString().slice(0,10)}`);
    await writeFile(REPO_STRUCTURE_PATH, content, 'utf8');
    console.log(`[orchestrator] Updated repo-structure.md with ${newFiles.length} new file(s)`);
  } catch (err) {
    console.warn('[orchestrator] Could not update repo-structure.md:', err.message);
  }
}

// ─── Orchestrator loop ────────────────────────────────────────────────────────

export async function runAgentFlow(store) {
  // mission-context is used only for SSE event emission
  const ctx = { runId: store.runId, events: [] };
  const emit = (type, payload) => logEvent(ctx, type, payload);

  const normalSystemPrompt = await readFile(join(SKILLS_DIR, 'orchestrator.md'), 'utf-8');

  // Merge MCP tools with local tools the orchestrator can call
  const localTools = [
    { name: 'trigger_ci_job',  description: 'Trigger Jenkins CI on the PR branch. Args: { prNumber, branch, jiraKey }. Call after create_pull_request.' },
    { name: 'poll_ci_job',     description: 'Poll Jenkins CI until build completes. No args needed — uses queue URL from store.' },
    { name: 'poll_pr_merged',  description: 'Poll GitHub every 60s until the PR is merged by a human. No args needed — uses prNumber from store. Returns merge commit SHA when merged.' },
    { name: 'trigger_cd_job',  description: 'Trigger Jenkins CD pipeline after PR is merged. No args needed — uses mergeSha and prNumber from store.' },
    { name: 'poll_cd_job',     description: 'Poll Jenkins CD job until deployment completes. No args needed — uses cdQueueUrl from store.' },
  ];
  const tools = [...getAllTools(), ...localTools];

  // History stays short — orchestrator gets store summary, not raw tool output
  const history = [
    { role: 'user', content: forOrchestrator(store, tools) },
  ];

  emit(EventTypes.STEP_START, { step: 'agent-loop', label: `LLM Orchestrator: ${store.goal}` });

  let consecutiveCorrections = 0;

  for (let step = 0; step < MAX_STEPS; step++) {
    emit(EventTypes.AGENT_THINKING, { model: 'gpt-oss:20b', skill: 'orchestrator', step });

    const { content: raw, usage: orchUsage } = USE_CLOUD_ORCHESTRATOR
      ? await ModelRouter.askCloudOrchestrator(normalSystemPrompt, history)
      : await ModelRouter.askOrchestrator(normalSystemPrompt, history);
    storeAccumulateTokens(store, 'orchestrator', orchUsage);
    const decision = parseDecision(raw);

    emit(EventTypes.AGENT_DONE, { model: 'gpt-oss:20b', skill: 'orchestrator', step, data: decision });

    // ── Done ──────────────────────────────────────────────────────────
    // Guard: reject premature done — if the state machine says there's still work,
    // override the decision and tell the orchestrator what to do next.
    if (decision.action === 'done') {
      const required = nextStep(store);
      if (required && !required.includes('pipeline complete')) {
        consecutiveCorrections++;
        console.warn(`[orchestrator] Premature done intercepted (correction #${consecutiveCorrections}). Required: ${required}`);
        if (consecutiveCorrections >= 2) {
          consecutiveCorrections = 0;
          history.length = 0;
          history.push({ role: 'user', content: `${forOrchestrator(store, tools)}\n\nYour next required action is: ${required}\n\nCurrent mission state:\n${storeSummary(store)}\n\nReturn your next action as JSON only.` });
        } else {
          history.push({ role: 'assistant', content: raw });
          history.push({ role: 'user', content: `The pipeline is not complete yet. You must: ${required}. Return the correct JSON action now.` });
        }
        continue;
      }
    }
    if (decision.action === 'done') {
      emit(EventTypes.STEP_DONE, { step: 'agent-loop', summary: decision.summary });
      emit(EventTypes.PIPELINE_DONE, {
        flow:             store.flow,
        runId:            store.runId,
        prUrl:            store.prUrl        ?? null,
        prNumber:         store.prNumber     ?? null,
        deployResult:     store.deployResult ?? null,
        orchestratorMode: USE_CLOUD_ORCHESTRATOR ? 'cloud' : 'local',
        tokenUsage:       store.tokenUsage,
      });
      break;
    }

    // ── Parse failure — nudge once then continue ──────────────────────
    if (decision.action === 'blocked' && decision.reason?.startsWith('Could not parse')) {
      history.push({ role: 'assistant', content: raw });
      history.push({ role: 'user', content: 'Return only a JSON object with an "action" field. No explanation.' });
      continue;
    }

    // ── Hard block ────────────────────────────────────────────────────
    if (decision.action === 'blocked') {
      const required = nextStep(store);
      if (required && !required.includes('pipeline complete')) {
        consecutiveCorrections++;
        console.warn(`[orchestrator] Premature blocked intercepted (correction #${consecutiveCorrections}). Required: ${required}`);
        if (consecutiveCorrections >= 2) {
          consecutiveCorrections = 0;
          history.length = 0;
          history.push({ role: 'user', content: `${forOrchestrator(store, tools)}\n\nYour next required action is: ${required}\n\nCurrent mission state:\n${storeSummary(store)}\n\nReturn your next action as JSON only.` });
        } else {
          history.push({ role: 'assistant', content: raw });
          history.push({ role: 'user', content: `Do not block — the pipeline is not complete. You must: ${required}. Return the correct JSON action now.` });
        }
        continue;
      }
      emit(EventTypes.STEP_DONE, { step: 'agent-loop', summary: `Blocked: ${decision.reason}` });
      break;
    }

    // ── Tool call ─────────────────────────────────────────────────────
    if (decision.action === 'tool') {
      // Guard: run_tests is disabled for refactor flow — local runner cannot resolve
      // cross-file imports from newly extracted modules. Jenkins CI validates instead.
      if (decision.tool === 'run_tests') {
        const required = nextStep(store);
        const msg = `run_tests does not exist in the refactor flow. Local test runner cannot resolve imports from newly extracted modules. Jenkins CI validates tests on the branch instead. Your next required step is: ${required}`;
        emit(EventTypes.MCP_RESULT, { tool: 'run_tests', result: msg });
        history.push({ role: 'assistant', content: raw });
        history.push({ role: 'user', content: `${msg}\n\nCurrent mission state:\n${storeSummary(store)}\n\nReturn your next action as JSON only.` });
        continue;
      }
      // Guard: push_files requires create_branch first
      if (decision.tool === 'push_files' && !store.patchBranch) {
        const msg = 'ERROR: You must call create_branch BEFORE push_files to create the branch first.';
        emit(EventTypes.MCP_RESULT, { tool: 'push_files', result: msg });
        history.push({ role: 'assistant', content: raw });
        history.push({ role: 'user', content: `push_files blocked: ${msg}\n\nCurrent mission state:\n${storeSummary(store)}\n\nReturn your next action as JSON only.` });
        continue;
      }
      // Guard: jira_comments already posted — force done immediately
      if (decision.tool === 'jira_comments' && store.jiraCommentPosted) {
        emit(EventTypes.STEP_DONE, { step: 'agent-loop', summary: 'Jira comment already posted — pipeline complete' });
        emit(EventTypes.PIPELINE_DONE, { flow: store.flow, runId: store.runId, prUrl: null, tokenUsage: store.tokenUsage });
        break;
      }
      // Always generate branch name server-side — never trust the LLM to pick a unique name
      if (decision.tool === 'create_branch') {
        const ts = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 15);
        const mode = USE_CLOUD_ORCHESTRATOR ? 'cloud' : 'local';
        const branch = `octopus/refactor-${ts}-${mode}`;
        decision.args = { ...(decision.args ?? {}), branch, from_branch: 'develop' };
        storeWrite(store, 'patchBranch', branch);
      }
      let result;
      try {
        result = await executeTool(decision, emit, store);
      } catch (err) {
        // MCP tool failed — tell the LLM so it can retry or take a different action
        history.push({ role: 'assistant', content: raw });
        history.push({ role: 'user', content: `ERROR: ${decision.tool} failed — ${err.message}\n\nDo NOT proceed past this step. Retry ${decision.tool} with corrected arguments, or report blocked if unrecoverable.\n\nCurrent mission state:\n${storeSummary(store)}\n\nReturn your next action as JSON only.` });
        continue;
      }
      // Write relevant results into the store
      await persistToolResult(store, decision.tool, result, emit);

      // After PR is created, auto-run CI → merge watch → CD without going back to LLM
      if (decision.tool === 'create_pull_request' && store.prNumber) {
        await autoRunPostPR(store, emit, executeTool);
        emit(EventTypes.STEP_DONE, { step: 'agent-loop', summary: 'Post-PR sequence complete' });
        emit(EventTypes.PIPELINE_DONE, {
          flow: store.flow, runId: store.runId,
          prUrl: store.prUrl ?? null, prNumber: store.prNumber ?? null,
          deployResult: store.deployResult ?? null,
          orchestratorMode: USE_CLOUD_ORCHESTRATOR ? 'cloud' : 'local',
          tokenUsage: store.tokenUsage,
        });
        break;
      }

      // Orchestrator gets updated store summary, not raw tool output
      history.push({ role: 'assistant', content: raw });
      history.push({ role: 'user', content: `${decision.tool} completed.\n\nCurrent mission state:\n${storeSummary(store)}\n\nReturn your next action as JSON only.` });
    }

    // ── Delegate to specialist ────────────────────────────────────────
    if (decision.action === 'delegate') {
      // Normalize combined "claude/code-refactorer" format → separate model + skill
      if (decision.model?.includes('/') && !decision.skill) {
        const slash = decision.model.indexOf('/');
        decision.skill = decision.model.slice(slash + 1);
        decision.model = decision.model.slice(0, slash);
      }
      // Guard: validate delegate against state machine
      const required = nextStep(store);
      const skillToKeyword = {
        'code-refactorer': 'code-refactorer',
        'test-writer':     'test-writer',
        'code-reviewer':   'code-reviewer',
      };
      const keyword = skillToKeyword[decision.skill];
      if (keyword && required && !required.includes(keyword)) {
        console.warn(`[orchestrator] Wrong delegate: ${decision.skill} but required: ${required}`);
        history.push({ role: 'assistant', content: raw });
        history.push({ role: 'user', content: `Wrong step: delegating to ${decision.skill} is not correct right now. The required next step is: ${required}\n\nReturn the correct JSON action.` });
        continue;
      }
      let result;
      try {
        result = await withRetry(
          () => executeDelegate(decision, store, emit),
          `delegate/${decision.skill}`,
          3
        );
      } catch (err) {
        // Transient API error after all retries — tell orchestrator to retry rather than killing the loop
        history.push({ role: 'assistant', content: raw });
        history.push({ role: 'user', content: `ERROR: ${decision.skill} failed after retries — ${err.message}\n\nRetry the same delegate action.\n\nCurrent mission state:\n${storeSummary(store)}\n\nReturn your next action as JSON only.` });
        continue;
      }
      // Write specialist output into the store
      persistDelegateResult(store, decision.skill, result);
      // Jira status transitions
      if (store.jiraKey) {
        if (decision.skill === 'code-refactorer' && store.reviewIterations === 0) {
          await jiraTransition(store.jiraKey, 'In Progress', emit);
        }
      }
      // Auto-post Jira comment with model reasoning (refactor flow)
      if (store.jiraKey) {
        await postJiraReasoningComment(store, decision.skill, emit).catch((err) => {
          emit(EventTypes.MCP_RESULT, { tool: 'jira_comments', error: `Failed to post comment: ${err.message}` });
        });
      }
      // Orchestrator gets updated store summary, not raw model output
      consecutiveCorrections = 0;
      history.push({ role: 'assistant', content: raw });
      history.push({ role: 'user', content: `${decision.skill} completed.\n\nCurrent mission state:\n${storeSummary(store)}\n\nReturn your next action as JSON only.` });
    }

    // ── Store update (orchestrator writes structured data back) ───────
    if (decision.action === 'store') {
      for (const [key, val] of Object.entries(decision.updates ?? {})) {
        // Auto-resolve targetFile to full local path so orchestrator only needs the filename
        if (key === 'targetFile' && process.env.LOCAL_REPO_PATH) {
          const { resolveLocalPath } = await import('./orchestrator-utils.js');
          const resolved = await resolveLocalPath(val);
          storeWrite(store, key, resolved);
        } else {
          storeWrite(store, key, val);
        }
      }
      consecutiveCorrections = 0;
      history.push({ role: 'assistant', content: raw });
      history.push({ role: 'user', content: `Store updated.\n\nCurrent mission state:\n${storeSummary(store)}\n\nReturn your next action as JSON only.` });
    }
  }

  // MAX_STEPS reached — emit a visible failure so the UI shows it
  const required = nextStep(store);
  emit(EventTypes.STEP_DONE, { step: 'agent-loop', summary: `Max steps (${MAX_STEPS}) reached. Last required: ${required}` });
  emit(EventTypes.PIPELINE_DONE, {
    flow:             store.flow,
    runId:            store.runId,
    prUrl:            store.prUrl        ?? null,
    prNumber:         store.prNumber     ?? null,
    deployResult:     store.deployResult ?? null,
    orchestratorMode: USE_CLOUD_ORCHESTRATOR ? 'cloud' : 'local',
    tokenUsage:       store.tokenUsage,
    error:            `Max steps reached. Pipeline incomplete. Required: ${required}`,
  });

  return store;
}

// ─── Tool execution ───────────────────────────────────────────────────────────

async function executeTool(decision, emit, store) {
  emit(EventTypes.MCP_CALL, { tool: decision.tool, args: decision.args, reason: decision.reason });
  try {
    // ── Local tools (not MCP) ─────────────────────────────────────────
    if (decision.tool === 'trigger_ci_job') {
      emit(EventTypes.STEP_START, { step: 'ci', label: 'Run CI build' });
      const { triggerCiJob } = await import('../mcp/jenkins-client.js');
      const result = await triggerCiJob({
        prNumber:   store.prNumber  ?? decision.args?.prNumber,
        branch:     store.patchBranch ?? decision.args?.branch,
        jiraKey:    store.jiraKey   ?? decision.args?.jiraKey,
      });
      storeWrite(store, 'ciQueueUrl', result.queueUrl);
      emit(EventTypes.MCP_RESULT, { tool: 'trigger_ci_job', result: result.queueUrl });
      return result;
    }

    if (decision.tool === 'poll_ci_job') {
      const { pollCiJob, getCiConsoleOutput } = await import('../mcp/jenkins-client.js');
      const build = await pollCiJob({ queueUrl: store.ciQueueUrl });
      const consoleOutput = await getCiConsoleOutput(build.buildUrl);
      const buildResult = { status: build.status, url: build.buildUrl, duration: build.duration, testResults: build.testResults, consoleOutput: consoleOutput.slice(-5000) };
      storeWrite(store, 'buildResult', buildResult);
      const statusIcon = build.status === 'SUCCESS' ? '✓' : '✗';
      const ciFailed = build.status !== 'SUCCESS';
      emit(EventTypes.STEP_DONE, { step: 'ci', summary: `${statusIcon} CI ${build.status}: ${build.buildUrl}`, failed: ciFailed });
      emit(EventTypes.MCP_RESULT, { tool: 'poll_ci_job', result: { status: build.status, testResults: build.testResults } });
      return buildResult;
    }

    if (decision.tool === 'trigger_cd_job') {
      emit(EventTypes.STEP_START, { step: 'cd', label: 'Trigger CD deployment' });
      const { triggerCdJob } = await import('../mcp/jenkins-client.js');
      const result = await triggerCdJob({
        commitSha: store.mergeSha   ?? decision.args?.commitSha,
        prNumber:  store.prNumber   ?? decision.args?.prNumber,
        jiraKey:   store.jiraKey    ?? decision.args?.jiraKey,
      });
      storeWrite(store, 'cdQueueUrl', result.queueUrl);
      emit(EventTypes.MCP_RESULT, { tool: 'trigger_cd_job', result: result.queueUrl });
      return result;
    }

    if (decision.tool === 'poll_cd_job') {
      const { pollCdJob } = await import('../mcp/jenkins-client.js');
      const build = await pollCdJob({ queueUrl: store.cdQueueUrl });
      const deployResult = { status: build.status, buildUrl: build.buildUrl, artifacts: build.artifacts };
      storeWrite(store, 'deployResult', deployResult);
      const statusIcon = build.status === 'SUCCESS' ? '✓' : '✗';
      emit(EventTypes.STEP_DONE, { step: 'cd', summary: `${statusIcon} CD ${build.status}: ${build.buildUrl}` });
      emit(EventTypes.MCP_RESULT, { tool: 'poll_cd_job', result: deployResult });
      return deployResult;
    }

    if (decision.tool === 'poll_pr_merged') {
      emit(EventTypes.STEP_START, { step: 'merge-watch', label: 'Watch for merge' });
      const prNumber = store.prNumber ?? decision.args?.prNumber;
      let mergeSha = null;
      while (!mergeSha) {
        await new Promise((r) => setTimeout(r, 60_000));
        try {
          const pr = await callTool('pull_request_read', { owner: GITHUB_OWNER, repo: GITHUB_REPO, pullNumber: prNumber });
          const data = typeof pr === 'string' ? JSON.parse(pr) : pr;
          if (data?.merged || data?.state === 'closed' && data?.merge_commit_sha) {
            mergeSha = data.merge_commit_sha ?? data.mergeSha ?? 'unknown';
          } else {
            emit(EventTypes.AGENT_THINKING, { model: 'poll', skill: 'merge-watch', step: 0, note: `PR #${prNumber} not yet merged, polling again in 60s` });
          }
        } catch {
          // network blip — keep polling
        }
      }
      storeWrite(store, 'mergeSha', mergeSha);
      emit(EventTypes.STEP_DONE, { step: 'merge-watch', summary: `PR #${prNumber} merged — SHA: ${mergeSha}` });
      emit(EventTypes.MCP_RESULT, { tool: 'poll_pr_merged', result: { merged: true, sha: mergeSha } });
      return { merged: true, sha: mergeSha };
    }

    // ── Local filesystem read — bypasses GitHub MCP when LOCAL_REPO_PATH is set ──
    // Skip local override when ref is specified — caller needs a specific branch from GitHub
    if (decision.tool === 'get_file_contents' && process.env.LOCAL_REPO_PATH && !decision.args?.ref) {
      const result = await readLocalFile(decision.args?.path ?? '', emit);
      emit(EventTypes.MCP_RESULT, { tool: 'get_file_contents', result: truncate(result) });
      return result;
    }

    let args = injectRepoArgs(decision.tool, decision.args, store);
    // Auto-inject file content — model can't reliably embed large code in its response
    if (decision.tool === 'push_files') {
      const branch = args.branch ?? store.patchBranch;
      if (store.refactoredCode) {
        // If extraFiles exist, put the test next to the primary extracted module, not the target file
        const primaryTestBase = store.extraFiles?.length
          ? store.extraFiles[0].path
          : store.targetFile;
        const testsContent = store.tests ?? '';
        const hasJsx = primaryTestBase.endsWith('.jsx')
          || /<[A-Za-z]/.test(testsContent)
          || /render\(|screen\.|fireEvent\.|@testing-library/.test(testsContent);
        const testExt = hasJsx ? '.test.jsx' : '.test.js';
        const testPath = primaryTestBase.replace(/\.[^.]+$/, testExt);
        const files = [{ path: store.targetFile, content: store.refactoredCode }];
        if (store.extraFiles?.length) files.push(...store.extraFiles);
        if (store.tests) files.push({ path: testPath, content: store.tests });
        args = { ...args, branch, files };
      }
    }

    // Wrap key visibility tools in step cards so the UI shows progress after Claude
    const stepLabels = {
      create_branch:             'Create branch',
      push_files:                'Push refactored code',
      create_pull_request:       'Open pull request',
      jira_issues:               'Create Jira ticket',
      jira_comments:             'Post Jira comment',
      jira_workflow:             'Update Jira status',
    };

    // Tools that support idempotency recovery (already-exists → fetch existing)
    const idempotentTools = new Set(['create_branch', 'create_pull_request']);

    const stepLabel = stepLabels[decision.tool];
    if (stepLabel) emit(EventTypes.STEP_START, { step: decision.tool, label: stepLabel });

    let result;
    try {
      const callFn = idempotentTools.has(decision.tool)
        ? () => callToolIdempotent(decision.tool, args)
        : () => callTool(decision.tool, args);
      result = await withRetry(callFn, decision.tool, 3);
    } catch (err) {
      // ── Jira graceful degradation ─────────────────────────────────────────
      // If Jira is down after all retries, create a placeholder key so the
      // pipeline can still branch, patch, and raise a PR without halting.
      if (decision.tool === 'jira_issues' && (decision.args?.action ?? 'create') === 'create') {
        const placeholder = `OCTOPUS-${store.runId?.slice(-6)?.toUpperCase() ?? 'TMP'}`;
        console.warn(`[jira_issues] Jira unreachable after retries — using placeholder key ${placeholder}. Error: ${err.message}`);
        emit(EventTypes.MCP_RESULT, { tool: 'jira_issues', result: `Jira unavailable. Placeholder key: **Key**: ${placeholder}` });
        if (stepLabel) emit(EventTypes.STEP_DONE, { step: decision.tool, summary: `⚠ Jira offline — using ${placeholder}` });
        return `**Key**: ${placeholder}`;
      }
      // ── jira_comments / jira_workflow — non-fatal, skip silently ─────────
      if (decision.tool === 'jira_comments' || decision.tool === 'jira_workflow') {
        console.warn(`[${decision.tool}] failed after retries — skipping (non-fatal): ${err.message}`);
        emit(EventTypes.MCP_RESULT, { tool: decision.tool, error: `skipped: ${err.message}` });
        if (stepLabel) emit(EventTypes.STEP_DONE, { step: decision.tool, summary: `⚠ skipped — ${err.message}` });
        // If ticket doesn't exist (placeholder key), mark as posted so we don't loop forever
        const ticketMissing = err.message?.toLowerCase().includes('does not exist') || err.message?.toLowerCase().includes('do not have permission');
        if (decision.tool === 'jira_comments' && ticketMissing) storeWrite(store, 'jiraCommentPosted', true);
        return ''; // caller continues normally
      }
      // ── All other tools — close step card and rethrow ─────────────────────
      if (stepLabel) emit(EventTypes.STEP_DONE, { step: decision.tool, summary: `✗ ${err.message}` });
      emit(EventTypes.MCP_RESULT, { tool: decision.tool, error: err.message });
      throw err;
    }

    if (stepLabel) emit(EventTypes.STEP_DONE, { step: decision.tool, summary: truncate(result, 120) });
    emit(EventTypes.MCP_RESULT, { tool: decision.tool, result: truncate(result) });
    return result;
  } catch (err) {
    // Outer catch only fires if the inner try re-throws (non-graceful failures)
    throw err;
  }
}

// ─── Post-PR auto sequence ────────────────────────────────────────────────────
// After the PR is raised, everything is deterministic — no LLM decisions needed.
// Sequence: CI trigger → CI poll → Jira comment → poll for human merge → CD trigger → CD poll

async function autoRunPostPR(store, emit, executeTool) {
  const fake = (tool, args = {}) => ({ action: 'tool', tool, args, reason: 'auto' });

  // 1. Trigger CI
  await executeTool(fake('trigger_ci_job'), emit, store);

  // 2. Poll CI until complete
  const buildResult = await executeTool(fake('poll_ci_job'), emit, store);
  if (buildResult?.status !== 'SUCCESS') {
    emit(EventTypes.PIPELINE_DONE, {
      flow: store.flow, runId: store.runId,
      prUrl: store.prUrl ?? null, error: `CI ${buildResult?.status} — pipeline stopped`,
      tokenUsage: store.tokenUsage,
    });
    return;
  }

  // 3. Post Jira comment — non-fatal
  try {
    const body = `## ✅ PR Ready for Review\n\n**PR:** ${store.prUrl}\n**CI:** ✓ ${buildResult.status}\n**Branch:** \`${store.patchBranch}\`\n\nAutomated refactor complete. Please review and merge the PR.`;
    await executeTool(fake('jira_comments', { action: 'add', issueKey: store.jiraKey, body }), emit, store);
  } catch { /* non-fatal — Jira may be offline */ }

  // 4. Poll until a human merges the PR
  await executeTool(fake('poll_pr_merged'), emit, store);

  // 5. Trigger CD
  await executeTool(fake('trigger_cd_job'), emit, store);

  // 6. Poll CD until deployment completes
  await executeTool(fake('poll_cd_job'), emit, store);
}

// ─── Delegate to specialist model ─────────────────────────────────────────────

async function executeDelegate(decision, store, emit) {
  const skillLabels = {
    'code-refactorer': 'Refactor code',
    'code-reviewer':   'Review code',
    'test-writer':     'Write tests',
  };
  emit(EventTypes.STEP_START, { step: decision.skill, label: skillLabels[decision.skill] ?? decision.skill });
  emit(EventTypes.AGENT_THINKING, { model: decision.model, skill: decision.skill });

  try {
    const context = await buildDelegateContext(decision.skill, store);

    let response;
    if (decision.model === 'claude') {
      response = await ModelRouter.askClaude(decision.skill, context);
    } else if (decision.model === 'gemini') {
      response = await ModelRouter.askGemini(decision.skill, context);
    } else if (decision.model === 'gpt') {
      if (decision.skill === 'test-writer') {
        console.log('[test-writer] context sent to GPT:\n', context);
      }
      response = await ModelRouter.askGPT(decision.skill, context);
      if (decision.skill === 'test-writer') {
        console.log('[test-writer] GPT raw output:\n', response?.content ?? response);
      }
    }

    const result = response?.content ?? response;
    storeAccumulateTokens(store, decision.model, response?.usage);

    emit(EventTypes.AGENT_DONE, { model: decision.model, skill: decision.skill, data: truncate(result) });
    emit(EventTypes.STEP_DONE, { step: decision.skill, summary: `${decision.model}/${decision.skill} complete` });
    return result;
  } catch (err) {
    emit(EventTypes.AGENT_DONE, { model: decision.model, skill: decision.skill, data: `ERROR: ${err.message}` });
    emit(EventTypes.STEP_DONE, { step: decision.skill, summary: `✗ ${decision.model}/${decision.skill} failed: ${err.message}` });
    throw err;
  }
}

async function buildDelegateContext(skill, store) {
  switch (skill) {
    case 'code-refactorer': return forCodeRefactorer(store);
    case 'code-reviewer':   return forCodeReviewer(store);
    case 'test-writer':     return forTestWriter(store);
    default: return store.goal;
  }
}

// ─── Store persistence ────────────────────────────────────────────────────────

async function persistToolResult(store, tool, result, emit) {
  try {
    switch (tool) {
      case 'get_file_contents': {
        // GitHub MCP returns [statusMsg, { type: 'resource', resource: { text } }] or { resource: { text } }
        let text = null;
        if (Array.isArray(result)) {
          const resource = result.find((r) => r?.resource?.text);
          text = resource?.resource?.text ?? null;
        } else if (result?.resource?.text) {
          text = result.resource.text;
        } else if (typeof result === 'string') {
          // Strip markdown fences if the MCP wrapped the content
          text = result.replace(/^```[\w]*\n?/, '').replace(/\n?```$/, '').trim();
        }
        if (!text) break;
        // Directory listing — not source code, skip
        try { const parsed = JSON.parse(text); if (Array.isArray(parsed) && parsed[0]?.type) break; } catch { /* not JSON */ }
        // Refactor flow: store as original code for diffing
        storeWrite(store, 'originalCode', text);
        break;
      }
      case 'jira_issues': {
        const raw = typeof result === 'string' ? result : JSON.stringify(result);
        const keyMatch = raw.match(/\*\*Key\*\*:\s*([A-Z][A-Z0-9]*-\d+)/);
        if (keyMatch) {
          storeWrite(store, 'jiraKey', keyMatch[1]);
          storeWrite(store, 'jiraUrl', `${process.env.JIRA_BASE_URL}/browse/${keyMatch[1]}`);
        } else if (raw.length > 50) {
          storeWrite(store, 'jiraDescription', raw);
        }
        break;
      }
      case 'jira_comments': {
        storeWrite(store, 'jiraCommentPosted', true);
        break;
      }
      case 'create_branch': {
        const raw = typeof result === 'string' ? JSON.parse(result) : result;
        const branchName = raw?.ref?.replace('refs/heads/', '') ?? raw?.name ?? 'octopus/refactor';
        storeWrite(store, 'patchBranch', store.patchBranch ?? branchName);
        break;
      }
      case 'push_files': {
        const raw = typeof result === 'string' ? JSON.parse(result) : result;
        storeWrite(store, 'refactorCommitSha', raw?.object?.sha ?? 'committed');
        // Auto-generate module context + update repo-structure for newly extracted files
        if (store.extraFiles?.length) {
          await updateRepoStructure(store.extraFiles);
          await Promise.all(store.extraFiles.map(f => autoGenerateModuleContext(f.path, f.content)));
        }
        break;
      }
      case 'create_pull_request': {
        const raw = typeof result === 'string' ? JSON.parse(result) : result;
        const prNumber = raw?.number ?? parseInt(raw?.url?.split('/').pop(), 10);
        const prUrl = raw?.html_url ?? raw?.url;
        storeWrite(store, 'prNumber', prNumber);
        storeWrite(store, 'prUrl', prUrl);
        if (store.jiraKey) await jiraTransition(store.jiraKey, 'review', emit);
        break;
      }
      case 'trigger_ci_job': {
        const data = typeof result === 'object' ? result : JSON.parse(result);
        if (data?.queueUrl) storeWrite(store, 'ciQueueUrl', data.queueUrl);
        break;
      }
      case 'poll_ci_job': {
        const data = typeof result === 'object' ? result : JSON.parse(result);
        if (data?.status) storeWrite(store, 'buildResult', data);
        break;
      }
      case 'trigger_cd_job': {
        const data = typeof result === 'object' ? result : JSON.parse(result);
        if (data?.queueUrl) storeWrite(store, 'cdQueueUrl', data.queueUrl);
        break;
      }
      case 'poll_cd_job': {
        const data = typeof result === 'object' ? result : JSON.parse(result);
        if (data?.buildUrl) storeWrite(store, 'cdBuildUrl', data.buildUrl);
        if (data?.status)   storeWrite(store, 'deployResult', data);
        break;
      }
    }
  } catch {
    // Non-fatal — store stays as-is
  }
}

function persistDelegateResult(store, skill, raw) {
  try {
    const stripped = stripJson(raw);
    switch (skill) {
      case 'code-refactorer': {
        // Log Claude's raw output so we can diagnose deletions
        const lineCount = raw.split('\n').length;
        const hasChange = raw.includes('CHANGE:');
        const hasCode   = raw.includes('CODE:');
        console.log(`[claude] raw output: ${lineCount} lines | CHANGE: ${hasChange} | CODE: ${hasCode}`);
        if (!hasChange && hasCode && store.originalCode) {
          console.warn('[claude] WARNING: Claude output a full CODE: block instead of CHANGE: blocks — deletion risk!');
          console.log('[claude] first 40 lines:\n' + raw.split('\n').slice(0, 40).join('\n'));
        }
        if (hasChange) {
          console.log('[claude] CHANGE blocks found:\n' + raw.split('\n').filter(l => l.startsWith('CHANGE:')).join('\n'));
        }

        // If review rejected, this is a re-iteration — reset downstream artifacts
        if (store.reviewFeedback !== null) {
          storeWrite(store, 'reviewIterations', store.reviewIterations + 1);
          storeWrite(store, 'reviewFeedback', null);
          storeWrite(store, 'tests', null);        // GPT must re-write tests for new code
          storeWrite(store, 'testResults', null);  // coverage must re-run
          storeWrite(store, 'testIterations', 0);
        }
        // Extract any CODE:filename: sections for new files (e.g. extracted components)
        // These may appear alongside CHANGE: blocks (hybrid extraction format)
        const newFilePattern = /CODE:([\w./\-]+\.[a-zA-Z]+):\s*([\s\S]*?)(?=\nCODE:[\w./\-]+\.[a-zA-Z]+:|\nCHANGE:|$)/g;
        const newFiles = [...raw.matchAll(newFilePattern)]
          .map((m) => ({ path: m[1].trim(), content: m[2].trim().replace(/^```[\w]*\n?/, '').replace(/\n?```$/, '').trim() }));
        if (newFiles.length) storeWrite(store, 'extraFiles', newFiles);

        // If Claude output surgical CHANGE: blocks, apply them to the original
        const originalWasTruncated = (store.originalCode ?? '').includes('// ... (lines');
        if (raw.includes('CHANGE:')) {
          const patched = applySurgicalChanges(store.originalCode ?? '', raw);
          const origLines = (store.originalCode ?? '').split('\n').length;
          const patchedLines = patched.split('\n').length;
          console.log(`[claude] applySurgicalChanges: ${origLines} → ${patchedLines} lines (delta: ${patchedLines - origLines})`);
          if (patchedLines < origLines * 0.8) {
            console.error(`[claude] DELETION DETECTED: lost ${origLines - patchedLines} lines (${Math.round((1 - patchedLines/origLines)*100)}%). Preserving original.`);
            storeWrite(store, 'refactoredCode', store.originalCode ?? '');
          } else {
            storeWrite(store, 'refactoredCode', patched);
          }
          const reasonMatch = raw.match(/^REASONING:\s*([\s\S]*?)(?=\nCODE:|\nCHANGE:)/i);
          if (reasonMatch) storeWrite(store, 'claudeReasoning', reasonMatch[1].trim());
        } else if (!newFiles.length) {
          const { reasoning: claudeReason, code: refactoredCode, extraFiles } = splitReasoningAndCode(raw, 'CODE');
          if (originalWasTruncated && store.originalCode) {
            console.warn('[orchestrator] Claude output a full CODE: block for a truncated file — refusing to apply to avoid silent deletions. Original preserved.');
            storeWrite(store, 'refactoredCode', store.originalCode);
          } else {
            // Creation story (originalCode null) or full file output — accept as-is
            storeWrite(store, 'refactoredCode', refactoredCode);
          }
          if (extraFiles?.length) storeWrite(store, 'extraFiles', extraFiles);
          if (claudeReason) storeWrite(store, 'claudeReasoning', claudeReason);
        } else {
          // Extraction-only: refactoredCode = original with surgical changes (from newFiles' ADD_IMPORT etc.)
          // For creation stories (originalCode null), use the first new file's content as refactoredCode
          storeWrite(store, 'refactoredCode', store.originalCode ?? newFiles[0]?.content ?? 'created');
          const reasonMatch = raw.match(/^REASONING:\s*([\s\S]*?)(?=\nCODE:)/i);
          if (reasonMatch) storeWrite(store, 'claudeReasoning', reasonMatch[1].trim());
        }
        break;
      }
      case 'code-reviewer': {
        const feedback = JSON.parse(stripped);
        storeWrite(store, 'reviewFeedback', feedback);
        // If still not approved after max iterations, flag it and proceed to tests
        if (!feedback.approved && store.reviewIterations >= 3) {
          storeWrite(store, 'reviewMaxReached', true);
        }
        break;
      }
      case 'test-writer': {
        // If we already have test results (coverage too low), this is a fix iteration
        if (store.testResults !== null) {
          storeWrite(store, 'testIterations', store.testIterations + 1);
          storeWrite(store, 'testResults', null);  // clear so run_tests fires again
        }
        const { reasoning: gptReason, code: tests } = splitReasoningAndCode(raw, 'TESTS');
        storeWrite(store, 'tests', tests);
        if (gptReason) storeWrite(store, 'gptReasoning', gptReason);
        break;
      }
    }
  } catch {
    // Non-fatal
  }
}

// ─── Entry point ──────────────────────────────────────────────────────────────

const flow = 'refactor';
const jiraKey = process.argv.find(a => a.startsWith('--jira='))?.split('=')[1] ?? null;
const goal = process.argv.find(a => a.startsWith('--goal='))?.split('=').slice(1).join('=')
  ?? (jiraKey
    ? `Refactor the SkyRoute codebase as specified in Jira ticket ${jiraKey}.`
    : 'Refactor the SkyRoute codebase.');

const store = createMissionStore({ flow, goal, ...(jiraKey ? { jiraKey } : {}) });

async function main() {
  await init(['github', 'jira']);
  try {
    await runAgentFlow(store);
  } finally {
    await shutdown();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => { console.error(err); process.exit(1); });
}
