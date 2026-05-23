/**
 * MissionStore — single source of truth for an agentic run.
 *
 * Every model reads context from here (via ContextBuilder) and writes
 * its output back here. No model sees another model's raw conversation.
 *
 * Slots are typed and named. The orchestrator reads store.summary() —
 * a compact state digest — not raw tool output or conversation history.
 */
export function createMissionStore(overrides = {}) {
  const store = {
    // ── Identity ──────────────────────────────────────────────────────
    runId: `run-${Date.now()}`,
    goal: null,
    flow: null,           // 'security' | 'refactor' | 'agent'
    startedAt: new Date().toISOString(),

    // ── Phase tracking ────────────────────────────────────────────────
    // Phases: SCAN → TRIAGE → PATCH → REVIEW → MERGE → DONE
    phase: 'SCAN',
    completedPhases: [],

    // ── SCAN artifacts ────────────────────────────────────────────────
    dependencies: null,         // { axios: '0.21.1', ... }
    packageJsonRaw: null,       // full package.json text — needed for push_files
    packageJsonPatched: null,   // patched package.json text — ready to push
    vulnerabilities: null,      // parsed advisory array from audit tool

    // ── TRIAGE artifacts ──────────────────────────────────────────────
    // Written by: claude/vulnerability-analyst
    analystDecisions: null,     // [{ package, action, targetVersion, reason, ... }]
    jiraKey: null,              // e.g. 'OCTOPUS1-14'
    jiraUrl: null,

    // ── PATCH artifacts ───────────────────────────────────────────────
    patchBranch: null,          // 'octopus/security-patch-<runId>'
    patchedPackages: null,      // [{ package, from, to }]

    // ── REVIEW artifacts ──────────────────────────────────────────────
    prNumber: null,
    prUrl: null,
    ciQueueUrl: null,           // Jenkins CI queue URL (Location header from trigger)
    buildResult: null,          // { status, url, duration, testResults, consoleOutput }
    ciFixAttempts: 0,           // how many times GPT has tried to fix failing CI tests
    jiraCommentPosted: false,   // true after jira_comments successfully called
    mergeConflict: false,       // true when merge_pull_request fails due to conflict
    conflictResolved: false,    // true after push_files resolves the conflict
    conflictedFiles: [],        // populated after prepare_merge runs — [{path, content}]

    // ── MERGE artifacts ───────────────────────────────────────────────
    // Written by: claude/test-evaluator
    evalDecision: null,         // { decision: 'merge'|'hold'|'reject', reason }
    mergeSha: null,

    // ── REFACTOR artifacts ────────────────────────────────────────────
    jiraDescription: null,      // full ticket description — extracted from Jira story
    targetFile: null,           // derived from Jira ticket by orchestrator
    originalCode: null,
    reviewIterations: 0,        // how many times Claude has re-refactored after review
    // Written by: claude/code-refactorer
    refactoredCode: null,
    extraFiles: null,           // [{ path, content }] — additional files for extraction tasks (e.g. modified App.jsx)
    // Written by: gemini/code-reviewer
    reviewFeedback: null,       // { approved, issues, suggestions }
    reviewMaxReached: false,    // true when iterations >= 2 and still not approved
    // Written by: gpt/test-writer
    tests: null,
    // Written by: run_tests local tool
    testResults: null,          // { passed, failed, coverage, failingTests, uncoveredLines }
    testIterations: 0,          // how many times GPT has re-written tests for coverage
    testMaxReached: false,      // true when testIterations >= 2 and coverage still < threshold
    refactorCommitSha: null,    // set after push_files succeeds

    // ── CD artifacts ──────────────────────────────────────────────────
    cdQueueUrl: null,           // Jenkins queue URL returned by triggerCdJob
    cdBuildUrl: null,           // resolved Jenkins build URL
    deployResult: null,         // { status, apiUrl, uiUrl, lambdaArn, buildDuration }

    // ── Release ───────────────────────────────────────────────────────
    // Written by: claude/release-notes-writer
    releaseNotes: null,

    // ── Token usage (accumulated across all model calls) ─────────────
    tokenUsage: {
      orchestrator: { inputTokens: 0, outputTokens: 0, model: 'gpt-oss:20b' },
      claude:       { inputTokens: 0, outputTokens: 0, model: null },
      gemini:       { inputTokens: 0, outputTokens: 0, model: null },
      gpt:          { inputTokens: 0, outputTokens: 0, model: null },
    },

    // ── Model reasoning (for Jira comments) ──────────────────────────
    claudeReasoning: null,      // extracted from code-refactorer output
    gptReasoning: null,         // extracted from test-writer output

    // ── Event log (drives UI) ─────────────────────────────────────────
    events: [],

    ...overrides,
  };

  return store;
}

