import dotenv from 'dotenv';
dotenv.config({ override: true });

import { appendFileSync } from 'fs';
import { execSync } from 'child_process';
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
import { forOrchestrator, forReleaseNotesWriter, forVulnerabilityAnalyst } from '../context/context-builder-security.js';
import { init, shutdown, getAllTools } from '../mcp/client.js';
import { prepareMerge, pushResolution } from '../mcp/git-client.js';
import { ModelRouter } from '../agents/router/model-router.js';
import { storeAccumulateTokens } from '../context/mission-store.js';
import {
  parseDecision, stripJson, truncate, splitReasoningAndCode,
  withRetry, isFatalError, callToolIdempotent,
  buildCostTable, injectRepoArgs, readLocalFile,
  jiraTransition, formatReviewFeedback, postJiraReasoningComment,
  MODEL_PRICING,
} from './orchestrator-utils.js';

import { callTool } from '../mcp/client.js';

const __dir = dirname(fileURLToPath(import.meta.url));
const SKILLS_DIR = join(__dir, '../agents/skills/security');
const MAX_STEPS = 60;
const USE_CLOUD_ORCHESTRATOR = process.env.USE_CLOUD_ORCHESTRATOR === 'true'
  || process.argv.includes('--cloud-orchestrator');
const { GITHUB_OWNER, GITHUB_REPO } = process.env;

// ─── Orchestrator loop ────────────────────────────────────────────────────────

