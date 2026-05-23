/**
 * test-runner.js
 *
 * Runs the GPT-generated test suite against the refactored source code using
 * Node.js built-in test runner + coverage. Returns structured results so
 * the orchestrator can decide whether to proceed or ask GPT to fix tests.
 *
 * Works with ES-module source files (SkyRoute uses "type": "module").
 * Writes to a temp directory, executes, cleans up.
 */

import { writeFile, mkdtemp, rm } from 'fs/promises';
import { spawn } from 'child_process';
import { join } from 'path';
import { tmpdir } from 'os';

const TIMEOUT_MS = 30_000;

export async function runTestsWithCoverage(sourceCode, testCode, targetFile) {
  if (!sourceCode || !testCode) {
    return { passed: 0, failed: 0, coverage: 0, failingTests: [], error: 'Missing source or test code' };
  }

  const basename = (targetFile ?? 'module.js').split('/').pop();
  const ext = basename.split('.').pop();

  // JSX/TSX require Vitest — delegate to skyroute-ui's test setup
  if (['jsx', 'tsx', 'ts'].includes(ext)) {
    return runWithVitest(sourceCode, testCode, basename, ext);
  }

  const testBasename = basename.replace(/\.[^.]+$/, '.test.js');
  const dir = await mkdtemp(join(tmpdir(), 'octopus-test-'));

  try {
    // Write a minimal package.json so ES module imports resolve
    await writeFile(join(dir, 'package.json'), JSON.stringify({ type: 'module' }));
    await writeFile(join(dir, basename),      sourceCode, 'utf-8');
    await writeFile(join(dir, testBasename),  testCode,   'utf-8');

    // Try coverage flags in order; tryRunNode returns null if the flag is unrecognised
    const output = await tryRunNode(dir, testBasename, ['--test', '--experimental-test-coverage'])
      ?? await tryRunNode(dir, testBasename, ['--test', '--coverage'])
      ?? await tryRunNode(dir, testBasename, ['--test']);  // bare run for pass/fail at minimum

    return parseCoverage(output ?? '');
  } catch (err) {
    return { passed: 0, failed: 0, coverage: 0, failingTests: [], error: err.message };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// ─── Vitest runner (JSX/TSX/TS) ──────────────────────────────────────────────

async function runWithVitest(sourceCode, testCode, basename, ext) {
  const UI_DIR = process.env.SKYROUTE_UI_DIR
    ?? join(process.env.LOCAL_REPO_PATH ?? '', 'skyroute-ui');

  // Write source to its real location so relative imports (./components/*) resolve correctly.
  // Write test next to it as <name>.octopus.test.<ext> so it can import with './App'.
  const { readFile: fsRead, writeFile: fsWrite, rm: fsRm, mkdir: fsMkdir } = await import('fs/promises');
  const actualSrcPath = join(UI_DIR, 'src', basename);
  const testFile      = join(UI_DIR, 'src', basename.replace(`.${ext}`, `.octopus.test.${ext}`));

  // Backup original so we can restore it
  let originalSource = null;
  try { originalSource = await fsRead(actualSrcPath, 'utf-8'); } catch { /* new file */ }

  // Rewrite imports in test: '../App' → './App', '../components/…' → './components/…'
  // (GPT may generate relative paths assuming test is in a subdir)
  const normalizedTest = testCode
    .replace(/from ['"]\.\.\/([^'"]+)['"]/g, "from './$1'")
    .replace(/require\(['"]\.\.\/([^'"]+)['"]\)/g, "require('./$1')");

  try {
    await fsWrite(actualSrcPath, sourceCode, 'utf-8');
    await fsWrite(testFile, normalizedTest, 'utf-8');

    const relativeTestFile = testFile.replace(UI_DIR + '/', '');
    const output = await new Promise((resolve) => {
      let out = '';
      const child = spawn('npx', ['vitest', 'run', '--reporter=verbose', '--coverage',
        relativeTestFile],
        { cwd: UI_DIR, timeout: TIMEOUT_MS, env: { ...process.env } });
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { out += d; });
      child.on('close', () => resolve(out));
      child.on('error', (err) => resolve(`vitest spawn error: ${err.message}`));
    });

    return parseVitestOutput(output);
  } finally {
    // Restore original source; clean up test file
    if (originalSource !== null) {
      await fsWrite(actualSrcPath, originalSource, 'utf-8').catch(() => {});
    }
    await fsRm(testFile, { force: true }).catch(() => {});
  }
}

function parseVitestOutput(output) {
  const passed = parseInt(output.match(/(\d+)\s+passed/)?.[1] ?? '0');
  const failed = parseInt(output.match(/(\d+)\s+failed/)?.[1] ?? '0');

  // Coverage from vitest: "All files | XX.XX |"
  const covMatch = output.match(/All files\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)/i);
  const coverage = covMatch
    ? Math.round(Math.min(parseFloat(covMatch[1]), parseFloat(covMatch[2]), parseFloat(covMatch[3])))
    : (passed + failed > 0 ? Math.round((passed / (passed + failed)) * 80) : 0);

  const failingTests = [...output.matchAll(/✗\s+(.+?)(?:\s+\d+ms)?$/gm)].map(m => m[1].trim());

  return { passed, failed, coverage, failingTests, uncoveredLines: '', rawOutput: output.slice(0, 3000) };
}

