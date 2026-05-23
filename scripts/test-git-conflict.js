/**
 * Standalone proof-of-concept: proves prepareMerge + pushResolution work without Claude.
 *
 * Usage: node scripts/test-git-conflict.js [branch-name]
 *
 * If no branch is provided, uses the hardcoded latest patch branch.
 * The script:
 *   1. Calls prepareMerge — checks out branch, merges origin/develop, returns conflicted files
 *   2. Prints conflict markers so you can see them
 *   3. Auto-resolves: takes the develop side (after =======) for every conflict
 *   4. Calls pushResolution — commits and pushes
 *   5. Prints the resulting commit SHA
 */

import dotenv from 'dotenv';
dotenv.config({ override: true });

import { prepareMerge, pushResolution } from '../mcp/git-client.js';

const BRANCH = process.argv[2] ?? 'octopus/security-patch-run-1778793821796';

function resolveConflicts(content) {
  // Take the develop side (after =======, before >>>>>>>) for every conflict block
  return content.replace(
    /<<<<<<< [^\n]*\n([\s\S]*?)=======\n([\s\S]*?)>>>>>>> [^\n]*\n/g,
    (_match, _oursBlock, theirsBlock) => theirsBlock,
  );
}

async function main() {
  console.log(`\n[test-git-conflict] branch: ${BRANCH}`);
  console.log('[test-git-conflict] Step 1: prepareMerge...\n');

  const result = await prepareMerge(BRANCH);

  if (result.clean) {
    console.log('[test-git-conflict] No conflicts — merge is already clean. Nothing to resolve.');
    return;
  }

  console.log(`[test-git-conflict] Conflicted files: ${result.conflicted.map((f) => f.path).join(', ')}\n`);

  const resolvedFiles = [];
  for (const { path, content } of result.conflicted) {
    console.log(`\n── ${path} ── (raw content with markers):\n`);
    console.log(content);
    console.log(`\n── ${path} ── (after resolution — taking develop side):\n`);
    const resolved = resolveConflicts(content);
    console.log(resolved);
    resolvedFiles.push({ path, content: resolved });
  }

  console.log('\n[test-git-conflict] Step 2: pushResolution...\n');
  const { sha } = await pushResolution(BRANCH, resolvedFiles, 'chore: resolve merge conflict (test-git-conflict.js)');

  console.log(`\n[test-git-conflict] Done! Commit SHA: ${sha}`);
  console.log(`[test-git-conflict] Check GitHub: branch ${BRANCH} should have a new resolution commit.`);
}

main().catch((err) => {
  console.error('[test-git-conflict] FAILED:', err.message);
  process.exit(1);
});
