/**
 * jenkins-client.js — Jenkins REST API client
 *
 * Strategy for tracking triggered builds:
 *   1. Capture queue item URL from Location header on trigger
 *   2. Poll queue item at 1s intervals — executable.number appears within 1-2s
 *      Queue item stays valid for ~5 min after assignment (Jenkins behaviour)
 *   3. Fallback: if queue polling exhausts, find build with number > prevBuildNumber
 *   4. Poll that exact build URL until complete
 */

const JENKINS_URL   = process.env.JENKINS_URL       ?? 'http://localhost:8080';
const JENKINS_USER  = process.env.JENKINS_USER      ?? 'admin';
const JENKINS_TOKEN = process.env.JENKINS_API_TOKEN ?? process.env.JENKINS_TOKEN ?? '';
const CD_JOB        = process.env.JENKINS_CD_JOB   ?? 'skyroute-cd';
const CI_JOB        = process.env.JENKINS_CI_JOB   ?? 'skyroute-ci';

const auth = Buffer.from(`${JENKINS_USER}:${JENKINS_TOKEN}`).toString('base64');
const authHeader = { Authorization: `Basic ${auth}` };
const postHeaders = { ...authHeader, 'Content-Type': 'application/x-www-form-urlencoded' };

// ─── Public API ───────────────────────────────────────────────────────────────

export async function triggerCiJob({ prNumber, branch, jiraKey } = {}) {
  const params = new URLSearchParams({ PR_NUMBER: prNumber ?? '', BRANCH: branch ?? '', JIRA_KEY: jiraKey ?? '' });
  const res = await fetch(`${JENKINS_URL}/job/${CI_JOB}/buildWithParameters`, { method: 'POST', headers: postHeaders, body: params.toString() });
  if (!res.ok && res.status !== 201) throw new Error(`Jenkins CI trigger failed: HTTP ${res.status}`);
  const queueUrl = res.headers.get('Location') ?? '';
  console.log(`[jenkins] CI triggered — queue: ${queueUrl}`);
  return { queueUrl, jobName: CI_JOB };
}

export async function pollCiJob({ queueUrl } = {}, { timeoutMs = 300_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  const buildUrl = await resolveBuildUrl(queueUrl, null, null, deadline);
  const build    = await waitForComplete(buildUrl, deadline);
  return { status: build.result, buildUrl: build.url, duration: build.duration, testResults: extractTestResults(build) };
}

export async function triggerCdJob({ commitSha, prNumber, jiraKey } = {}) {
  const params = new URLSearchParams({ COMMIT_SHA: commitSha ?? '', PR_NUMBER: prNumber ?? '', JIRA_KEY: jiraKey ?? '' });
  const res = await fetch(`${JENKINS_URL}/job/${CD_JOB}/buildWithParameters`, { method: 'POST', headers: postHeaders, body: params.toString() });
  if (!res.ok && res.status !== 201) throw new Error(`Jenkins CD trigger failed: HTTP ${res.status}`);
  const queueUrl = res.headers.get('Location') ?? '';
  console.log(`[jenkins] CD triggered — queue: ${queueUrl}`);
  return { queueUrl, jobName: CD_JOB };
}

export async function pollCdJob({ queueUrl } = {}, { timeoutMs = 300_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  const buildUrl = await resolveBuildUrl(queueUrl, null, null, deadline);
  const build    = await waitForComplete(buildUrl, deadline);
  return { status: build.result, buildUrl: build.url, duration: build.duration, artifacts: extractArtifacts(build) };
}

export async function getCiConsoleOutput(buildUrl) {
  try {
    const url = buildUrl.endsWith('/') ? `${buildUrl}consoleText` : `${buildUrl}/consoleText`;
    const res = await fetch(url, { headers: authHeader });
    if (!res.ok) return '';
    return res.text();
  } catch { return ''; }
}

// ─── Core polling ─────────────────────────────────────────────────────────────

// Resolve queue item → exact build URL.
// Polls at 1s intervals — executable.number appears within 1-2s of build starting.
// Queue item stays valid for ~5 min so we will always catch it.
async function resolveBuildUrl(queueUrl, _prevBuildNumber, _jobName, deadline) {
  const url = queueUrl.endsWith('/') ? `${queueUrl}api/json` : `${queueUrl}/api/json`;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { headers: authHeader });
      if (res.ok) {
        const data = await res.json();
        if (data?.executable?.url) {
          console.log(`[jenkins] Queue resolved → build #${data.executable.number}`);
          return data.executable.url;
        }
      }
    } catch { /* network blip */ }
    await sleep(1_000);
  }
  throw new Error(`Timed out waiting for Jenkins build to start — queue: ${queueUrl}`);
}

// Step 2: poll build URL until not building
async function waitForComplete(buildUrl, deadline) {
  while (Date.now() < deadline) {
    try {
      const build = await get(`${buildUrl}api/json`);
      if (!build.building) {
        console.log(`[jenkins] Build done: ${build.result}`);
        return build;
      }
      console.log(`[jenkins] Still building…`);
    } catch { /* network blip */ }
    await sleep(5_000);
  }
  throw new Error(`Timed out waiting for build to complete: ${buildUrl}`);
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

async function get(url) {
  const res = await fetch(url, { headers: authHeader });
  if (!res.ok) throw new Error(`Jenkins GET failed: HTTP ${res.status} — ${url}`);
  return res.json();
}

async function getLastBuildNumber(jobName) {
  try {
    const data = await get(`${JENKINS_URL}/job/${jobName}/api/json?tree=lastBuild[number]`);
    return data?.lastBuild?.number ?? 0;
  } catch { return 0; }
}

function extractTestResults(build) {
  const testAction = (build.actions ?? []).find((a) => a._class?.includes('TestResultAction'));
  if (!testAction) return null;
  return { total: testAction.totalCount ?? 0, failed: testAction.failCount ?? 0, passed: (testAction.totalCount ?? 0) - (testAction.failCount ?? 0) };
}

function extractArtifacts(build) {
  return (build.artifacts ?? []).map((a) => ({ filename: a.fileName, relativePath: a.relativePath }));
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