// ─── Execution ────────────────────────────────────────────────────────────────

/**
 * Returns combined stdout+stderr, or null if the process errored (not just failed tests).
 */
async function tryRunNode(dir, testFile, flags) {
  return new Promise((resolve) => {
    let output = '';
    const child = spawn(process.execPath, [...flags, testFile], {
      cwd: dir,
      timeout: TIMEOUT_MS,
      env: { ...process.env, NODE_V8_COVERAGE: undefined },
    });

    child.stdout.on('data', (d) => { output += d; });
    child.stderr.on('data', (d) => { output += d; });

    child.on('close', () => {
      // Return null when a flag is unrecognised so the next option is tried
      if (output.startsWith('node: bad option') || output.startsWith('/usr/') && output.includes('bad option')) {
        resolve(null);
      } else {
        resolve(output || null);
      }
    });
    child.on('error', () => resolve(null));   // spawn failure → try next
  });
}

// ─── Parsing ─────────────────────────────────────────────────────────────────

function parseCoverage(output) {
  // ── Test counts ───────────────────────────────────────────────────────────
  // Node:test emits "ℹ pass N" / "ℹ fail N" (v18+) or "# pass N" (older TAP)
  const passed = parseInt(output.match(/(?:ℹ|#)\s*pass\s+(\d+)/)?.[1]  ?? '0');
  const failed = parseInt(output.match(/(?:ℹ|#)\s*fail\s+(\d+)/)?.[1]  ?? '0');

  // ── Coverage — minimum of line%, branch%, funcs% from "all files" row ───────
  // Node format: "ℹ all files | <line%> | <branch%> | <funcs%> | uncovered"
  // We use the minimum across all three — funcs% is often the binding constraint.
  const allFilesMatch = output.match(/all files\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)/i);
  const coverage = allFilesMatch
    ? Math.round(Math.min(
        parseFloat(allFilesMatch[1]),  // line %
        parseFloat(allFilesMatch[2]),  // branch %
        parseFloat(allFilesMatch[3]),  // funcs %
      ))
    : estimateCoverage(passed, failed);

  // ── Failing test names ────────────────────────────────────────────────────
  // TAP: "not ok N - <name>"
  // node:test: "✖ <name>" lines
  const failingTests = [];
  for (const m of output.matchAll(/not ok \d+ - (.+)/g)) failingTests.push(m[1].trim());
  for (const m of output.matchAll(/✖\s+(.+?)(?:\s+\()/g)) failingTests.push(m[1].trim());

  // ── Uncovered lines ───────────────────────────────────────────────────────
  // "ℹ math.js  | 66.67 | 50.00 | 100.00 | 3-4"
  const uncoveredMatch = output.match(/\w+\.js\s*\|[^|]+\|[^|]+\|[^|]+\|\s*([\d,\s-]+)/);
  const uncoveredLines = uncoveredMatch?.[1]?.trim() ?? '';

  return {
    passed,
    failed,
    coverage,
    failingTests,
    uncoveredLines,
    rawOutput: output.slice(0, 3000),
  };
}

/**
 * Rough heuristic when actual coverage data isn't emitted
 * (Node version too old for --coverage, or syntax error in source).
 */
function estimateCoverage(passed, failed) {
  const total = passed + failed;
  if (total === 0) return 0;
  // Conservative: pass rate × 0.8 to penalise untested branches
  return Math.round((passed / total) * 80);
}
