/**
 * git-client.js — local git operations on LOCAL_REPO_PATH
 *
 * Used for merge conflict resolution: merge base branch into patch branch locally,
 * read conflict markers, then commit and push the resolution.
 */

import { execSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
import { join } from 'path';

const REPO = process.env.LOCAL_REPO_PATH ?? '/Users/rahulraut/projects/skyroute';

function git(cmd) {
  return execSync(`git ${cmd}`, { cwd: REPO, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
}

/**
 * Checkout the patch branch, merge origin/develop, and return conflicted files.
 * Returns: { conflicted: [{ path, content }], clean: boolean }
 */
export async function prepareMerge(patchBranch) {
  // Abort any in-progress merge so checkout doesn't fail with "resolve your current index first"
  try { git('merge --abort'); } catch { /* no merge in progress — ignore */ }
  git('fetch origin');
  // Create local tracking branch if it doesn't exist yet
  try {
    git(`checkout ${patchBranch}`);
  } catch {
    git(`checkout -b ${patchBranch} origin/${patchBranch}`);
  }
  git(`reset --hard origin/${patchBranch}`);

  let clean = true;
  try {
    git('merge origin/develop --no-commit --no-ff');
  } catch {
    // non-zero exit means conflicts — that's expected
    clean = false;
  }

  if (clean) {
    git('merge --abort 2>/dev/null || true');
    return { conflicted: [], clean: true };
  }

  // Find conflicted files
  const status = git('diff --name-only --diff-filter=U');
  const conflictedPaths = status.split('\n').filter(Boolean);

  const conflicted = conflictedPaths.map((filePath) => {
    const content = readFileSync(join(REPO, filePath), 'utf-8');
    return { path: filePath, content };
  });

  return { conflicted, clean: false };
}

/**
 * Write resolved file content, commit, and push to origin.
 * files: [{ path, content }]
 */
export async function pushResolution(patchBranch, files, commitMessage = 'chore: resolve merge conflict') {
  for (const { path: filePath, content } of files) {
    writeFileSync(join(REPO, filePath), content, 'utf-8');
    git(`add "${filePath}"`);
  }

  try {
    git(`commit -m "${commitMessage}"`);
  } catch (e) {
    // If merge --no-commit left staged changes, commit them
    if (e.message?.includes('nothing to commit')) throw new Error('No changes to commit — resolved content matches current state');
    throw e;
  }

  git(`push origin ${patchBranch}`);
  const sha = git('rev-parse HEAD');
  return { sha, pushed: true };
}
