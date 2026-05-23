import dotenv from 'dotenv';
dotenv.config({ override: true });

import express from 'express';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dir = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dir, '..');

const app = express();

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', 'http://octopus.rahul.com');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST');
  next();
});

// Track active pipeline process so it can be stopped
let activeChild = null;

app.get('/api/run', (req, res) => {
  const flow = req.query.flow ?? 'security';

  if (activeChild) {
    activeChild.kill('SIGTERM');
    activeChild = null;
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const jiraKey = req.query.jira ?? null;
  const cloudOrchestrator = req.query.cloudOrchestrator === 'true';
  const deterministic = req.query.deterministic === 'true';

  let args;
  if (flow === 'refactor') {
    if (deterministic) {
      args = ['orchestrator/pipeline.js', '--flow=refactor'];
    } else {
      args = ['orchestrator/refactor-orchestrator.js'];
      if (jiraKey) args.push(`--jira=${jiraKey}`);
      if (cloudOrchestrator) args.push('--cloud-orchestrator');
    }
  } else if (flow === 'security') {
    if (deterministic) {
      args = ['orchestrator/pipeline.js', '--flow=security'];
    } else {
      args = ['orchestrator/security-orchestrator.js'];
      if (cloudOrchestrator) args.push('--cloud-orchestrator');
    }
  } else {
    args = ['orchestrator/pipeline.js', `--flow=${flow}`];
  }

  const child = spawn('node', args, { cwd: ROOT, env: { ...process.env } });
  activeChild = child;

  // Track whether the SSE client is still connected.
  // When the client disconnects we STOP writing to res but KEEP consuming
  // child.stdout — if we stop reading it the pipe buffer fills up and the
  // child gets EPIPE on its next write, crashing the orchestrator mid-run.
  let clientConnected = true;
  req.on('close', () => { clientConnected = false; });

  const stderrLines = [];
  child.stdout.on('data', (chunk) => {
    // Always drain the pipe; only forward to client if still connected
    if (clientConnected) res.write(chunk);
  });
  child.stderr.on('data', (chunk) => {
    const lines = chunk.toString().split('\n').filter(Boolean);
    for (const line of lines) {
      stderrLines.push(line);
      process.stderr.write(`[child] ${line}\n`);
      if (clientConnected && !line.startsWith('data:')) res.write(`: ${line}\n`);
    }
  });
  child.on('close', (code) => {
    activeChild = null;
    if (!clientConnected) return; // client already gone — nothing to write
    if (code !== 0) {
      // Find the first real error line (non-MCP-server noise) for the UI, log all of it
      const errorLines = stderrLines.filter(l =>
        !l.includes('MCP server running') && !l.includes('Connected to:') &&
        !l.includes('User:') && !l.includes('msg="server session') && !l.includes('msg="server run') &&
        !l.includes('msg="server connecting') && !l.includes('msg="token scopes') &&
        !l.includes('msg="session initialized') && !l.includes('GitHub MCP Server') &&
        !l.includes('Jira MCP server') && !l.includes('[MCP]')
      );
      console.error('[api] child exited with code', code, '\nFull stderr:\n', stderrLines.join('\n'));
      const errMsg = errorLines.slice(-10).join(' | ') || stderrLines.slice(-3).join(' | ') || `Process exited with code ${code}`;
      const errorEvent = JSON.stringify({ type: 'pipeline:done', payload: { error: errMsg, prUrl: null }, ts: new Date().toISOString() });
      res.write(`data: ${errorEvent}\n\n`);
    }
    res.write('data: {"type":"stream:end"}\n\n');
    res.end();
  });
});

app.post('/api/demo-reset', (req, res) => {
  if (activeChild) return res.status(409).json({ error: 'Pipeline running — stop it first' });
  const child = spawn('node', ['scripts/demo-reset.js'], { cwd: ROOT, env: { ...process.env } });
  child.stderr.on('data', (d) => process.stderr.write(d));
  child.on('close', (code) => res.json({ ok: code === 0 }));
});

app.get('/api/deploy', (req, res) => {
  if (activeChild) return res.status(409).json({ error: 'Pipeline running — stop it first' });

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const child = spawn('node', ['infrastructure/deploy.js'], { cwd: ROOT, env: { ...process.env } });

  child.stdout.on('data', (chunk) => res.write(chunk));
  child.stderr.on('data', (chunk) => {
    const lines = chunk.toString().split('\n').filter(Boolean);
    for (const line of lines) res.write(`: ${line}\n`);
  });
  child.on('close', () => {
    res.write('data: {"type":"stream:end"}\n\n');
    res.end();
  });
});

app.get('/api/status', (req, res) => {
  res.json({ running: !!activeChild });
});

app.post('/api/stop', (req, res) => {
  if (activeChild) {
    activeChild.kill('SIGTERM');
    activeChild = null;
    res.json({ stopped: true });
  } else {
    res.json({ stopped: false, reason: 'No active pipeline' });
  }
});

// ─── Watch merge + auto-deploy ────────────────────────────────────────────────
//
// GET /api/watch-merge?pr=<prNumber>
//
// Polls GitHub every 10s using the GitHub MCP tool until the PR is merged,
// then triggers Jenkins CD and streams progress back as SSE.
// No webhook, no ngrok — uses the MCP connection we already have.

app.get('/api/watch-merge', async (req, res) => {
  const prNumber = parseInt(req.query.pr, 10);
  if (!prNumber) return res.status(400).json({ error: 'pr query param required' });

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const emit = (type, payload) => {
    if (!res.writableEnded) res.write(`data: ${JSON.stringify({ type, ts: new Date().toISOString(), payload })}\n\n`);
  };

  emit('cd:watching', { prNumber, message: 'Polling GitHub for merge…' });

  const { init, shutdown, callTool } = await import('../mcp/client.js');
  await init(['github']);

  const POLL_INTERVAL = 10_000;
  const TIMEOUT       = 30 * 60 * 1000; // 30 min
  const deadline      = Date.now() + TIMEOUT;
  let merged          = false;
  let mergeSha        = null;
  let jiraKey         = null;

  try {
    while (Date.now() < deadline && !res.writableEnded) {
      const pr = await callTool('pull_request_read', {
        owner:         process.env.GITHUB_OWNER,
        repo:          process.env.GITHUB_REPO,
        pullNumber:    prNumber,
      });

      const data = typeof pr === 'string' ? JSON.parse(pr) : pr;

      if (data?.merged) {
        merged   = true;
        mergeSha = data.merge_commit_sha;
        jiraKey  = extractJiraKey((data.title ?? '') + ' ' + (data.body ?? ''));
        break;
      }

      if (data?.state === 'closed' && !data?.merged) {
        emit('cd:skip', { message: 'PR was closed without merging — no deployment.' });
        res.end();
        await shutdown();
        return;
      }

      emit('cd:polling', { state: data?.state ?? 'open', message: 'Not merged yet, checking again in 10s…' });
      await sleep(POLL_INTERVAL);
    }
  } catch (err) {
    emit('cd:error', { error: `GitHub poll failed: ${err.message}` });
    res.end();
    await shutdown();
    return;
  }

  await shutdown();

  if (!merged) {
    emit('cd:error', { error: 'Timed out waiting for PR to merge (30 min)' });
    res.end();
    return;
  }

  emit('cd:merged', { mergeSha, jiraKey, message: 'PR merged.' });

  res.end();
});

function extractJiraKey(text) {
  return text?.match(/[A-Z][A-Z0-9]+-\d+/)?.[0] ?? null;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

const PORT = process.env.API_PORT ?? 3030;
app.listen(PORT, () => console.log(`Octopus API server on http://localhost:${PORT}`));
