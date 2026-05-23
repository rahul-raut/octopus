import dotenv from 'dotenv';
dotenv.config({ override: true });
import { createMissionContext, logEvent } from '../context/mission-context.js';
import { EventTypes } from '../context/context-schema.js';
import { init, shutdown } from '../mcp/client.js';
import { runSecurityScan } from '../mcp/security-scan.js';
import { createBranch, getFileContents, applyPatchAndPush, pushFiles, createPR, mergePR } from '../mcp/github.js';
import { createSecurityTicket, addComment, transitionTicket } from '../mcp/jira.js';
import { triggerBuild, pollBuild, getConsoleOutput, getTestResults } from '../mcp/jenkins.js';
import { ModelRouter } from '../agents/router/model-router.js';
import {
  forVulnerabilityAnalyst,
  forCodeRefactorer,
  forCodeReviewer,
  forTestWriter,
  forReleaseNotesWriter,
} from '../agents/translator/context-translator.js';

const { GITHUB_OWNER, GITHUB_REPO } = process.env;

// ─── Security Flow ────────────────────────────────────────────────────────────

export async function runSecurityFlow(ctx) {
  const emit = (type, payload) => logEvent(ctx, type, payload);

  // Step 1: Scan
  emit(EventTypes.STEP_START, { step: 'security-scan', label: 'Running npm audit on SkyRoute repo' });
  const scan = await runSecurityScan(GITHUB_OWNER, GITHUB_REPO);
  ctx.security.rawAuditJson = scan.raw;
  ctx.security.vulnerabilities = scan.vulnerabilities;
  emit(EventTypes.STEP_DONE, {
    step: 'security-scan',
    summary: `Found ${scan.totalCount} vulnerabilities (${scan.criticalCount} critical, ${scan.highCount} high)`,
    data: scan.vulnerabilities,
  });

  if (scan.totalCount === 0) {
    emit(EventTypes.STEP_DONE, { step: 'jira-create',    summary: '⚠ Skipped — no vulnerabilities' });
    emit(EventTypes.STEP_DONE, { step: 'analyst',        summary: '⚠ Skipped — no vulnerabilities' });
    emit(EventTypes.STEP_DONE, { step: 'patch',          summary: '⚠ Skipped — no vulnerabilities' });
    emit(EventTypes.STEP_DONE, { step: 'pr',             summary: '⚠ Skipped — no vulnerabilities' });
    emit(EventTypes.STEP_DONE, { step: 'ci',             summary: '⚠ Skipped — no vulnerabilities' });
    emit(EventTypes.STEP_DONE, { step: 'evaluate',       summary: '⚠ Skipped — no vulnerabilities' });
    emit(EventTypes.STEP_DONE, { step: 'merge',          summary: '⚠ Skipped — no vulnerabilities' });
    emit(EventTypes.STEP_DONE, { step: 'release-notes',  summary: '⚠ Skipped — no vulnerabilities' });
    emit(EventTypes.PIPELINE_DONE, { flow: 'security', runId: ctx.runId });
    return ctx;
  }

  // Step 2: Jira ticket — non-fatal, pipeline continues with placeholder
  emit(EventTypes.STEP_START, { step: 'jira-create', label: 'Creating Jira security ticket' });
  const maxSev = scan.criticalCount > 0 ? 'critical' : scan.highCount > 0 ? 'high' : 'moderate';
  let ticket = { key: `OCTOPUS-${ctx.runId.slice(-6).toUpperCase()}`, url: null };
  try {
    ticket = await createSecurityTicket({
      summary: `[Octopus] Security scan: ${scan.totalCount} vulnerabilities in ${GITHUB_REPO}`,
      description: `Automated security scan found ${scan.totalCount} vulnerabilities. Critical: ${scan.criticalCount}, High: ${scan.highCount}. Octopus is triaging and patching automatically.`,
      severity: maxSev,
    });
  } catch (err) {
    emit(EventTypes.MCP_RESULT, { tool: 'jira_issues', error: `Jira unavailable — using placeholder ${ticket.key}: ${err.message}` });
  }
  ctx.security.jiraTicketKey = ticket.key;
  emit(EventTypes.STEP_DONE, { step: 'jira-create', summary: ticket.key, data: ticket });

  // Step 3: Read package.json + Claude triage
  // Read from demo-base — it has the vulnerable packages and is the branch source.
  // Develop may have already-patched versions from a previous run.
  emit(EventTypes.STEP_START, { step: 'analyst', label: 'Claude: triaging vulnerabilities' });
  emit(EventTypes.AGENT_THINKING, { model: 'claude-opus-4-7', skill: 'vulnerability-analyst' });
  const affectedModules = inferAffectedModules(scan.vulnerabilities);
  const currentPkgJson = await getFileContents('package.json', 'demo-base').catch(() => null);
  const analystPrompt = await forVulnerabilityAnalyst(scan.raw, affectedModules, currentPkgJson);
  const analystRaw = (await ModelRouter.askClaude('vulnerability-analyst', analystPrompt)).content;
  let decisions = [];
  try {
    decisions = JSON.parse(stripJson(analystRaw));
  } catch {
    // Claude returned malformed JSON — extract what we can or default all to manual-review
    emit(EventTypes.MCP_RESULT, { tool: 'analyst', error: 'Could not parse Claude response as JSON — defaulting all to manual-review' });
    decisions = scan.vulnerabilities.map((v) => ({ package: v.package, action: 'manual-review', reason: 'Parse error — human review required', targetVersion: null }));
  }
  ctx.security.analystDecisions = decisions;
  emit(EventTypes.AGENT_DONE, { model: 'claude-opus-4-7', skill: 'vulnerability-analyst', data: decisions });
  emit(EventTypes.STEP_DONE, {
    step: 'analyst',
    summary: `${decisions.filter((d) => d.action === 'patch').length} packages to patch`,
    data: decisions,
  });

  // Jira comment — non-fatal
  addComment(ticket.key,
    `Triage complete. Decisions:\n${decisions.map((d) => `- ${d.package}: ${d.action} → ${d.reason}`).join('\n')}`
  ).catch(() => {});

  // Step 4: Branch + patch
  const patchBranch = `octopus/security-patch-${ctx.runId}`;
  ctx.security.patchBranch = patchBranch;
  emit(EventTypes.STEP_START, { step: 'patch', label: `Creating branch and applying patches` });
  await createBranch(patchBranch, 'demo-base');
  const patchDecisions = decisions.filter((d) => d.action === 'patch');
  let changedCount = 0;
  if (patchDecisions.length === 0) {
    emit(EventTypes.STEP_DONE, { step: 'patch', summary: '⚠ No packages to patch — all skipped or manual-review' });
  } else {
    changedCount = await applyPatchAndPush(patchBranch, patchDecisions, currentPkgJson);
    if (changedCount === 0) {
      emit(EventTypes.STEP_DONE, { step: 'patch', summary: '⚠ All packages already at target versions — no changes pushed' });
    } else {
      emit(EventTypes.STEP_DONE, { step: 'patch', summary: `${changedCount} package${changedCount !== 1 ? 's' : ''} patched and pushed` });
    }
  }

  // Step 5: PR — skip if nothing was pushed (GitHub rejects PRs with no diff)
  if (changedCount === 0) {
    const skipReason = patchDecisions.length === 0 ? 'No packages flagged for patching' : 'All packages already at target versions';
    emit(EventTypes.STEP_DONE, { step: 'pr',       summary: `⚠ Skipped — ${skipReason}` });
    emit(EventTypes.STEP_DONE, { step: 'ci',       summary: `⚠ Skipped — no PR to build` });
    emit(EventTypes.STEP_DONE, { step: 'evaluate', summary: `⚠ Skipped — no PR to evaluate` });
    emit(EventTypes.STEP_DONE, { step: 'merge',    summary: `⚠ Skipped — no PR to merge` });
    addComment(ticket.key,
      `Pipeline completed with no patches applied. Reason: ${skipReason}.\n\nAll decisions:\n${decisions.map((d) => `- ${d.package}: ${d.action} — ${d.reason}`).join('\n')}`
    ).catch(() => {});
  } else {
    // Step 5a: Jenkins CI on the branch — before raising PR
    emit(EventTypes.STEP_START, { step: 'ci', label: 'Triggering Jenkins build' });
    let buildResult = { status: 'UNKNOWN', url: null };
    try {
      const { queueUrl } = await triggerBuild(process.env.JENKINS_JOB_NAME, { BRANCH: patchBranch });
      buildResult = await pollBuild(queueUrl);
      const testResults = await getTestResults(buildResult.url).catch(() => null);
      ctx.security.jenkinsBuildUrl = buildResult.url;
      ctx.security.buildResult = buildResult.status;
      const ciIcon = buildResult.status === 'SUCCESS' ? '✓' : '✗';
      const ciFailed = buildResult.status !== 'SUCCESS';
      emit(EventTypes.STEP_DONE, { step: 'ci', summary: `${ciIcon} Build ${buildResult.status}`, failed: ciFailed, data: { buildResult, testResults } });
    } catch (err) {
      buildResult = { status: 'UNKNOWN' };
      emit(EventTypes.STEP_DONE, { step: 'ci', summary: `✗ Jenkins unavailable: ${err.message}`, failed: true });
    }

    // Step 5b: Evaluate — if CI failed, stop here. No PR raised.
    const shouldProceed = buildResult.status === 'SUCCESS';
    emit(EventTypes.STEP_DONE, { step: 'evaluate', summary: shouldProceed ? 'CI passed — raising PR' : `CI ${buildResult.status} — pipeline stopped` });

    if (!shouldProceed) {
      emit(EventTypes.STEP_DONE, { step: 'pr',    summary: `⚠ Skipped — CI ${buildResult.status}` });
      emit(EventTypes.STEP_DONE, { step: 'merge', summary: `⚠ Skipped — CI ${buildResult.status}` });
      addComment(ticket.key,
        `## ⚠️ Pipeline Stopped — CI Failed\n\n**CI result:** ${buildResult.status}\n**Branch:** ${patchBranch}\n\n*No PR raised. Deterministic pipeline cannot auto-fix CI failures. Human review required.*`
      ).catch(() => {});
      emit(EventTypes.PIPELINE_DONE, { flow: 'security', runId: ctx.runId, prUrl: null, error: `CI ${buildResult.status} — pipeline stopped` });
      return;
    }

    // Step 5c: Open PR — only reached if CI passed
    emit(EventTypes.STEP_START, { step: 'pr', label: 'Raising GitHub pull request' });
    let prNumber = null;
    let prUrl = null;
    try {
      ({ prNumber, prUrl } = await createPR({
        head: patchBranch,
        base: 'develop',
        title: `[Octopus] Security: patch ${changedCount} vulnerable dependenc${changedCount !== 1 ? 'ies' : 'y'}`,
        body: buildPRBody(decisions, ticket.key, ticket.url),
      }));
      ctx.security.prUrl = prUrl;
      emit(EventTypes.STEP_DONE, { step: 'pr', summary: prUrl, data: { prNumber, prUrl } });
    } catch (err) {
      emit(EventTypes.STEP_DONE, { step: 'pr',    summary: `✗ PR failed: ${err.message}`, failed: true });
      emit(EventTypes.STEP_DONE, { step: 'merge', summary: '⚠ Skipped — PR creation failed' });
      emit(EventTypes.PIPELINE_DONE, { flow: 'security', runId: ctx.runId, prUrl: null, error: `PR failed: ${err.message}` });
      return;
    }

    // Step 5d: Merge
    emit(EventTypes.STEP_START, { step: 'merge', label: 'Merging pull request' });
    try {
      const mergeResult = await mergePR(prNumber,
        `chore(security): patch ${patchDecisions.length} vulnerabilit${patchDecisions.length !== 1 ? 'ies' : 'y'} [octopus]`
      );
      emit(EventTypes.STEP_DONE, { step: 'merge', summary: `Merged at ${mergeResult.sha}`, data: mergeResult });
      transitionTicket(ticket.key, 'Done').catch(() => {});
    } catch (err) {
      emit(EventTypes.STEP_DONE, { step: 'merge', summary: `✗ Merge failed: ${err.message}`, failed: true });
      emit(EventTypes.STEP_DONE, { step: 'release-notes', summary: '⚠ Skipped — merge failed' });
      emit(EventTypes.PIPELINE_DONE, { flow: 'security', runId: ctx.runId, prUrl, error: `Merge failed: ${err.message}` });
      return;
    }
  }

  // Step 6: Release notes — only reached when merge succeeded
  emit(EventTypes.STEP_START, { step: 'release-notes', label: 'Claude: generating release notes' });
  emit(EventTypes.AGENT_THINKING, { model: 'claude-opus-4-7', skill: 'release-notes-writer' });
  try {
    const currentPkg = currentPkgJson ? JSON.parse(currentPkgJson) : {};
    const patchedPackages = decisions.filter((d) => d.action === 'patch').map((d) => ({
      package:       d.package,
      fromVersion:   currentPkg.dependencies?.[d.package] ?? currentPkg.devDependencies?.[d.package] ?? '?',
      targetVersion: d.targetVersion,
      severity:      scan.vulnerabilities.find((v) => v.package === d.package)?.severity,
      module:        d.moduleContext,
    }));
    const notesPrompt = await forReleaseNotesWriter(decisions, patchedPackages, null);
    const releaseNotes = (await ModelRouter.askClaude('release-notes-writer', notesPrompt)).content;
    ctx.security.releaseNotes = releaseNotes;
    emit(EventTypes.AGENT_DONE, { model: 'claude-opus-4-7', skill: 'release-notes-writer', data: { releaseNotes } });
    addComment(ticket.key, releaseNotes).catch(() => {});
    emit(EventTypes.STEP_DONE, { step: 'release-notes', summary: 'Release notes added to Jira ticket' });
  } catch (err) {
    emit(EventTypes.STEP_DONE, { step: 'release-notes', summary: `✗ Failed: ${err.message}` });
  }

  emit(EventTypes.PIPELINE_DONE, { flow: 'security', runId: ctx.runId, prUrl: ctx.security.prUrl });
  return ctx;
}

