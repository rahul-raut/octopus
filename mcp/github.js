import { callTool } from './client.js';

const owner = () => process.env.GITHUB_OWNER;
const repo = () => process.env.GITHUB_REPO;

export async function createBranch(branchName, fromBranch = 'develop') {
  return callTool('create_branch', {
    owner: owner(), repo: repo(),
    branch: branchName,
    from_branch: fromBranch,
  });
}

export async function getFileContents(path, ref = 'develop') {
  const result = await callTool('get_file_contents', {
    owner: owner(), repo: repo(), path, ref,
  });
  // GitHub MCP returns [statusMsg, { type: 'resource', resource: { text } }]
  if (Array.isArray(result)) {
    const resource = result.find((r) => r?.resource?.text);
    return resource?.resource?.text ?? null;
  }
  if (result?.resource?.text) return result.resource.text;
  if (result?.content) return Buffer.from(result.content, 'base64').toString('utf-8');
  return result;
}

/**
 * Push one or more files to a branch in a single commit.
 * files: [{ path, content }]
 */
export async function pushFiles(branch, files, commitMessage) {
  return callTool('push_files', {
    owner: owner(), repo: repo(),
    branch,
    files: files.map(({ path, content }) => ({ path, content })),
    message: commitMessage,
  });
}

export async function createPR({ head, base = 'main', title, body }) {
  const result = await callTool('create_pull_request', {
    owner: owner(), repo: repo(),
    head, base, title, body,
  });
  // GitHub MCP returns { id, url } — extract prNumber from url
  const raw = typeof result === 'string' ? JSON.parse(result) : result;
  const prNumber = raw?.number ?? parseInt(raw?.url?.split('/').pop(), 10);
  const prUrl = raw?.html_url ?? raw?.url;
  return { prNumber, prUrl };
}

export async function mergePR(prNumber, commitTitle) {
  return callTool('merge_pull_request', {
    owner: owner(), repo: repo(),
    pullNumber: prNumber,
    mergeMethod: 'squash',
    commitTitle,
  });
}

export async function getPRFiles(prNumber) {
  return callTool('get_pull_request_files', {
    owner: owner(), repo: repo(),
    pullNumber: prNumber,
  });
}

/**
 * Apply version bumps to package.json via the GitHub MCP server.
 * decisions: [{ package, action, targetVersion }]
 */
export async function applyPatchAndPush(patchBranch, decisions, originalPkgJson) {
  const pkg = JSON.parse(originalPkgJson);
  let changedCount = 0;

  for (const d of decisions) {
    if (d.action !== 'patch') continue;
    const inDeps    = pkg.dependencies?.[d.package];
    const inDevDeps = pkg.devDependencies?.[d.package];
    if (inDeps && inDeps !== d.targetVersion) {
      pkg.dependencies[d.package] = d.targetVersion;
      changedCount++;
    } else if (inDevDeps && inDevDeps !== d.targetVersion) {
      pkg.devDependencies[d.package] = d.targetVersion;
      changedCount++;
    }
  }

  if (changedCount === 0) {
    // Nothing actually changed — don't push an empty commit
    return 0;
  }

  await pushFiles(
    patchBranch,
    [{ path: 'package.json', content: JSON.stringify(pkg, null, 2) + '\n' }],
    `chore(security): patch ${changedCount} vulnerable dependenc${changedCount !== 1 ? 'ies' : 'y'} [octopus]`
  );

  return changedCount;
}
