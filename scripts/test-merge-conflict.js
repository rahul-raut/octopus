#!/usr/bin/env node
/**
 * test-merge-conflict.js
 * Skips scan/triage/patch/CI — jumps straight to merge step with PR #104 already open.
 * Use this to test conflict detection + resolution without burning time/money on earlier phases.
 */
import dotenv from 'dotenv';
dotenv.config({ override: true });

import { init, shutdown } from '../mcp/client.js';
import { runAgentFlow } from '../orchestrator/security-orchestrator.js';
import { createMissionStore } from '../context/mission-store.js';

const PR_NUMBER   = 104;
const PATCH_BRANCH = 'octopus/security-patch-202605150002151-local';
const JIRA_KEY    = process.env.JIRA_PROJECT_KEY ? `${process.env.JIRA_PROJECT_KEY}-1` : 'OC-1';

await init();

const store = createMissionStore({
  flow:        'security',
  runId:       `test-merge-${Date.now()}`,
  goal:        'Merge security patch PR and resolve any conflicts',

  // Pre-completed phases — skip scan/triage/patch/CI
  dependencies:     { axios: '0.21.1', express: '4.17.1' },
  vulnerabilities:  [{ package: 'axios', severity: 'HIGH' }],
  analystDecisions: [{ package: 'axios', action: 'patch', targetVersion: '1.7.4', reason: 'RCE vuln' }],
  patchedPackages:  ['axios@1.7.4'],
  patchBranch:      PATCH_BRANCH,
  ciQueueUrl:       'http://mock/queue/1',
  buildResult:      { status: 'SUCCESS', buildUrl: 'http://mock/build/1', testResults: null },
  jiraKey:          JIRA_KEY,
  prNumber:         PR_NUMBER,
  prUrl:            `https://github.com/${process.env.GITHUB_OWNER}/${process.env.GITHUB_REPO}/pull/${PR_NUMBER}`,
});

console.log(`\nJumping to merge step — PR #${PR_NUMBER} on branch ${PATCH_BRANCH}\n`);

try {
  await runAgentFlow(store);
  console.log('\nDone. Final store:', JSON.stringify({
    mergeSha: store.mergeSha,
    conflictResolved: store.conflictResolved,
    jiraCommentPosted: store.jiraCommentPosted,
  }, null, 2));
} catch (err) {
  console.error('\nERROR in runAgentFlow:', err);
} finally {
  await shutdown();
}