/**
 * Accumulate token usage for a named model slot.
 * model: 'orchestrator' | 'claude' | 'gemini' | 'gpt'
 */
export function storeAccumulateTokens(store, model, usage) {
  const slot = store.tokenUsage[model];
  if (!slot || !usage) return;
  slot.inputTokens  += usage.inputTokens  ?? 0;
  slot.outputTokens += usage.outputTokens ?? 0;
  if (usage.model) slot.model = usage.model;
}

/**
 * Write a typed artifact back to the store and advance the phase if complete.
 */
export function storeWrite(store, key, value) {
  if (!(key in store)) throw new Error(`MissionStore: unknown key "${key}"`);
  store[key] = value;

  // Auto-advance phase based on which artifacts are now populated
  if (store.phase === 'SCAN' && store.vulnerabilities !== null) {
    advancePhase(store, 'TRIAGE');
  } else if (store.phase === 'TRIAGE' && store.analystDecisions !== null) {
    advancePhase(store, 'PATCH');
  } else if (store.phase === 'PATCH' && store.patchBranch !== null && store.patchedPackages !== null) {
    advancePhase(store, 'REVIEW');
  } else if (store.phase === 'REVIEW' && store.buildResult !== null) {
    advancePhase(store, 'MERGE');
  } else if (store.phase === 'MERGE' && store.evalDecision !== null) {
    advancePhase(store, 'DONE');
  }
}

/**
 * Compact state digest for the orchestrator.
 * Gives gpt-oss:20b "what's been done" without raw tool output.
 */
export function storeSummary(store) {
  const lines = [
    `Phase: ${store.phase}`,
    `Completed phases: ${store.completedPhases.join(' → ') || 'none'}`,
    '',
    ...completedLines(store),
    '',
    `Next required step: ${nextStep(store)}`,
  ];
  return lines.join('\n');
}

// ── Completed artifact summaries ──────────────────────────────────────────────