// ─── Refactor Flow ────────────────────────────────────────────────────────────

export async function runRefactorFlow(ctx, targetFile = 'cart.js', moduleName = 'cart') {
  const emit = (type, payload) => logEvent(ctx, type, payload);

  // Step 1: Read the file via GitHub MCP
  emit(EventTypes.STEP_START, { step: 'read-file', label: `Reading ${targetFile} from repo` });
  const originalCode = await getFileContents(targetFile);
  ctx.refactor.originalCode = originalCode;
  ctx.refactor.targetFile = targetFile;
  emit(EventTypes.STEP_DONE, { step: 'read-file', summary: `Read ${originalCode.split('\n').length} lines` });

  // Step 2: Claude refactors
  emit(EventTypes.STEP_START, { step: 'refactor', label: 'Claude: refactoring code' });
  emit(EventTypes.AGENT_THINKING, { model: 'claude-opus-4-7', skill: 'code-refactorer' });
  const refactorPrompt = await forCodeRefactorer(originalCode, moduleName);
  const refactoredCode = (await ModelRouter.askClaude('code-refactorer', refactorPrompt)).content;
  ctx.refactor.refactoredCode = refactoredCode;
  emit(EventTypes.AGENT_DONE, { model: 'claude-opus-4-7', skill: 'code-refactorer', data: { refactoredCode } });
  emit(EventTypes.STEP_DONE, { step: 'refactor', summary: 'Refactor complete' });

  // Step 3: Gemini reviews
  emit(EventTypes.STEP_START, { step: 'review', label: 'Gemini: reviewing refactored code' });
  emit(EventTypes.AGENT_THINKING, { model: 'gemini-2.0-flash', skill: 'code-reviewer' });
  const reviewPrompt = await forCodeReviewer(originalCode, refactoredCode, moduleName, null);
  const reviewRaw = (await ModelRouter.askGemini('code-reviewer', reviewPrompt)).content;
  const reviewFeedback = JSON.parse(stripJson(reviewRaw));
  ctx.refactor.reviewFeedback = reviewFeedback;
  emit(EventTypes.AGENT_DONE, { model: 'gemini-2.0-flash', skill: 'code-reviewer', data: reviewFeedback });
  emit(EventTypes.STEP_DONE, { step: 'review', summary: reviewFeedback.approved ? 'Approved' : 'Rejected', data: reviewFeedback });

  // Step 4: GPT writes tests
  emit(EventTypes.STEP_START, { step: 'tests', label: 'GPT-4o: writing tests' });
  emit(EventTypes.AGENT_THINKING, { model: 'gpt-4o', skill: 'test-writer' });
  const testPrompt = await forTestWriter(refactoredCode, reviewFeedback, moduleName);
  const tests = (await ModelRouter.askGPT('test-writer', testPrompt)).content;
  ctx.refactor.tests = tests;
  emit(EventTypes.AGENT_DONE, { model: 'gpt-4o', skill: 'test-writer', data: { tests } });
  emit(EventTypes.STEP_DONE, { step: 'tests', summary: 'Tests written' });

  // Step 5: Raise PR
  emit(EventTypes.STEP_START, { step: 'pr', label: 'Creating refactor PR on GitHub' });
  const refactorBranch = `octopus/refactor-${moduleName}-${ctx.runId}`;
  await createBranch(refactorBranch, 'develop');
  await pushFiles(refactorBranch, [
    { path: targetFile, content: refactoredCode },
    { path: targetFile.replace(/\.[^.]+$/, /<[A-Z]/.test(tests ?? '') ? '.test.jsx' : '.test.js'), content: tests },
  ], `refactor(${moduleName}): automated code quality improvement [octopus]`);
  const { prUrl } = await createPR({
    head: refactorBranch,
    base: 'develop',
    title: `[Octopus] Refactor: ${moduleName} — automated code quality improvement`,
    body: buildRefactorPRBody(reviewFeedback, moduleName),
  });
  ctx.refactor.prUrl = prUrl;
  emit(EventTypes.STEP_DONE, { step: 'pr', summary: prUrl, data: { prUrl } });

  emit(EventTypes.PIPELINE_DONE, { flow: 'refactor', runId: ctx.runId, prUrl: ctx.refactor.prUrl });
  return ctx;
}

