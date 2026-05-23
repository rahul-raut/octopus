#!/usr/bin/env node
/**
 * Demo reset — restores skyroute repo to a known state before each demo run.
 *
 * develop   — vulnerable packages + clean App.jsx + version.js '2.1.4'
 * demo-base — same but version.js '2.1.4-beta'  ← deliberate conflict
 *
 * Security pipeline branches from demo-base. PR targets develop.
 * GitHub detects the version.js conflict → agent calls resolve_pr_conflict → merge succeeds.
 * Refactor pipeline branches from develop → no conflict, CI passes cleanly.
 */
import dotenv from 'dotenv';
dotenv.config({ override: true });

import fs from 'fs';
import path from 'path';
import { execSync } from 'child_process';
import { init, callTool, shutdown } from '../mcp/client.js';

const VULNERABLE_PACKAGE_JSON = JSON.stringify({
  name: 'skyroute',
  version: '2.1.4',
  description: 'SkyRoute — flight booking platform (demo repo for Octopus security pipeline)',
  main: 'skyroute-server/mock-flight-server.js',
  scripts: {
    start: 'node skyroute-server/mock-flight-server.js',
    test: 'cd skyroute-server && npm test',
  },
  dependencies: {
    axios: '0.21.1',
    express: '4.17.1',
    jsonwebtoken: '8.5.1',
    lodash: '4.17.20',
    semver: '6.3.0',
  },
}, null, 2);

// LCA version — pushed to develop first so both branches share it as their common ancestor
const VERSION_JS_LCA = `export const APP_VERSION = '2.1.4-rc';
export const BUILD_ENV = 'staging';
`;

// develop advances past the LCA with the stable release value
const VERSION_JS_DEVELOP = `export const APP_VERSION = '2.1.4';
export const BUILD_ENV = 'production';
`;

// demo-base advances past the LCA with a timestamped beta — always unique so Git sees
// a two-sided change (both branches diverged from the LCA) and raises a conflict.
const resetTs = new Date().toISOString().slice(0, 16).replace('T', '.');
const VERSION_JS_DEMO_BASE = `export const APP_VERSION = '2.1.4-beta.${resetTs}';
export const BUILD_ENV = 'staging';
`;

async function pushToBranch(branch, files, message) {
  const result = await callTool('push_files', {
    owner: process.env.GITHUB_OWNER,
    repo: process.env.GITHUB_REPO,
    branch,
    files,
    message,
  });
  const parsed = typeof result === 'string' ? JSON.parse(result) : result;
  return parsed?.object?.sha ?? parsed?.commit?.sha ?? '?';
}

// Force-reset a branch to a specific SHA using the GitHub REST API directly.
// GitHub MCP has no delete_branch or force-push tool, so we use fetch.
// This is the only reliable way to guarantee demo-base starts at the LCA commit.
async function resetBranchToSha(branch, sha) {
  const token = process.env.GITHUB_TOKEN;
  const owner = process.env.GITHUB_OWNER;
  const repo  = process.env.GITHUB_REPO;
  const base  = `https://api.github.com/repos/${owner}/${repo}/git/refs/heads/${branch}`;
  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };

  // Try updating the existing ref first (force: true to allow non-fast-forward)
  const patch = await fetch(base, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ sha, force: true }),
  });
  if (patch.ok) {
    console.log(`  Reset branch ${branch} → ${sha.slice(0, 8)}`);
    return;
  }

  // 422/404 means the branch doesn't exist yet — create it
  const create = await fetch(`https://api.github.com/repos/${owner}/${repo}/git/refs`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ ref: `refs/heads/${branch}`, sha }),
  });
  if (!create.ok) {
    const text = await create.text();
    throw new Error(`Failed to create branch ${branch} at ${sha.slice(0, 8)}: ${text}`);
  }
  console.log(`  Created branch ${branch} → ${sha.slice(0, 8)}`);
}

async function main() {
  console.log('Resetting skyroute demo state...');
  await init(['github']);

  const localRepoPath = process.env.LOCAL_REPO_PATH ?? '/Users/rahulraut/projects/skyroute';
  const appJsxContent = fs.readFileSync(path.join(localRepoPath, 'skyroute-ui/src/App.jsx'), 'utf8');

  // ── 1. develop — push LCA commit (shared ancestor for both branches) ────────
  const lcaSha = await pushToBranch('develop', [
    { path: 'package.json',              content: VULNERABLE_PACKAGE_JSON },
    { path: 'skyroute-ui/src/App.jsx',   content: appJsxContent },
    { path: 'skyroute-ui/src/version.js', content: VERSION_JS_LCA },
  ], 'chore: reset demo — LCA state (2.1.4-rc)');
  console.log(`✓ develop LCA @ ${lcaSha.slice(0, 8)} — version.js = '2.1.4-rc'`);

  // ── 2. demo-base — force-reset to LCA SHA so both branches share the same ancestor ──
  // ensureBranch (create_branch) is NOT enough — if demo-base already exists it's a no-op,
  // leaving demo-base at old history so GitHub finds no real conflict. We must force the ref.
  await resetBranchToSha('demo-base', lcaSha);
  const baseSha = await pushToBranch('demo-base', [
    { path: 'skyroute-ui/src/version.js', content: VERSION_JS_DEMO_BASE },
  ], `chore: reset demo-base — version.js diverged to 2.1.4-beta.${resetTs} (staging)`);
  console.log(`✓ demo-base @ ${baseSha.slice(0, 8)} — version.js = '2.1.4-beta.${resetTs}' (staging) ← conflict source`);

  // ── 3. develop — advance past LCA with stable version (creates two-sided conflict) ──
  const devSha = await pushToBranch('develop', [
    { path: 'skyroute-ui/src/version.js', content: VERSION_JS_DEVELOP },
  ], 'chore: reset demo develop — version.js promoted to 2.1.4 (production)');
  console.log(`✓ develop @ ${devSha.slice(0, 8)} — version.js = '2.1.4' (production) ← both sides now differ from LCA`);

  // ── 3. Reset local repo to clean develop ────────────────────────────────
  if (localRepoPath && fs.existsSync(localRepoPath)) {
    try {
      execSync('git merge --abort 2>/dev/null; git checkout develop && git fetch origin && git reset --hard origin/develop', {
        cwd: localRepoPath, stdio: 'pipe',
      });
      console.log(`✓ local repo @ ${localRepoPath} reset to origin/develop`);
    } catch (e) {
      console.warn(`⚠ local repo reset failed (non-fatal): ${e.message}`);
    }
  }

  console.log('\nDemo ready:');
  console.log('  Security pipeline → branches from demo-base → CI passes → PR conflicts on version.js (both sides differ from LCA) → agent resolves → merge succeeds');
  console.log('  Refactor pipeline → branches from develop   → CI passes cleanly, no conflict');
}

main().catch(console.error).finally(shutdown);