const dependenciesSummary  = (s) => s.dependencies    && `✓ Dependencies read: ${Object.keys(s.dependencies).join(', ')}`;
const vulnsSummary         = (s) => s.vulnerabilities && `✓ Vulnerabilities audited: ${s.vulnerabilities.length} found (${s.vulnerabilities.filter((v) => v.severity === 'high' || v.severity === 'critical').length} high/critical)`;
const triagedSummary       = (s) => s.analystDecisions && `✓ Triage complete: ${s.analystDecisions.filter((d) => d.action === 'patch').length} to patch — ${s.analystDecisions.filter((d) => d.action === 'patch').map((d) => `${d.package}@${d.targetVersion}`).join(', ')}`;
const jiraSummary          = (s) => s.jiraKey         && `✓ Jira ticket: ${s.jiraKey}`;
const branchSummary        = (s) => s.patchBranch     && `✓ Branch: ${s.patchBranch}`;
const patchedSummary       = (s) => s.patchedPackages && `✓ Patches pushed`;
const prSummary            = (s) => s.prNumber        && `✓ PR: #${s.prNumber} — ${s.prUrl}`;
const buildSummary         = (s) => s.buildResult     && `${s.buildResult.status === 'FAILURE' ? '✗' : '✓'} Build: ${s.buildResult.status}${s.ciFixAttempts > 0 ? ` (fix attempts: ${s.ciFixAttempts})` : ''}`;
const jiraCommentSummary   = (s) => s.jiraCommentPosted && `✓ Jira comment posted`;
const conflictSummary      = (s) => s.mergeConflict   && `⚠ Merge conflict detected — call prepare_merge (no args) to get conflicted files with conflict markers, then call push_merge_resolution with resolved content, then retry merge_pull_request`;
const conflictResolvedSummary = (s) => s.conflictResolved && !s.mergeSha && `✓ Conflict resolved — call merge_pull_request now`;
const mergeSummary         = (s) => s.mergeSha        && `✓ Merged: ${s.mergeSha}`;
const deployTriggeredSummary = (s) => s.cdBuildUrl   && `✓ CD job triggered: ${s.cdBuildUrl}`;
const deployResultSummary  = (s) => {
  if (!s.deployResult) return null;
  const parts = [];
  if (s.deployResult.uiUrl)   parts.push(`UI → ${s.deployResult.uiUrl}`);
  if (s.deployResult.apiUrl)  parts.push(`API → ${s.deployResult.apiUrl}`);
  if (!parts.length && s.deployResult.buildUrl) parts.push(`CD build → ${s.deployResult.buildUrl}`);
  return `✓ Deployed: ${parts.join(' | ')}`;
};
const releaseNotesSummary  = (s) => s.releaseNotes    && `✓ Release notes written`;

const jiraReadSummary      = (s) => s.jiraDescription && (
  s.targetFile
    ? `✓ Jira story read: ${s.jiraKey} — target: ${s.targetFile}`
    : `✓ Jira story read: ${s.jiraKey} — description:\n${s.jiraDescription}`
);
const originalCodeSummary  = (s) => s.originalCode   && `✓ File read: ${s.targetFile} (${s.originalCode.split('\n').length} lines)`;
const refactoredSummary    = (s) => s.refactoredCode && `✓ Refactored by Claude (iteration ${s.reviewIterations + 1})`;
const reviewedSummary      = (s) => s.reviewFeedback && `✓ Reviewed by Gemini — approved: ${s.reviewFeedback.approved}, issues: ${s.reviewFeedback.issues?.length ?? 0}${s.reviewMaxReached ? ' [max iterations reached — proceeding to PR]' : ''}`;
const testsSummary         = (s) => s.tests          && `✓ Tests written by GPT`;
const testsRunSummary      = (s) => s.testResults    && `✓ Tests run: ${s.testResults.passed} passed, ${s.testResults.failed} failed — coverage: ${s.testResults.coverage}%${s.testMaxReached ? ' [max iterations — proceeding to PR]' : ''}`;

function completedLines(store) {
  const fns = store.flow === 'refactor'
    ? [jiraReadSummary, originalCodeSummary, refactoredSummary, reviewedSummary, testsSummary, testsRunSummary, branchSummary, prSummary]
    : [dependenciesSummary, vulnsSummary, triagedSummary, jiraSummary, branchSummary, patchedSummary, prSummary, buildSummary, jiraCommentSummary, conflictSummary, conflictResolvedSummary, mergeSummary, deployTriggeredSummary, deployResultSummary, releaseNotesSummary];
  return fns.map((fn) => fn(store)).filter(Boolean);
}

// ── Next step hints ───────────────────────────────────────────────────────────

