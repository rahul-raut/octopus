/**
 * Runtime state passed between pipeline steps.
 * Each step reads what it needs and writes its output back here.
 */
export function createMissionContext(overrides = {}) {
  return {
    // Pipeline identity
    runId: `run-${Date.now()}`,
    flow: null,           // 'security' | 'refactor'
    startedAt: new Date().toISOString(),

    // Target repo
    repo: {
      owner: process.env.GITHUB_OWNER,
      name: process.env.GITHUB_REPO,
      defaultBranch: 'main',
      clonePath: null,    // set by git-ops after clone
    },

    // Security flow state
    security: {
      rawAuditJson: null,         // from npm audit
      vulnerabilities: [],        // parsed CVE list
      analystDecisions: null,     // Claude's triage output
      patchBranch: null,          // branch name created
      prUrl: null,                // GitHub PR URL
      jiraTicketKey: null,        // e.g. SKY-501
      jenkinsBuildUrl: null,      // triggered build
      buildResult: null,          // 'SUCCESS' | 'FAILURE'
      releaseNotes: null,         // generated notes
    },

    // Refactor flow state
    refactor: {
      targetFile: null,           // e.g. 'App.jsx'
      originalCode: null,
      refactoredCode: null,       // Claude's output
      reviewFeedback: null,       // Gemini's output
      tests: null,                // GPT's output
      prUrl: null,
    },

    // Structured event log — drives the UI
    events: [],

    ...overrides,
  };
}

// Suppress EPIPE once so the orchestrator keeps running when the browser tab closes.
// The api.js server-side drains stdout, but the child process still gets EPIPE on
// its write end when the parent pipe buffer fills after the SSE client disconnects.
process.stdout.on('error', (err) => {
  if (err.code !== 'EPIPE') throw err;
});

export function logEvent(ctx, type, payload) {
  const event = { type, payload, ts: new Date().toISOString() };
  ctx.events.push(event);
  try {
    process.stdout.write(`data: ${JSON.stringify(event)}\n\n`);
  } catch (err) {
    if (err.code !== 'EPIPE') throw err;
    // Client disconnected — continue pipeline silently
  }
  return event;
}
