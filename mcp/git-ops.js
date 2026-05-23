import simpleGit from 'simple-git';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

/**
 * Clone a GitHub repo into a temp directory.
 * Returns { git, clonePath } — caller must call cleanup() when done.
 */
export async function cloneRepo(owner, repo, token) {
  const clonePath = await mkdtemp(join(tmpdir(), `octopus-${repo}-`));
  const url = `https://x-access-token:${token}@github.com/${owner}/${repo}.git`;
  const git = simpleGit();
  await git.clone(url, clonePath);

  return {
    git: simpleGit(clonePath),
    clonePath,
    cleanup: () => rm(clonePath, { recursive: true, force: true }),
  };
}

/**
 * Get the diff of a file between two commits / branches.
 */
export async function getDiff(clonePath, fromRef, toRef, filePath) {
  const git = simpleGit(clonePath);
  return git.diff([`${fromRef}..${toRef}`, '--', filePath]);
}

/**
 * Read a file from a cloned repo.
 */
export async function readRepoFile(clonePath, filePath) {
  const { readFile } = await import('fs/promises');
  return readFile(join(clonePath, filePath), 'utf-8');
}

/**
 * Write a file to a cloned repo (before committing).
 */
export async function writeRepoFile(clonePath, filePath, content) {
  const { writeFile } = await import('fs/promises');
  return writeFile(join(clonePath, filePath), content, 'utf-8');
}