const needsDependencies    = (s) => !s.dependencies      && 'call get_file_contents to read package.json';
const needsVulnScan        = (s) => !s.vulnerabilities   && 'call audit_nodejs_dependencies with the dependencies';
const needsTriage          = (s) => !s.analystDecisions  && 'delegate to claude/vulnerability-analyst';
const needsJira            = (s) => !s.jiraKey           && 'call jira_issues (issueType must be "Task")';
const needsBranch          = (s) => !s.patchBranch       && 'call create_branch — use branch name octopus/security-patch-YYYYMMDD-HHMMSS with actual date/time';
const needsPush            = (s) => !s.patchedPackages   && `call push_files to branch "${s.patchBranch}" — server fills file content, just pass the branch name`;
const needsCiTrigger       = (s) => s.patchedPackages && !s.ciQueueUrl && !s.buildResult && 'call trigger_ci_job to start Jenkins CI build — CI must pass BEFORE raising a PR';
const needsCiPoll          = (s) => s.ciQueueUrl && !s.buildResult && 'call poll_ci_job to wait for CI result';
// Fix up to 2 times before giving up; each fix resets ciQueueUrl+buildResult so trigger+poll re-run
const needsCiFix           = (s) => s.buildResult?.status === 'FAILURE' && (s.ciFixAttempts ?? 0) < 2 && 'call fix_ci_failure — GPT will fix the failing tests, then call trigger_ci_job and poll_ci_job again';
// Hold path: CI failed after all fix attempts — post to Jira then stop (no PR raised)
const ciExhausted          = (s) => s.buildResult?.status === 'FAILURE' && (s.ciFixAttempts ?? 0) >= 2;
const needsHoldComment     = (s) => ciExhausted(s) && !s.jiraCommentPosted && `call jira_comments to post CI failure on ticket ${s.jiraKey} — include branch name ${s.patchBranch} so a human can investigate`;
const needsHoldDone        = (s) => ciExhausted(s) && s.jiraCommentPosted  && 'call done — pipeline complete (hold path: CI failed after 2 fix attempts, no PR raised, human review required)';
// PR only raised after CI passes
const needsPR              = (s) => s.buildResult?.status === 'SUCCESS' && !s.prNumber && 'call create_pull_request with head=<branch>, base=develop';

const needsConflictResolve = (s) => s.mergeConflict && !s.conflictResolved && (
  s.conflictedFiles?.length
    ? `merge conflict — prepare_merge already ran and returned ${s.conflictedFiles.length} conflicted file(s). Call push_merge_resolution with the resolved content (no conflict markers), then retry merge_pull_request`
    : 'merge conflict detected — call prepare_merge (no args) to get conflicted files with conflict markers, then call push_merge_resolution with resolved content, then retry merge_pull_request'
);
const needsMerge           = (s) => s.buildResult?.status === 'SUCCESS' && s.prNumber && !s.mergeSha && !s.mergeConflict && 'call merge_pull_request';
const needsMergeRetry      = (s) => s.buildResult?.status === 'SUCCESS' && s.prNumber && !s.mergeSha && s.conflictResolved && 'conflict resolved — call merge_pull_request again';
const needsCdTrigger       = (s) => s.mergeSha && !s.cdQueueUrl && 'call trigger_cd_job — pass commitSha, prNumber, jiraKey';
const needsCdPoll          = (s) => s.cdQueueUrl && !s.deployResult && 'call poll_cd_job — wait for Jenkins CD to complete and get deploy URLs';
const needsReleaseNotes    = (s) => s.deployResult && !s.releaseNotes && 'delegate to claude/release-notes-writer';
const needsReleaseComment  = (s) => s.releaseNotes && !s.jiraCommentPosted && `call jira_comments to post the release notes to Jira ticket ${s.jiraKey}`;
const allDone              = ()  => 'call done ��� pipeline complete';

export function nextStep(store) {
  return store.flow === 'refactor' ? nextStepRefactor(store) : nextStepSecurity(store);
}