// ─── Entry point ──────────────────────────────────────────────────────────────

const flow = process.argv.find((a) => a.startsWith('--flow='))?.split('=')[1] ?? 'security';
const ctx = createMissionContext({ flow });

async function main() {
  await init(['github', 'jira', 'security-audit']);
  try {
    if (flow === 'security') {
      await runSecurityFlow(ctx);
    } else if (flow === 'refactor') {
      const targetFile = process.argv.find((a) => a.startsWith('--file='))?.split('=')[1] ?? 'cart.js';
      await runRefactorFlow(ctx, targetFile);
    }
  } finally {
    await shutdown();
  }
}

main().catch((err) => { console.error(err); process.exit(1); });

// ─── Utilities ────────────────────────────────────────────────────────────────

function stripJson(raw) {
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

function inferAffectedModules(vulnerabilities) {
  const map = { axios: 'flight-search', lodash: 'flight-search', jsonwebtoken: 'auth', semver: 'cart', express: 'flight-search' };
  const modules = new Set();
  for (const v of vulnerabilities) {
    if (map[v.package]) modules.add(map[v.package]);
  }
  return [...modules];
}

function buildPRBody(decisions, jiraKey, jiraUrl) {
  const patches = decisions.filter((d) => d.action === 'patch');
  const skips   = decisions.filter((d) => d.action === 'skip');
  const manual  = decisions.filter((d) => d.action === 'manual-review');
  return `## Automated Security Patch — Octopus 🐙

**Jira:** [${jiraKey}](${jiraUrl})

### Patches Applied
${patches.map((d) => `- \`${d.package}\` → \`${d.targetVersion}\` — ${d.reason}`).join('\n')}

${skips.length  > 0 ? `### Skipped\n${skips.map((d)  => `- \`${d.package}\` — ${d.reason}`).join('\n')}` : ''}

${manual.length > 0 ? `### Needs Manual Review\n${manual.map((d) => `- \`${d.package}\` — ${d.reason}`).join('\n')}` : ''}

---
*Generated by Octopus. Claude triaged, Octopus patched, Jenkins verified.*`;
}

function buildRefactorPRBody(reviewFeedback, moduleName) {
  return `## Automated Refactor — Octopus 🐙

**Module:** \`${moduleName}\`

### Review Summary (Gemini)
- **Approved:** ${reviewFeedback.approved}
${reviewFeedback.issues?.length > 0 ? `- **Issues:** ${reviewFeedback.issues.join(', ')}` : ''}
${reviewFeedback.suggestions?.length > 0 ? `- **Suggestions noted:** ${reviewFeedback.suggestions.join(', ')}` : ''}

### What Changed
- Claude refactored for correctness, readability, and security
- Gemini reviewed the diff
- GPT-4o wrote the test suite

---
*Generated by Octopus. Three models, one pipeline.*`;
}