export async function runAgentFlow(store) {
  // mission-context is used only for SSE event emission
  const ctx = { runId: store.runId, events: [] };
  const emit = (type, payload) => logEvent(ctx, type, payload);

  const normalSystemPrompt = await readFile(join(SKILLS_DIR, 'orchestrator.md'), 'utf-8');
  const conflictSystemPrompt = `You are resolving a merge conflict on a GitHub PR. This is your ONLY task.

You have two local tools available for this:
- prepare_merge: checks out the patch branch, merges develop, returns conflicted files with conflict markers (<<<<<<<, =======, >>>>>>>). No args needed.
- push_merge_resolution: writes resolved content, commits, pushes. Args: { files: [{ path, content }] } — NO conflict markers in content.

Steps:
1. Call prepare_merge
2. Read the conflict markers in the result
3. Call push_merge_resolution with the resolved content
4. Call merge_pull_request

Do not call any other tool. Do not call merge_pull_request before push_merge_resolution.
Return JSON only: {"action":"tool","tool":"<name>","args":{...},"reason":"..."}`;

  // Merge MCP tools with local tools the orchestrator can call
  const localTools = [
    { name: 'trigger_ci_job',        description: 'Trigger Jenkins CI on the PR branch. Args: { prNumber, branch, jiraKey }. Call after push_files / before create_pull_request.' },
    { name: 'poll_ci_job',           description: 'Poll Jenkins CI until build completes. No args needed — uses queue URL from store.' },
    { name: 'fix_ci_failure',        description: 'When poll_ci_job returns FAILURE: reads the Jenkins console output, asks GPT to fix the failing test file(s), pushes the fix to the same branch, and resets CI state for retry. No args needed — uses store.buildResult. Call this BEFORE re-triggering CI.' },
    { name: 'prepare_merge',         description: 'When merge_pull_request fails with a conflict: checks out the patch branch locally, merges origin/develop, and returns conflicted files with conflict markers (<<<<<<<, =======, >>>>>>>). No args needed — uses store.patchBranch. Read the markers and decide the resolution, then call push_merge_resolution.' },
    { name: 'push_merge_resolution', description: 'After prepare_merge: write the resolved file content, commit, and push to the patch branch. Args: { files: [{ path, content }] } — provide the fully resolved content with NO conflict markers. Then call merge_pull_request again.' },
    { name: 'trigger_cd_job',        description: 'Trigger Jenkins CD pipeline after PR merge. Args: { commitSha, prNumber, jiraKey }.' },
    { name: 'poll_cd_job',           description: 'Poll Jenkins CD job until complete. No args — uses queue URL from store. Returns deploy URLs.' },
  ];
  const tools = [...getAllTools(), ...localTools];

  // History stays short — orchestrator gets store summary, not raw tool output
  const history = [
    { role: 'user', content: forOrchestrator(store, tools) },
  ];

  // Reset local repo to clean develop so get_file_contents reads unpatched deps
  if (process.env.LOCAL_REPO_PATH) {
    try {
      execSync('git fetch origin && git checkout develop && git reset --hard origin/develop', {
        cwd: process.env.LOCAL_REPO_PATH, stdio: 'pipe',
      });
    } catch (e) {
      console.error('[orchestrator] local repo reset failed (non-fatal):', e.message);
    }
  }

  emit(EventTypes.STEP_START, { step: 'agent-loop', label: `LLM Orchestrator: ${store.goal}` });

  let consecutiveCorrections = 0;

  for (let step = 0; step < MAX_STEPS; step++) {
    emit(EventTypes.AGENT_THINKING, { model: 'gpt-oss:20b', skill: 'orchestrator', step });

    const systemPrompt = (store.mergeConflict && !store.conflictResolved) ? conflictSystemPrompt : normalSystemPrompt;
    const { content: raw, usage: orchUsage } = USE_CLOUD_ORCHESTRATOR
      ? await ModelRouter.askCloudOrchestrator(systemPrompt, history)
      : await ModelRouter.askOrchestrator(systemPrompt, history);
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
          if (store.mergeConflict && !store.conflictResolved) {
            await autoRunPrepareMerge(store, history, emit);
          } else {
            history.push({ role: 'user', content: `${forOrchestrator(store, tools)}\n\nYour next required action is: ${required}\n\nCurrent mission state:\n${storeSummary(store)}\n\nReturn your next action as JSON only.` });
          }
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
        prUrl:            store.prUrl             ?? null,
        prNumber:         store.prNumber          ?? null,
        deployResult:     store.deployResult      ?? null,
        orchestratorMode: USE_CLOUD_ORCHESTRATOR ? 'cloud' : 'local',
        tokenUsage:       store.tokenUsage,
        jiraUrl:          store.jiraUrl           ?? null,
        patchBranch:      store.patchBranch       ?? null,
        ciBuildUrl:       store.buildResult?.url  ?? null,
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
          if (store.mergeConflict && !store.conflictResolved) {
            await autoRunPrepareMerge(store, history, emit);
          } else {
            history.push({ role: 'user', content: `${forOrchestrator(store, tools)}\n\nYour next required action is: ${required}\n\nCurrent mission state:\n${storeSummary(store)}\n\nReturn your next action as JSON only.` });
          }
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
      // Guard: jira_comments already posted — force done immediately
      if (decision.tool === 'jira_comments' && store.jiraCommentPosted) {
        emit(EventTypes.STEP_DONE, { step: 'agent-loop', summary: 'Jira comment already posted — pipeline complete' });
        emit(EventTypes.PIPELINE_DONE, { flow: store.flow, runId: store.runId, prUrl: null, tokenUsage: store.tokenUsage, jiraUrl: store.jiraUrl ?? null, patchBranch: store.patchBranch ?? null });
        break;
      }
      // Guard: block merge_pull_request until conflict is resolved
      if (decision.tool === 'merge_pull_request' && store.mergeConflict && !store.conflictResolved) {
        const msg = `merge_pull_request is blocked — the PR has a merge conflict. Call prepare_merge first (no args needed) to get the conflicted files with conflict markers, then call push_merge_resolution with the resolved content, then retry merge_pull_request.`;
        emit(EventTypes.MCP_RESULT, { tool: 'merge_pull_request', result: msg });
        history.push({ role: 'assistant', content: raw });
        history.push({ role: 'user', content: `BLOCKED: ${msg}\n\nCurrent mission state:\n${storeSummary(store)}\n\nReturn your next action as JSON only.` });
        continue;
      }
      // Guard: never raise PR unless CI passed
      if (decision.tool === 'create_pull_request' && store.buildResult?.status !== 'SUCCESS') {
        const required = nextStep(store);
        const msg = `create_pull_request blocked — CI has not passed (status: ${store.buildResult?.status ?? 'not run'}). You must not raise a PR until CI passes. Next required: ${required}`;
        emit(EventTypes.MCP_RESULT, { tool: 'create_pull_request', result: msg });
        history.push({ role: 'assistant', content: raw });
        history.push({ role: 'user', content: `${msg}\n\nCurrent mission state:\n${storeSummary(store)}\n\nReturn your next action as JSON only.` });
        continue;
      }
      // Guard: never fix CI after PR is already raised
      if (decision.tool === 'fix_ci_failure' && store.prNumber) {
        const msg = `fix_ci_failure blocked — PR #${store.prNumber} is already open. CI fixes must happen before the PR is raised.`;
        emit(EventTypes.MCP_RESULT, { tool: 'fix_ci_failure', result: msg });
        history.push({ role: 'assistant', content: raw });
        history.push({ role: 'user', content: `${msg}\n\nCurrent mission state:\n${storeSummary(store)}\n\nReturn your next action as JSON only.` });
        continue;
      }
      // Always generate branch name server-side — never trust the LLM to pick a unique name
      if (decision.tool === 'create_branch') {
        const ts = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 15);
        const mode = USE_CLOUD_ORCHESTRATOR ? 'cloud' : 'local';
        const branch = `octopus/security-patch-${ts}-${mode}`;
        decision.args = { ...(decision.args ?? {}), branch, from_branch: 'demo-base' };
        storeWrite(store, 'patchBranch', branch);
      }
      let result;
      try {
        result = await executeTool(decision, emit, store);
      } catch (err) {
        // Detect merge conflict — auto-run prepare_merge immediately (no need to ask Claude)
        if (decision.tool === 'merge_pull_request') {
          const msg = (err.message ?? '').toLowerCase();
          if (msg.includes('conflict') || msg.includes('405') || msg.includes('mergeable') || msg.includes('not merge')) {
            storeWrite(store, 'mergeConflict', true);
            emit(EventTypes.MCP_RESULT, { tool: 'merge_pull_request', error: 'Merge conflict detected' });
            // Auto-execute prepare_merge — it's deterministic, no reason to ask Claude to call it
            emit(EventTypes.STEP_START, { step: 'prepare-merge', label: 'Merge develop locally — detect conflicts' });
            const mergeResult = await prepareMerge(store.patchBranch);
            if (mergeResult.clean) {
              storeWrite(store, 'mergeConflict', false);
              storeWrite(store, 'conflictResolved', true);
              emit(EventTypes.STEP_DONE, { step: 'prepare-merge', summary: '✓ No conflicts — merge is clean' });
            } else {
              storeWrite(store, 'conflictedFiles', mergeResult.conflicted);
              const summary = mergeResult.conflicted.map((f) => f.path).join(', ');
              emit(EventTypes.STEP_DONE, { step: 'prepare-merge', summary: `⚠ Conflicts in: ${summary}` });
            }
            // Reset history and give Claude only the resolution task
            history.length = 0;
            if (mergeResult.clean) {
              history.push({ role: 'user', content: `merge_pull_request failed with a conflict but prepare_merge found no conflicts — the branch is now clean. Retry merge_pull_request with pullNumber=${store.prNumber}.\n\nReturn your next action as JSON: {"action":"tool","tool":"merge_pull_request","args":{"pullNumber":${store.prNumber}},"reason":"..."}` });
            } else {
              const conflictContent = mergeResult.conflicted.map((f) => `### ${f.path}\n\`\`\`\n${f.content}\n\`\`\``).join('\n\n');
              history.push({ role: 'user', content: `CONFLICT RESOLUTION — merge_pull_request failed. prepare_merge ran automatically. Here are the conflicted files:\n\n${conflictContent}\n\nYour only job: call push_merge_resolution with the fully resolved content. Rules:\n- Keep security dependency fixes (package.json version bumps) from the patch branch\n- For non-security values (version strings, changelogs), keep the develop side\n- Remove ALL conflict markers (<<<<<<<, =======, >>>>>>>)\n\nArgs: { "files": [{ "path": "<file>", "content": "<fully resolved content>" }] }\n\nAfter push_merge_resolution succeeds, call merge_pull_request with pullNumber=${store.prNumber}.\n\nReturn your next action as JSON: {"action":"tool","tool":"push_merge_resolution","args":{...},"reason":"..."}` });
            }
            continue;
          }
        }
        // MCP tool failed — tell the LLM so it can retry or take a different action
        history.push({ role: 'assistant', content: raw });
        history.push({ role: 'user', content: `ERROR: ${decision.tool} failed — ${err.message}\n\nDo NOT proceed past this step. Retry ${decision.tool} with corrected arguments, or report blocked if unrecoverable.\n\nCurrent mission state:\n${storeSummary(store)}\n\nReturn your next action as JSON only.` });
        continue;
      }
      // Write relevant results into the store
      await persistToolResult(store, decision.tool, result, emit);
      // Orchestrator gets updated store summary, not raw tool output
      if (decision.tool === 'fix_ci_failure') {
        // Reset history — clears correction noise accumulated during CI failure loop
        history.length = 0;
        history.push({ role: 'user', content: forOrchestrator(store, tools) });
        history.push({ role: 'assistant', content: raw });
        history.push({ role: 'user', content: `fix_ci_failure completed (attempt ${store.ciFixAttempts}). Tests fixed and pushed. You MUST call trigger_ci_job next to re-run CI.\n\nCurrent mission state:\n${storeSummary(store)}\n\nReturn your next action as JSON only.` });
      } else if (decision.tool === 'prepare_merge') {
        // Inject conflict markers directly into history — Claude must see them to resolve
        const conflicted = result?.conflicted ?? [];
        if (conflicted.length) {
          storeWrite(store, 'conflictedFiles', conflicted); // persist so correction path can re-inject
        }
        history.push({ role: 'assistant', content: raw });
        if (conflicted.length) {
          const conflictContent = conflicted.map((f) => `### ${f.path}\n\`\`\`\n${f.content}\n\`\`\``).join('\n\n');
          history.push({ role: 'user', content: `prepare_merge completed. Here are the conflicted files with conflict markers:\n\n${conflictContent}\n\nNow call push_merge_resolution with the fully resolved content — remove ALL conflict markers (<<<<<<<, =======, >>>>>>>). Args: { "files": [{ "path": "<file>", "content": "<resolved content>" }] }\n\nReturn your next action as JSON only.` });
        } else {
          history.push({ role: 'user', content: `prepare_merge completed — no conflicts found, merge is clean. Call merge_pull_request now with pullNumber=${store.prNumber}.\n\nReturn your next action as JSON only.` });
        }
      } else if (decision.tool === 'push_merge_resolution') {
        // Explicitly tell Claude to retry merge_pull_request now that conflict is resolved
        history.push({ role: 'assistant', content: raw });
        history.push({ role: 'user', content: `push_merge_resolution completed — conflict resolved and pushed. Now call merge_pull_request with pullNumber=${store.prNumber}.\n\nReturn your next action as JSON only.` });
      } else if (decision.tool === 'merge_pull_request') {
        if (!store.mergeSha) {
          // Tool returned no SHA — merge did not complete, tell Claude to retry
          history.push({ role: 'assistant', content: raw });
          history.push({ role: 'user', content: `merge_pull_request returned no merge SHA — the PR was not merged. Check if the PR is still open and mergeable, then retry merge_pull_request with pullNumber=${store.prNumber}.\n\nCurrent mission state:\n${storeSummary(store)}\n\nReturn your next action as JSON only.` });
        } else {
          // Reset history after merge — clears conflict-resolution context so Claude follows normal post-merge flow
          history.length = 0;
          history.push({ role: 'user', content: forOrchestrator(store, tools) });
          history.push({ role: 'assistant', content: raw });
          history.push({ role: 'user', content: `merge_pull_request completed — PR merged successfully. Proceed with post-merge steps: jira_workflow to close the ticket, then delegate to release-notes-writer, then jira_comments to post the notes.\n\nCurrent mission state:\n${storeSummary(store)}\n\nReturn your next action as JSON only.` });
        }
      } else {
        history.push({ role: 'assistant', content: raw });
        history.push({ role: 'user', content: `${decision.tool} completed.\n\nCurrent mission state:\n${storeSummary(store)}\n\nReturn your next action as JSON only.` });
      }
    }

    // ── Delegate to specialist ────────────────────────────────────────
    if (decision.action === 'delegate') {
      // Normalize combined "claude/code-refactorer" format → separate model + skill
      if (decision.model?.includes('/') && !decision.skill) {
        const slash = decision.model.indexOf('/');
        decision.skill = decision.model.slice(slash + 1);
        decision.model = decision.model.slice(0, slash);
      }
      // Guard: reject if model or skill missing — nudge orchestrator to resend
      if (!decision.model || !decision.skill) {
        history.push({ role: 'assistant', content: raw });
        history.push({ role: 'user', content: `Invalid delegate — both "model" and "skill" are required. Example: {"action":"delegate","model":"claude","skill":"release-notes-writer","reason":"..."}. Return a valid JSON action now.` });
        continue;
      }
      // Guard: test-evaluator is unnecessary — CI result is binary, decide directly
      if (decision.skill === 'test-evaluator') {
        const status = store.buildResult?.status ?? 'UNKNOWN';
        const syntheticResult = JSON.stringify(
          status === 'SUCCESS'
            ? { decision: 'merge',  reason: 'CI passed' }
            : { decision: 'hold',   reason: `CI ${status} — human review required` }
        );
        persistDelegateResult(store, 'test-evaluator', syntheticResult);
        history.push({ role: 'assistant', content: raw });
        history.push({ role: 'user', content: `test-evaluator completed.\n\nCurrent mission state:\n${storeSummary(store)}\n\nReturn your next action as JSON only.` });
        continue;
      }
      // Guard: code-reviewer requires run_tests to have passed first
      if (decision.skill === 'code-reviewer' && store.tests && !store.testMaxReached) {
        const noResults = !store.testResults;
        const lowCoverage = store.testResults && (store.testResults.coverage ?? 0) < 70;
        if (noResults || lowCoverage) {
          const cov = store.testResults?.coverage ?? 'unknown';
          const reason = noResults
            ? 'tests have not been run yet — call run_tests first'
            : `coverage is ${cov}% (below 70%) — re-delegate to gpt/test-writer`;
          const msg = `BLOCKED: Cannot run code-reviewer — ${reason} (testIterations=${store.testIterations}).`;
          emit(EventTypes.MCP_RESULT, { tool: 'code-reviewer-guard', result: msg });
          history.push({ role: 'assistant', content: raw });
          history.push({ role: 'user', content: `code-reviewer blocked: ${msg}\n\nCurrent mission state:\n${storeSummary(store)}\n\nReturn your next action as JSON only.` });
          continue;
        }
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
      // Orchestrator gets updated store summary, not raw model output
      consecutiveCorrections = 0;
      history.push({ role: 'assistant', content: raw });
      history.push({ role: 'user', content: `${decision.skill} completed.\n\nCurrent mission state:\n${storeSummary(store)}\n\nReturn your next action as JSON only.` });
    }

    // ── Store update (orchestrator writes structured data back) ───────
    if (decision.action === 'store') {
      for (const [key, val] of Object.entries(decision.updates ?? {})) {
        storeWrite(store, key, val);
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
    prUrl:            store.prUrl             ?? null,
    prNumber:         store.prNumber          ?? null,
    deployResult:     store.deployResult      ?? null,
    orchestratorMode: USE_CLOUD_ORCHESTRATOR ? 'cloud' : 'local',
    tokenUsage:       store.tokenUsage,
    error:            `Max steps reached. Pipeline incomplete. Required: ${required}`,
    jiraUrl:          store.jiraUrl           ?? null,
    patchBranch:      store.patchBranch       ?? null,
    ciBuildUrl:       store.buildResult?.url  ?? null,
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

    if (decision.tool === 'prepare_merge') {
      emit(EventTypes.STEP_START, { step: 'prepare-merge', label: 'Merge develop locally — detect conflicts' });
      const patchBranch = store.patchBranch ?? decision.args?.patchBranch;
      const result = await prepareMerge(patchBranch);
      if (result.clean) {
        // No conflicts — branch is already compatible, clear conflict state so merge can proceed
        storeWrite(store, 'mergeConflict', false);
        storeWrite(store, 'conflictResolved', true);
        emit(EventTypes.STEP_DONE, { step: 'prepare-merge', summary: '✓ No conflicts — merge is clean' });
        emit(EventTypes.MCP_RESULT, { tool: 'prepare_merge', result: { clean: true, conflicted: [] } });
        return result;
      }
      const summary = result.conflicted.map((f) => f.path).join(', ');
      emit(EventTypes.STEP_DONE, { step: 'prepare-merge', summary: `⚠ Conflicts in: ${summary}` });
      emit(EventTypes.MCP_RESULT, { tool: 'prepare_merge', result: result });
      return result;
    }

    if (decision.tool === 'push_merge_resolution') {
      emit(EventTypes.STEP_START, { step: 'push-resolution', label: 'Commit and push conflict resolution' });
      const patchBranch = store.patchBranch ?? decision.args?.patchBranch;
      const files = decision.args?.files ?? [];
      const result = await pushResolution(patchBranch, files);
      storeWrite(store, 'conflictResolved', true);
      storeWrite(store, 'mergeConflict', false);
      storeWrite(store, 'conflictedFiles', []); // clear so a future conflict cycle starts fresh
      emit(EventTypes.STEP_DONE, { step: 'push-resolution', summary: `✓ Resolution pushed — SHA: ${result.sha?.slice(0, 8)}` });
      emit(EventTypes.MCP_RESULT, { tool: 'push_merge_resolution', result: result });
      return result;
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

    if (decision.tool === 'fix_ci_failure') {
      emit(EventTypes.STEP_START, { step: 'ci-fix', label: `Fix failing tests (attempt ${(store.ciFixAttempts ?? 0) + 1})` });
      const consoleOutput = store.buildResult?.consoleOutput ?? '';
      const testResults   = store.buildResult?.testResults;

      // Parse failing test file from Jenkins vitest output (e.g. "FAIL src/components/Foo.test.jsx")
      const failMatch      = consoleOutput.match(/\bFAIL\b\s+([\w./\-]+\.test\.[jt]sx?)/);
      const failingFile    = failMatch?.[1] ?? null;
      let   testFileSource = '';
      if (failingFile) {
        try {
          testFileSource = await callTool('get_file_contents', injectRepoArgs('get_file_contents', { path: failingFile }, store));
        } catch {}
      }

      const fixPrompt = [
        '## Jenkins CI Failure — Fix Required',
        '',
        `Branch: ${store.patchBranch}`,
        `Test results: ${testResults ? `${testResults.failed ?? 0} failed, ${testResults.passed ?? 0} passed` : 'unknown'}`,
        '',
        '## Full Jenkins Console Output',
        '```',
        consoleOutput,
        '```',
        failingFile ? `\n## Failing Test File: ${failingFile}\n\`\`\`javascript\n${testFileSource}\n\`\`\`` : '',
        '',
        'The security dependency patches may have changed import paths or API shapes.',
        'Analyse the full console output above to understand exactly what failed and why.',
        'Fix the failing test(s). Return:\nREASONING: <what broke and why>\nTESTS: <complete fixed test file>',
      ].filter(Boolean).join('\n');

      const isMockRun = process.env.MOCK_LLM === 'true';
      let fixedTests = null;

      if (isMockRun) {
        emit(EventTypes.AGENT_THINKING, { model: 'mock', skill: 'ci-fix' });
        fixedTests = failingFile
          ? `import { describe, it, expect } from 'vitest';\ndescribe('mock fix', () => {\n  it('passes after patch', () => expect(true).toBe(true));\n  it('covers branch A', () => expect(1 + 1).toBe(2));\n  it('covers branch B', () => expect(null ?? 'default').toBe('default'));\n});\n`
          : null;
        emit(EventTypes.AGENT_DONE, { model: 'mock', skill: 'ci-fix', data: 'CI fix written (mock)' });
      } else {
        emit(EventTypes.AGENT_THINKING, { model: 'claude', skill: 'ci-fix' });
        const response = await ModelRouter.askClaude('ci-fix', fixPrompt);
        storeAccumulateTokens(store, 'claude', response?.usage);
        emit(EventTypes.AGENT_DONE, { model: 'claude', skill: 'ci-fix', data: 'CI fix written' });
        ({ code: fixedTests } = splitReasoningAndCode(response.content ?? '', 'TESTS'));
      }

      if (fixedTests && failingFile) {
        await callTool('push_files', {
          owner: GITHUB_OWNER,
          repo: GITHUB_REPO,
          branch: store.patchBranch,
          message: `fix(tests): update tests after security dependency patches [attempt ${(store.ciFixAttempts ?? 0) + 1}]`,
          files: [{ path: failingFile, content: fixedTests }],
        });
      }

      // Reset CI state so trigger_ci_job + poll_ci_job fire again
      store.ciQueueUrl  = null;
      store.buildResult = null;
      store.ciFixAttempts = (store.ciFixAttempts ?? 0) + 1;

      const summary = failingFile
        ? `Fix pushed for ${failingFile} (attempt ${store.ciFixAttempts}) — re-trigger CI`
        : `No failing test file identified — re-trigger CI anyway (attempt ${store.ciFixAttempts})`;
      emit(EventTypes.STEP_DONE, { step: 'ci-fix', summary });
      emit(EventTypes.MCP_RESULT, { tool: 'fix_ci_failure', result: summary });
      return { fixed: true, attempt: store.ciFixAttempts };
    }

    // ── Local filesystem read — bypasses GitHub MCP when LOCAL_REPO_PATH is set ──
    // Skip local override when ref is specified — caller needs a specific branch from GitHub
    if (decision.tool === 'get_file_contents' && process.env.LOCAL_REPO_PATH && !decision.args?.ref) {
      const result = await readLocalFile(decision.args?.path ?? '', emit);
      emit(EventTypes.MCP_RESULT, { tool: 'get_file_contents', result: truncate(result) });
      return result;
    }

    let args = injectRepoArgs(decision.tool, decision.args, store);
    // Strip assignee — Claude hallucinates user IDs; Jira defaults to unassigned
    if (decision.tool === 'jira_issues') {
      const { assignee, ...rest } = args;
      args = rest;
    }
    // Auto-inject versioned deps for audit — orchestrator only knows names, not versions
    if (decision.tool === 'audit_nodejs_dependencies' && store?.dependencies) {
      args = { dependencies: store.dependencies };
    }
    // Auto-inject file content — model can't reliably embed large code in its response
    if (decision.tool === 'push_files') {
      if (!store.packageJsonPatched) {
        throw new Error('push_files blocked: packageJsonPatched is not set. Ensure vulnerability-analyst ran and produced patch decisions before calling push_files.');
      }
      // Auto-create the patch branch if the LLM skipped create_branch
      if (!store.patchBranch) {
        const ts = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 15);
        const mode = USE_CLOUD_ORCHESTRATOR ? 'cloud' : 'local';
        const branch = `octopus/security-patch-${ts}-${mode}`;
        emit(EventTypes.STEP_START, { step: 'create_branch', label: 'Create branch' });
        await callTool('create_branch', injectRepoArgs('create_branch', { branch }, store));
        storeWrite(store, 'patchBranch', branch);
        emit(EventTypes.STEP_DONE, { step: 'create_branch', summary: `✓ Branch: ${branch}` });
      }
      // Always push to server-assigned patch branch — never let the LLM push to develop or anywhere else
      args = { ...args, branch: store.patchBranch, files: [{ path: 'package.json', content: store.packageJsonPatched }] };
    }

    // Wrap key visibility tools in step cards so the UI shows progress after Claude
    const stepLabels = {
      create_branch:             'Create branch',
      push_files:                'Push patches',
      create_pull_request:       'Open pull request',
      merge_pull_request:        'Merge pull request',
      audit_nodejs_dependencies: 'Security scan',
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
      if (stepLabel) emit(EventTypes.STEP_DONE, { step: decision.tool, summary: `✗ ${err.message}`, failed: true });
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

// ─── Delegate to specialist model ─────────────────────────────────────────────

async function executeDelegate(decision, store, emit) {
  const skillLabels = {
    'vulnerability-analyst': 'Triage vulnerabilities',
    'test-evaluator':        'Evaluate build result',
    'release-notes-writer':  'Write release notes',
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
      response = await ModelRouter.askGPT(decision.skill, context);
    }

    const result = response?.content ?? response;
    storeAccumulateTokens(store, decision.model, response?.usage);

    emit(EventTypes.AGENT_DONE, { model: decision.model, skill: decision.skill, data: truncate(result) });
    emit(EventTypes.STEP_DONE, { step: decision.skill, summary: `${decision.model}/${decision.skill} complete` });
    return result;
  } catch (err) {
    emit(EventTypes.AGENT_DONE, { model: decision.model, skill: decision.skill, data: `ERROR: ${err.message}` });
    emit(EventTypes.STEP_DONE, { step: decision.skill, summary: `✗ ${decision.model}/${decision.skill} failed: ${err.message}`, failed: true });
    throw err;
  }
}

async function buildDelegateContext(skill, store) {
  switch (skill) {
    case 'vulnerability-analyst': return forVulnerabilityAnalyst(store);
    case 'release-notes-writer':  return forReleaseNotesWriter(store);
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
        // Security flow: parse as package.json
        try {
          const pkg = JSON.parse(text);
          const deps = { ...pkg.dependencies, ...pkg.devDependencies };
          console.error('[get_file_contents] parsed dependencies:', JSON.stringify(deps));
          storeWrite(store, 'dependencies', deps);
          storeWrite(store, 'packageJsonRaw', text);
        } catch { /* non-JSON file — skip */ }
        break;
      }
      case 'audit_nodejs_dependencies': {
        console.error('[audit] dependencies passed:', JSON.stringify(store.dependencies));
        console.error('[audit] result type:', typeof result, '| isArray:', Array.isArray(result), '| preview:', String(result).slice(0, 120));
        const auditJson = typeof result === 'string' ? JSON.parse(result) : result;
        const vulns = Array.isArray(auditJson) ? parseAdvisoryArray(auditJson) : parseAuditJson(auditJson);
        console.error('[audit] parsed vulns count:', vulns.length, '| packages:', vulns.map(v => v.package));
        storeWrite(store, 'vulnerabilities', vulns);
        break;
      }
      case 'jira_issues': {
        const raw = typeof result === 'string' ? result : JSON.stringify(result);
        const keyMatch = raw.match(/\*\*Key\*\*:\s*([A-Z][A-Z0-9]*-\d+)/);
        if (keyMatch) {
          storeWrite(store, 'jiraKey', keyMatch[1]);
          storeWrite(store, 'jiraUrl', `${process.env.JIRA_BASE_URL}/browse/${keyMatch[1]}`);
        }
        break;
      }
      case 'jira_comments': {
        if (result) storeWrite(store, 'jiraCommentPosted', true);
        break;
      }
      case 'create_branch': {
        const raw = typeof result === 'string' ? JSON.parse(result) : result;
        const branchName = raw?.ref?.replace('refs/heads/', '') ?? raw?.name ?? 'octopus/security-patch';
        storeWrite(store, 'patchBranch', store.patchBranch ?? branchName);
        break;
      }
      case 'push_files': {
        if (store.analystDecisions) {
          const patches = store.analystDecisions
            .filter((d) => d.action === 'patch')
            .map((d) => ({ package: d.package, from: store.dependencies?.[d.package], to: d.targetVersion }));
          storeWrite(store, 'patchedPackages', patches);
        }
        // If Claude pushed files to resolve a merge conflict, mark it resolved
        if (store.mergeConflict) {
          storeWrite(store, 'conflictResolved', true);
          storeWrite(store, 'mergeConflict', false);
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
      case 'merge_pull_request': {
        const raw = typeof result === 'string' ? JSON.parse(result) : result;
        storeWrite(store, 'mergeSha', raw?.sha);
        if (store.jiraKey) await jiraTransition(store.jiraKey, 'Done', emit);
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
  } catch (err) {
    console.error('[persistToolResult] ERROR in', tool, ':', err.message);
  }
}

function persistDelegateResult(store, skill, raw) {
  try {
    const stripped = stripJson(raw);
    switch (skill) {
      case 'vulnerability-analyst': {
        const decisions = JSON.parse(stripped);
        storeWrite(store, 'analystDecisions', decisions);
        const patches = decisions
          .filter((d) => d.action === 'patch')
          .map((d) => ({ package: d.package, from: store.dependencies?.[d.package], to: d.targetVersion }));
        // Pre-build the patched package.json so orchestrator can call push_files directly
        if (store.packageJsonRaw) {
          try {
            const pkg = JSON.parse(store.packageJsonRaw);
            for (const { package: name, to } of patches) {
              if (pkg.dependencies?.[name]) pkg.dependencies[name] = to;
              if (pkg.devDependencies?.[name]) pkg.devDependencies[name] = to;
            }
            storeWrite(store, 'packageJsonPatched', JSON.stringify(pkg, null, 2));
          } catch { /* non-fatal */ }
        }
        break;
      }
      case 'test-evaluator': {
        storeWrite(store, 'evalDecision', JSON.parse(stripped));
        break;
      }
      case 'release-notes-writer': {
        storeWrite(store, 'releaseNotes', raw);
        break;
      }
    }
  } catch {
    // Non-fatal
  }
}

// ─── Auto prepare_merge ───────────────────────────────────────────────────────
// Called when the model keeps calling done/blocked during conflict resolution.
// prepare_merge is deterministic — no reason to ask the model to call it.
// After running it, history is seeded with only the resolution task Claude needs to solve.

async function autoRunPrepareMerge(store, history, emit) {
  if (store.conflictedFiles?.length) {
    // Already ran — just re-inject the markers
    const conflictContent = store.conflictedFiles.map((f) => `### ${f.path}\n\`\`\`\n${f.content}\n\`\`\``).join('\n\n');
    history.push({ role: 'user', content: `CONFLICT RESOLUTION — prepare_merge already ran. Here are the conflicted files:\n\n${conflictContent}\n\nCall push_merge_resolution with the fully resolved content — remove ALL conflict markers (<<<<<<<, =======, >>>>>>>). Keep security dependency version bumps from the patch side; keep non-security values (version strings, changelogs) from the develop side.\n\nArgs: { "files": [{ "path": "<file>", "content": "<resolved content>" }] }\n\nThen call merge_pull_request with pullNumber=${store.prNumber}.\n\nReturn your next action as JSON: {"action":"tool","tool":"push_merge_resolution","args":{...},"reason":"..."}` });
    return;
  }
  // Run prepare_merge now
  emit(EventTypes.STEP_START, { step: 'prepare-merge', label: 'Merge develop locally — detect conflicts' });
  try {
    const mergeResult = await prepareMerge(store.patchBranch);
    if (mergeResult.clean) {
      storeWrite(store, 'mergeConflict', false);
      storeWrite(store, 'conflictResolved', true);
      emit(EventTypes.STEP_DONE, { step: 'prepare-merge', summary: '✓ No conflicts — merge is clean' });
      history.push({ role: 'user', content: `prepare_merge ran automatically — no conflicts found, merge is clean. Call merge_pull_request with pullNumber=${store.prNumber}.\n\nReturn your next action as JSON: {"action":"tool","tool":"merge_pull_request","args":{"pullNumber":${store.prNumber}},"reason":"..."}` });
    } else {
      storeWrite(store, 'conflictedFiles', mergeResult.conflicted);
      const summary = mergeResult.conflicted.map((f) => f.path).join(', ');
      emit(EventTypes.STEP_DONE, { step: 'prepare-merge', summary: `⚠ Conflicts in: ${summary}` });
      const conflictContent = mergeResult.conflicted.map((f) => `### ${f.path}\n\`\`\`\n${f.content}\n\`\`\``).join('\n\n');
      history.push({ role: 'user', content: `CONFLICT RESOLUTION — prepare_merge ran automatically. Here are the conflicted files:\n\n${conflictContent}\n\nCall push_merge_resolution with the fully resolved content — remove ALL conflict markers (<<<<<<<, =======, >>>>>>>). Keep security dependency version bumps from the patch side; keep non-security values (version strings, changelogs) from the develop side.\n\nArgs: { "files": [{ "path": "<file>", "content": "<resolved content>" }] }\n\nThen call merge_pull_request with pullNumber=${store.prNumber}.\n\nReturn your next action as JSON: {"action":"tool","tool":"push_merge_resolution","args":{...},"reason":"..."}` });
    }
  } catch (err) {
    emit(EventTypes.STEP_DONE, { step: 'prepare-merge', summary: `✗ ${err.message}` });
    history.push({ role: 'user', content: `prepare_merge failed: ${err.message}. Retry or report blocked.\n\nReturn your next action as JSON only.` });
  }
}

// ─── Audit result parsers ─────────────────────────────────────────────────────

function parseAdvisoryArray(advisories) {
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
  const order = { critical: 0, high: 1, moderate: 2, low: 3 };
  const vulns = [];
  for (const [pkgName, data] of Object.entries(auditJson.vulnerabilities ?? {})) {
    vulns.push({
      package: pkgName,
      severity: data.severity,
      via: (data.via || []).map((v) => (typeof v === 'string' ? v : v.title || v.name)),
      fixAvailable: !!data.fixAvailable,
      fixedIn: typeof data.fixAvailable === 'object' ? data.fixAvailable.version : null,
      range: data.range,
    });
  }
  return vulns.sort((a, b) => (order[a.severity] ?? 9) - (order[b.severity] ?? 9));
}

// ─── Entry point ──────────────────────────────────────────────────────────────

const flow = 'security';
const goal = process.argv.find(a => a.startsWith('--goal='))?.split('=').slice(1).join('=')
  ?? 'Scan the SkyRoute repository for vulnerable dependencies, triage them, apply patches, raise a PR, verify CI passes, and merge.';

const store = createMissionStore({ flow, goal });

async function main() {
  await init(['github', 'jira', 'security-audit']);
  try {
    await runAgentFlow(store);
  } finally {
    await shutdown();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => { console.error(err); process.exit(1); });
}