function nextStepSecurity(store) {
  return (
    needsConflictResolve(store) ||                                                 // conflict overrides everything
    needsDependencies(store) || needsVulnScan(store)   || needsTriage(store)    ||
    needsJira(store)         || needsBranch(store)      || needsPush(store)      ||
    needsCiTrigger(store)    || needsCiPoll(store)      || needsCiFix(store)     ||
    needsHoldComment(store)  || needsHoldDone(store)    ||                         // hold path
    needsPR(store)           ||
    needsMerge(store)        || needsMergeRetry(store)  ||
    needsCdTrigger(store)    || needsCdPoll(store)      ||
    needsReleaseNotes(store) || needsReleaseComment(store) || allDone()
  );
}

// ── Refactor next-step hints ──────────────────────────────────────────────────

const needsJiraRead       = (s) => s.jiraKey && !s.jiraDescription && `call jira_issues with action="get" and issueKey="${s.jiraKey}" to read the story requirements`;
const needsTargetFile     = (s) => s.jiraDescription && !s.targetFile && 'emit a store action with the filename from the Jira ticket description (e.g. App.jsx) — the server resolves the full path automatically';
const needsOriginalCode   = (s) => !s.originalCode   && `call get_file_contents with path="${s.targetFile}"`;
const needsRefactor       = (s) => !s.refactoredCode && 'delegate to claude/code-refactorer';
const needsTests          = (s) => s.refactoredCode && !s.tests && 'delegate to gpt/test-writer';
// NOTE: no needsTestRun for refactor flow — CI runs tests on the branch, not locally
const needsReview         = (s) => s.tests && !s.reviewFeedback
  && 'delegate to gemini/code-reviewer — review refactored code and tests together';
const needsReReview       = (s) => s.reviewFeedback && !s.reviewFeedback.approved && !s.reviewMaxReached
  && 'review not approved — re-delegate to claude/code-refactorer to address issues (tests and coverage will re-run automatically)';
const needsRefactorBranch = (s) => !s.patchBranch
  && s.tests
  && (s.reviewFeedback?.approved || s.reviewMaxReached)
  && 'call create_branch — use branch name octopus/refactor-YYYYMMDD-HHMMSS with actual date/time';
const needsRefactorPush   = (s) => !s.refactorCommitSha && s.patchBranch && `call push_files to branch "${s.patchBranch}" — server fills file content, just pass the branch name`;
const needsRefactorPR     = (s) => !s.prNumber          && s.refactorCommitSha && 'call create_pull_request with head=<branch>, base=develop';
const needsRefactorCi     = (s) => s.prNumber && !s.ciQueueUrl && `call trigger_ci_job with prNumber=${s.prNumber}, branch=${s.patchBranch}, jiraKey=${s.jiraKey}`;
const needsRefactorCiPoll = (s) => s.ciQueueUrl && !s.buildResult && 'call poll_ci_job to wait for Jenkins CI result';
const needsJiraComment    = (s) => s.prNumber && s.buildResult && !s.jiraCommentPosted && 'call jira_comments to post PR link and CI result to the Jira ticket';
const needsPrMerge        = (s) => s.jiraCommentPosted && !s.mergeSha && 'call poll_pr_merged to wait for a human to merge the PR';
const needsCdTriggerRef   = (s) => s.mergeSha && !s.cdQueueUrl && 'call trigger_cd_job to deploy the merged code';
const needsCdPollRef      = (s) => s.cdQueueUrl && !s.deployResult && 'call poll_cd_job to wait for deployment to complete';

function nextStepRefactor(store) {
  return (
    needsJiraRead(store)       || needsTargetFile(store)     ||
    needsRefactor(store)       ||
    needsTests(store)          ||
    needsReview(store)         || needsReReview(store)       ||
    needsRefactorBranch(store) || needsRefactorPush(store)   ||
    needsRefactorPR(store)     || needsRefactorCi(store)     || needsRefactorCiPoll(store) ||
    needsJiraComment(store)    || needsPrMerge(store)        ||
    needsCdTriggerRef(store)   || needsCdPollRef(store)      || allDone()
  );
}

function advancePhase(store, next) {
  store.completedPhases.push(store.phase);
  store.phase = next;
}
