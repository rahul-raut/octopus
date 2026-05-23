import React, { useState, useEffect, useRef } from 'react';

const FLOWS = {
  refactor: { label: 'Jira Stories', color: '#8b5cf6' },
};

const MODEL_COLORS = {
  'claude-opus-4-5': '#f97316',
  'claude-opus-4-7': '#f97316',
  'gemini-2.5-flash': '#3b82f6',
  'gemini-2.0-flash': '#3b82f6',
  'gpt-4o': '#10b981',
};

const STEP_ICONS = {
  // Deterministic
  'security-scan':  '🔍',
  'jira-create':    '🎫',
  analyst:          '🧠',
  patch:            '🩹',
  pr:               '🔀',
  ci:               '⚙️',
  merge:            '✅',
  'release-notes':  '📋',
  // Agentic tools
  jira_issues:           '🎫',
  jira_comments:         '💬',
  jira_workflow:         '🔄',
  audit_nodejs_dependencies: '🔍',
  create_branch:         '🌿',
  push_files:            '📤',
  create_pull_request:   '🔀',
  merge_pull_request:    '✅',
  'ci-fix':              '🔧',
  'merge-watch':         '👁️',
  'test-coverage':       '📊',
  // Shared
  'read-file': '📄',
  refactor:    '♻️',
  review:      '👁️',
  tests:       '🧪',
  'cd-trigger': '🚀',
  'cd-deploy':  '☁️',
};

// Fixed step sequence for the deterministic pipeline — shown upfront before run starts
const DETERMINISTIC_STEPS = [
  { id: 'security-scan',  label: 'Security scan' },
  { id: 'jira-create',    label: 'Create Jira ticket' },
  { id: 'analyst',        label: 'Triage vulnerabilities' },
  { id: 'patch',          label: 'Create branch & push patches' },
  { id: 'ci',             label: 'Run CI build' },
  { id: 'pr',             label: 'Open pull request' },
  { id: 'merge',          label: 'Merge pull request' },
  { id: 'release-notes',  label: 'Write release notes' },
];

// Pricing per 1M tokens (USD) — must match llm-orchestrator.js
const MODEL_PRICING = {
  'claude-opus-4-5':   { input: 15.00, output: 75.00 },
  'claude-opus-4-7':   { input: 15.00, output: 75.00 },
  'claude-sonnet-4-6': { input: 3.00,  output: 15.00 },
  'gemini-2.5-flash': { input: 0.15,  output: 0.60  },
  'gpt-4o':           { input: 5.00,  output: 15.00 },
};

// What the local LLM calls would have cost if Claude Sonnet ran them instead
const CLAUDE_SONNET_PRICING = { input: 3.00, output: 15.00 };

function calcCost(tokenUsage) {
  if (!tokenUsage) return { rows: [], total: 0, totalSaved: 0 };
  let total = 0;
  let totalSaved = 0;
  const rows = [];
  for (const [slot, data] of Object.entries(tokenUsage)) {
    if (!data.inputTokens && !data.outputTokens) continue;
    const pricing = MODEL_PRICING[data.model];
    if (!pricing) {
      // Local model — free to run, but calculate what Claude Sonnet would have cost
      const savedCost = (data.inputTokens / 1e6) * CLAUDE_SONNET_PRICING.input
                      + (data.outputTokens / 1e6) * CLAUDE_SONNET_PRICING.output;
      totalSaved += savedCost;
      rows.push({ slot, model: data.model ?? 'local', inputTokens: data.inputTokens, outputTokens: data.outputTokens, cost: 0, savedCost, isLocal: true });
      continue;
    }
    const cost = (data.inputTokens / 1e6) * pricing.input + (data.outputTokens / 1e6) * pricing.output;
    total += cost;
    rows.push({ slot, model: data.model, inputTokens: data.inputTokens, outputTokens: data.outputTokens, cost, savedCost: 0, isLocal: false });
  }
  return { rows, total, totalSaved };
}

// ─── Step detail (expandable) ─────────────────────────────────────────────────

function StepDetail({ details }) {
  if (!details?.length) return <div style={styles.detailEmpty}>No detail events captured</div>;
  return (
    <div style={styles.detailWrap}>
      {details.map((e, i) => {
        const isAgent = e.type === 'agent:done';
        const isMcp   = e.type === 'mcp:result';
        const label   = isAgent
          ? `${shortModelName(e.payload.model)} / ${e.payload.skill}`
          : `mcp: ${e.payload.tool}`;
        const raw     = isAgent ? e.payload.data : (e.payload.result ?? e.payload.error);
        let display;
        try {
          const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
          display = JSON.stringify(parsed, null, 2);
        } catch {
          display = typeof raw === 'string' ? raw : JSON.stringify(raw, null, 2);
        }
        return (
          <div key={i} style={styles.detailBlock}>
            <div style={{ ...styles.detailLabel, color: isAgent ? '#f97316' : '#3b82f6' }}>
              {isAgent ? '🧠' : '🔧'} {label}
              {e.payload.error && <span style={{ color: '#ef4444', marginLeft: 8 }}>error</span>}
            </div>
            <pre style={styles.detailPre}>{display}</pre>
          </div>
        );
      })}
    </div>
  );
}

// ─── Main dashboard ───────────────────────────────────────────────────────────

function loadPersistedState() {
  try {
    const s = localStorage.getItem('octopus:state');
    return s ? JSON.parse(s) : null;
  } catch { return null; }
}

function persistState(patch) {
  try {
    const existing = loadPersistedState() ?? {};
    localStorage.setItem('octopus:state', JSON.stringify({ ...existing, ...patch }));
  } catch {}
}

export default function OctopusDashboard() {
  const saved = loadPersistedState();
  const [activeTab, setActiveTab] = useState(saved?.activeTab ?? 'security');
  const [events, setEvents] = useState(saved?.events ?? []);
  const [expandedSteps, setExpandedSteps] = useState(new Set());
  const [running, setRunning] = useState(false);
  const [pipelinesRunning, setPipelinesRunning] = useState(false);
  const [done, setDone] = useState(saved?.done ?? false);
  const [prUrl, setPrUrl] = useState(saved?.prUrl ?? null);
  const [jiraKey, setJiraKey] = useState(saved?.jiraKey ?? '');
  const [cdStatus, setCdStatus] = useState(saved?.cdStatus ?? null);
  const [showCosts, setShowCosts] = useState(false);
  const [tokenUsage, setTokenUsage] = useState(saved?.tokenUsage ?? null);
  const [resetting, setResetting] = useState(false);
  const [deployStatus, setDeployStatus] = useState(null); // null | 'running' | { uiUrl, lambdaArn }
  const [serverRunning, setServerRunning] = useState(false);
  const deployEsRef = useRef(null);
  const eventSourceRef = useRef(null);
  const cdEsRef = useRef(null);
  const logRef = useRef(null);

  useEffect(() => {}, []);

  function startPipeline(flow) {
    setEvents([]);
    setRunning(true);
    setDone(false);
    setPrUrl(null);
    setCdStatus(null);
    
    setTokenUsage(null);
    setShowCosts(false);
    persistState({ events: [], done: false, prUrl: null, cdStatus: null, tokenUsage: null, activeTab: flow });

    const endpoint = flow === 'refactor'
      ? `/api/run?flow=refactor${jiraKey ? `&jira=${jiraKey}` : ''}`
      : `/api/run?flow=${flow}&cloudOrchestrator=true`;
    const es = new EventSource(endpoint);
    eventSourceRef.current = es;

    es.onmessage = (e) => {
      const event = JSON.parse(e.data);
      setEvents((prev) => {
        const next = [...prev, event];
        persistState({ events: next });
        return next;
      });
      if (event.type === 'pipeline:done') {
        setDone(true);
        setRunning(false);
        setPrUrl(event.payload.prUrl);
        setTokenUsage(event.payload.tokenUsage ?? null);
        persistState({ done: true, prUrl: event.payload.prUrl, tokenUsage: event.payload.tokenUsage ?? null });
        es.close();

        // Auto-watch for merge + deploy — refactor flow only
        if (flow === 'refactor' && event.payload.prUrl) {
          const prMatch = event.payload.prUrl.match(/\/pull\/(\d+)/);
          if (prMatch) {
            setCdStatus('watching');
            const cdEs = new EventSource(`/api/watch-merge?pr=${prMatch[1]}`);
            cdEsRef.current = cdEs;
            cdEs.onmessage = (ce) => {
              let cdEvent; try { cdEvent = JSON.parse(ce.data); } catch { return; }
              if (cdEvent.type === 'cd:merged') { setCdStatus('merged'); cdEs.close(); startDeploy(); }
              if (cdEvent.type === 'cd:skip')   { setCdStatus('skip');   cdEs.close(); }
              if (cdEvent.type === 'cd:error')  { setCdStatus(null);     cdEs.close(); }
            };
            cdEs.onerror = () => { if (cdEs.readyState === EventSource.CLOSED) setCdStatus(null); };
          }
        }
      }
    };
    es.onerror = () => {
      // Only stop if the server closed the connection (CLOSED), not on transient tab-switch errors
      if (es.readyState === EventSource.CLOSED) { setRunning(false); }
    };
  }

  async function resetDemo() {
    if (anyRunning || resetting) return;
    setResetting(true);
    try {
      const res = await fetch('/api/demo-reset', { method: 'POST' });
      const { ok } = await res.json();
      if (ok) {
        localStorage.removeItem('octopus:state');
        setEvents([]); setDone(false); setPrUrl(null); setCdStatus(null); setTokenUsage(null); setDeployStatus(null);
      }
    } finally {
      setResetting(false);
    }
  }

  function startDeploy() {
    setDeployStatus('running');
    deployEsRef.current?.close();
    const es = new EventSource('/api/deploy');
    deployEsRef.current = es;
    es.onmessage = (e) => {
      let event;
      try { event = JSON.parse(e.data); } catch { return; }
      if (event.type === 'deploy:done') {
        setDeployStatus(event.payload);
        es.close();
      }
    };
    es.onerror = () => { if (es.readyState === EventSource.CLOSED) setDeployStatus(null); };
  }

  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [events]);

  useEffect(() => { return () => { eventSourceRef.current?.close(); cdEsRef.current?.close(); }; }, []);


  const steps = buildStepSummary(events);

  function toggleStep(id) {
    setExpandedSteps((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
  }

  const anyRunning = running || pipelinesRunning;

  const switchTab = (key) => {
    if (anyRunning) return; // block tab switching while any pipeline is running
    setActiveTab(key);
    persistState({ activeTab: key });
    setEvents([]);
    setDone(false);
    setPrUrl(null);
    setCdStatus(null);
    setTokenUsage(null);
    setShowCosts(false);
    persistState({ events: [], done: false, prUrl: null, cdStatus: null, tokenUsage: null });
    eventSourceRef.current?.close();
  };

  return (
    <div style={styles.root}>
      <header style={styles.header}>
        <span style={styles.logo}>🐙</span>
        <h1 style={styles.title}>Octopus</h1>
        <span style={styles.subtitle}>Multi-model agentic AI pipeline</span>
        <button
          style={{ marginLeft: 'auto', padding: '4px 12px', fontSize: 12, borderRadius: 6,
            border: '1px solid #374151', background: resetting ? '#1f2937' : '#111827',
            color: resetting ? '#6b7280' : '#9ca3af', cursor: anyRunning || resetting ? 'not-allowed' : 'pointer' }}
          disabled={anyRunning || resetting}
          onClick={resetDemo}
        >
          {resetting ? 'Resetting…' : 'Reset Demo'}
        </button>
      </header>

      <div style={styles.tabs}>
        <button
          style={{
            ...styles.tab,
            ...(activeTab === 'security' ? { borderBottom: '2px solid #ef4444', color: '#ef4444' } : {}),
            ...(anyRunning && activeTab !== 'security' ? { opacity: 0.3, cursor: 'not-allowed' } : {}),
          }}
          disabled={anyRunning && activeTab !== 'security'}
          onClick={() => switchTab('security')}
        >Security Scan</button>
        {Object.entries(FLOWS).map(([key, { label, color }]) => {
          const isActive = activeTab === key;
          const isLocked = anyRunning && !isActive;
          return (
            <button key={key}
              style={{
                ...styles.tab,
                ...(isActive ? { borderBottom: `2px solid ${color}`, color } : {}),
                ...(isLocked ? { opacity: 0.3, cursor: 'not-allowed' } : {}),
              }}
              disabled={isLocked}
              onClick={() => switchTab(key)}
            >{label}</button>
          );
        })}
      </div>

      {activeTab === 'security' ? (
        <PipelineCompareTab onRunningChange={setPipelinesRunning} />
      ) : (
        <>
          <div style={styles.layout}>
            <div style={styles.stepPanel}>
              <h3 style={styles.panelTitle}>Pipeline Steps</h3>
              {steps.length === 0 && !running && <p style={styles.hint}>Hit Run to start the pipeline</p>}
              {steps.map((step) => {
                const expanded = expandedSteps.has(step.id);
                const hasDetail = step.details?.length > 0;
                return (
                  <div key={step.id} style={styles.stepBlock}>
                    <div
                      style={{ ...styles.stepRow, cursor: hasDetail ? 'pointer' : 'default' }}
                      onClick={() => hasDetail && toggleStep(step.id)}
                    >
                      <span style={styles.stepIcon}>{STEP_ICONS[step.id] ?? '▸'}</span>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ ...styles.stepLabel, color: step.failed ? '#ef4444' : step.done ? '#10b981' : step.active ? '#f97316' : '#6b7280' }}>
                          {step.label}
                        </div>
                        {step.summary && <div style={styles.stepSummary}>{step.summary}</div>}
                      </div>
                      <span style={styles.stepStatus}>{step.failed ? '✗' : step.done ? '✓' : step.active ? '…' : ''}</span>
                      {hasDetail && (
                        <span style={{ ...styles.chevron, transform: expanded ? 'rotate(90deg)' : 'none' }}>›</span>
                      )}
                    </div>
                    {expanded && <StepDetail details={step.details} />}
                  </div>
                );
              })}
            </div>

            <div style={styles.agentPanel}>
              <h3 style={styles.panelTitle}>Agent Activity</h3>
              <div style={styles.agentFeed} ref={logRef}>
                {events.filter((e) => e.type.startsWith('agent:')).map((e, i) => (
                  <div key={i} style={styles.agentEvent}>
                    <span style={{ ...styles.modelBadge, background: MODEL_COLORS[e.payload.model] ?? '#6b7280' }}>
                      {shortModelName(e.payload.model)}
                    </span>
                    <span style={styles.agentSkill}>{e.payload.skill}</span>
                    {e.type === 'agent:done' && <span style={styles.agentDone}>✓ done</span>}
                  </div>
                ))}
                {events.length === 0 && <p style={styles.hint}>Agent calls will appear here</p>}
              </div>
            </div>

            <div style={styles.logPanel}>
              <h3 style={styles.panelTitle}>Event Log</h3>
              <div style={styles.logFeed}>
                {events.map((e, i) => (
                  <div key={i} style={styles.logLine}>
                    <span style={styles.logTs}>{e.ts?.slice(11, 19)}</span>
                    <span style={{ ...styles.logType, color: eventColor(e.type) }}>{e.type}</span>
                    <span style={styles.logMsg}>{e.payload?.summary ?? e.payload?.label ?? ''}</span>
                  </div>
                ))}
                {events.length === 0 && <p style={styles.hint}>Events will stream here</p>}
              </div>
            </div>
          </div>

          <div style={styles.bottomBar}>
            {done && prUrl && (
              <a href={prUrl} target="_blank" rel="noreferrer" style={styles.prLink}>
                🔀 Pull Request Created →
              </a>
            )}
            {deployStatus === 'running' && (
              <span style={{ fontSize: 13, color: '#0ea5e9' }}>☁️ Deploying to LocalStack…</span>
            )}
            {deployStatus && deployStatus !== 'running' && deployStatus.uiUrl && (
              <a href={deployStatus.uiUrl} target="_blank" rel="noreferrer" style={{ ...styles.prLink, background: '#0ea5e9' }}>
                ☁️ SkyRoute Live →
              </a>
            )}
            {deployStatus && deployStatus !== 'running' && deployStatus.apiUrl && (
              <a href={deployStatus.apiUrl} target="_blank" rel="noreferrer" style={{ ...styles.prLink, background: '#7c3aed' }}>
                ⚡ Lambda API →
              </a>
            )}
            {cdStatus === 'watching' && <span style={styles.cdBadge}>⏳ Polling GitHub for merge…</span>}
            {cdStatus === 'skip'     && <span style={{ ...styles.cdBadge, color: '#6b7280' }}>PR closed without merge</span>}
            {activeTab === 'refactor' && (
              <input style={styles.jiraInput} placeholder="Jira ticket (e.g. OCTOPUS1-23)"
                value={jiraKey} onChange={(e) => setJiraKey(e.target.value)} disabled={running} />
            )}
            {running && (
              <button style={styles.stopBtn} onClick={() => {
                fetch('/api/stop', { method: 'POST' });
                setRunning(false);
                setDone(false);
                eventSourceRef.current?.close();
              }}>
                ■ Stop
              </button>
            )}
            <button
              style={{ ...styles.runBtn, background: FLOWS[activeTab]?.color ?? '#6b7280', opacity: anyRunning ? 0.4 : 1 }}
              disabled={anyRunning || (activeTab === 'refactor' && !jiraKey)}
              onClick={() => startPipeline(activeTab)}
            >
              {`Run ${FLOWS[activeTab]?.label ?? activeTab}`}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

// ─── Token Cost Panel ─────────────────────────────────────────────────────────

const MODEL_DISPLAY = {
  claude:   { label: 'Claude',    color: '#f97316', free: false },
  gemini:   { label: 'Gemini',    color: '#3b82f6', free: false },
  gpt:      { label: 'GPT',       color: '#10b981', free: false },
  local:    { label: 'Local LLM', color: '#8b5cf6', free: true  },
};

function resolveModelGroup(model) {
  if (!model || model === 'local') return 'local';
  if (model.includes('claude')) return 'claude';
  if (model.includes('gemini')) return 'gemini';
  // gpt-oss is a local on-prem model — keep it separate from cloud GPT
  if (model.includes('gpt-oss') || model.includes('phi')) return 'local';
  if (model.includes('gpt')) return 'gpt';
  return 'local';
}

function TokenCostPanel({ tokenUsage, onClose }) {
  const { rows, total, totalSaved } = calcCost(tokenUsage);

  // Group by model family
  const groups = {};
  for (const r of rows) {
    const g = resolveModelGroup(r.model);
    if (!groups[g]) groups[g] = { inputTokens: 0, outputTokens: 0, cost: 0, savedCost: 0, free: r.isLocal, models: new Set() };
    groups[g].inputTokens  += r.inputTokens  ?? 0;
    groups[g].outputTokens += r.outputTokens ?? 0;
    groups[g].cost         += r.cost;
    groups[g].savedCost    += r.savedCost ?? 0;
    groups[g].models.add(r.model);
  }

  const maxTokens = Math.max(...Object.values(groups).map(g => g.inputTokens + g.outputTokens), 1);

  return (
    <div style={styles.costPanel}>
      <div style={styles.costPanelHeader}>
        <span style={{ fontWeight: 700, color: '#e5e7eb', fontSize: 13 }}>💰 Token Cost Breakdown</span>
        <button onClick={onClose} style={styles.closePanelBtn}>✕</button>
      </div>

      {/* Column headers */}
      <div style={styles.costRow}>
        <div style={{ fontSize: 10, color: '#4b5563', textTransform: 'uppercase', letterSpacing: 0.5 }}>Model</div>
        <div style={{ fontSize: 10, color: '#4b5563', textTransform: 'uppercase', letterSpacing: 0.5 }}>Tokens Used</div>
        <div style={{ fontSize: 10, color: '#4b5563', textTransform: 'uppercase', letterSpacing: 0.5, textAlign: 'right' }}>Actual Cost</div>
        <div style={{ fontSize: 10, color: '#22c55e', textTransform: 'uppercase', letterSpacing: 0.5, textAlign: 'right' }}>Saved vs Claude</div>
      </div>

      <div style={styles.costPanelBody}>
        {Object.entries(groups).map(([group, data]) => {
          const { label, color, free } = MODEL_DISPLAY[group] ?? { label: group, color: '#6b7280', free: false };
          const totalTokens = data.inputTokens + data.outputTokens;
          const barWidth = Math.round((totalTokens / maxTokens) * 100);
          return (
            <div key={group} style={styles.costRow}>
              <div style={styles.costRowLeft}>
                <span style={{ ...styles.modelBadge, background: color }}>{label}</span>
                <span style={{ fontSize: 11, color: '#6b7280' }}>{[...data.models].map(m => shortModelName(m)).filter((v,i,a)=>a.indexOf(v)===i).join(', ')}</span>
              </div>
              <div style={styles.costBarWrap}>
                <div style={{ ...styles.costBar, width: `${barWidth}%`, background: color + '55', borderRight: `2px solid ${color}` }} />
                <span style={{ position: 'absolute', right: 6, top: '50%', transform: 'translateY(-50%)', fontSize: 10, color: '#9ca3af' }}>
                  {(data.inputTokens / 1000).toFixed(1)}k in · {(data.outputTokens / 1000).toFixed(1)}k out
                </span>
              </div>
              <div style={{ textAlign: 'right' }}>
                <span style={{ fontSize: 13, fontWeight: 700, color: free ? '#10b981' : color }}>
                  {free ? '$0.00 (on-prem)' : `$${data.cost.toFixed(4)}`}
                </span>
              </div>
              <div style={{ textAlign: 'right' }}>
                {data.savedCost > 0
                  ? <span style={{ fontSize: 13, fontWeight: 700, color: '#22c55e' }}>-${data.savedCost.toFixed(4)}</span>
                  : <span style={{ fontSize: 13, color: '#6b7280' }}>n/a</span>
                }
              </div>
            </div>
          );
        })}
      </div>

      <div style={styles.costPanelFooter}>
        <span style={{ color: '#6b7280', fontSize: 12 }}>Total cloud spend</span>
        <span style={{ color: '#f59e0b', fontWeight: 900, fontSize: 18 }}>${total.toFixed(4)}</span>
        <span style={{ color: '#374151', fontSize: 18, marginLeft: 8, marginRight: 8 }}>·</span>
        <span style={{ color: '#6b7280', fontSize: 12 }}>Saved by running local LLM instead of Claude Sonnet</span>
        <span style={{ color: '#22c55e', fontWeight: 900, fontSize: 18 }}>-${totalSaved.toFixed(4)}</span>
      </div>
    </div>
  );
}

// ─── Shared stream opener (EPIPE-safe) ────────────────────────────────────────

function openPipelineStream(url, setState, esRef) {
  const es = new EventSource(url);
  esRef.current = es;
  es.onmessage = (e) => {
    let event;
    try { event = JSON.parse(e.data); } catch { return; }
    setState((prev) => ({ ...prev, events: [...(prev?.events ?? []), event] }));
    if (event.type === 'pipeline:done') {
      setState((prev) => ({ ...prev, running: false, done: true, tokenUsage: event.payload.tokenUsage ?? null }));
      es.close();
    }
  };
  // Only mark as stopped if the server actually closed — not on transient errors
  es.onerror = () => {
    if (es.readyState === EventSource.CLOSED) {
      setState((prev) => ({ ...prev, running: false }));
    }
  };
}

// ─── Pipeline Compare Tab (Deterministic vs Agentic) ──────────────────────────

function PipelineCompareTab({ onRunningChange }) {
  const [deterRun, setDeterRun] = useState(null);
  const [agentRun, setAgentRun] = useState(null);
  const deterEsRef = useRef(null);
  const agentEsRef = useRef(null);

  const isRunning = deterRun?.running || agentRun?.running;
  const bothDone  = deterRun?.done && agentRun?.done;

  useEffect(() => { onRunningChange?.(isRunning); }, [isRunning]);

  function startDeterministic() {
    deterEsRef.current?.close();
    setDeterRun({ events: [], running: true, done: false, tokenUsage: null });
    openPipelineStream('/api/run?flow=security&deterministic=true', setDeterRun, deterEsRef);
  }

  function stopDeterministic() {
    fetch('/api/stop', { method: 'POST' });
    deterEsRef.current?.close();
    setDeterRun((prev) => prev ? { ...prev, running: false } : prev);
  }

  function startAgentic() {
    agentEsRef.current?.close();
    setAgentRun({ events: [], running: true, done: false, tokenUsage: null });
    openPipelineStream('/api/run?flow=security', setAgentRun, agentEsRef);
  }

  function stopAgentic() {
    fetch('/api/stop', { method: 'POST' });
    agentEsRef.current?.close();
    setAgentRun((prev) => prev ? { ...prev, running: false } : prev);
  }

  useEffect(() => {
    return () => { deterEsRef.current?.close(); agentEsRef.current?.close(); };
  }, []);

  const deterCost = calcCost(deterRun?.tokenUsage);
  const agentCost = calcCost(agentRun?.tokenUsage);
  const delta = Math.abs(agentCost.total - deterCost.total);

  return (
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      <div style={styles.compareControls}>
        <span style={styles.compareLabel}>Security Flow</span>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginLeft: 'auto' }}>
          <span style={{ fontSize: 11, color: '#10b981', fontWeight: 600 }}>Deterministic</span>
          {deterRun?.running && (
            <button style={styles.stopBtn} onClick={stopDeterministic}>■ Stop</button>
          )}
          <button
            style={{ ...styles.runBtn, background: '#10b981', opacity: isRunning ? 0.4 : 1 }}
            disabled={isRunning}
            onClick={startDeterministic}
          >
            {deterRun?.running ? 'Running…' : '▶ Run'}
          </button>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginLeft: 16 }}>
          <span style={{ fontSize: 11, color: '#f97316', fontWeight: 600 }}>Agentic</span>
          {agentRun?.running && (
            <button style={styles.stopBtn} onClick={stopAgentic}>■ Stop</button>
          )}
          <button
            style={{ ...styles.runBtn, background: '#f97316', opacity: isRunning ? 0.4 : 1 }}
            disabled={isRunning}
            onClick={startAgentic}
          >
            {agentRun?.running ? 'Running…' : '▶ Run'}
          </button>
        </div>
      </div>

      <div style={styles.compareGrid}>
        <RunColumn
          title="Deterministic"
          subtitle="pipeline.js · 9 fixed steps"
          accentColor="#10b981"
          run={deterRun}
          predefinedSteps={DETERMINISTIC_STEPS}
        />
        <RunColumn
          title="Agentic"
          subtitle="Claude · LLM-decided steps"
          accentColor="#f97316"
          run={agentRun}
          hideStepIds={['agent-loop']}
        />
      </div>

      {bothDone && (
        <div style={styles.savingsBanner}>
          <CostTable label="Deterministic" costResult={deterCost} accentColor="#10b981" />
          <div style={styles.savingsMiddle}>
            <div style={{ fontSize: 32, fontWeight: 900, color: '#6366f1', lineHeight: 1 }}>
              ${delta.toFixed(4)}
            </div>
            <div style={styles.savingsLabel}>
              {agentCost.total > deterCost.total ? 'agentic costs more' :
               deterCost.total > agentCost.total ? 'deterministic costs more' : 'same cost'}
            </div>
          </div>
          <CostTable label="Agentic" costResult={agentCost} accentColor="#f97316" />
        </div>
      )}

      {!deterRun && (
        <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <p style={{ color: '#374151', fontSize: 14, textAlign: 'center' }}>
            Run Comparison to see the deterministic pipeline vs the agentic orchestrator side by side.
            <br />Same security flow — different orchestration approach.
          </p>
        </div>
      )}
    </div>
  );
}

// ─── Compare Tab ──────────────────────────────────────────────────────────────

function CompareTab() {
  const [flow, setFlow] = useState('security');
  const [jiraKey, setJiraKey] = useState('');
  const [localRun, setLocalRun] = useState(null);   // { events, running, done, tokenUsage }
  const [cloudRun, setCloudRun] = useState(null);
  const localEsRef = useRef(null);
  const cloudEsRef = useRef(null);

  const isRunning = localRun?.running || cloudRun?.running;
  const bothDone  = localRun?.done && cloudRun?.done;

  function startComparison() {
    localEsRef.current?.close();
    cloudEsRef.current?.close();
    setLocalRun({ events: [], running: true, done: false, tokenUsage: null });
    setCloudRun({ events: [], running: true, done: false, tokenUsage: null });
    openStream(false, setLocalRun, localEsRef, flow, jiraKey);
    openStream(true,  setCloudRun, cloudEsRef, flow, jiraKey);
  }

  function openStream(cloudOrch, setState, esRef, flow, jiraKey) {
    let url = `/api/run?flow=${flow}&cloudOrchestrator=true`;
    if (flow === 'refactor' && jiraKey) url += `&jira=${jiraKey}`;

    const es = new EventSource(url);
    esRef.current = es;

    es.onmessage = (e) => {
      let event;
      try { event = JSON.parse(e.data); } catch { return; }
      setState((prev) => ({ ...prev, events: [...(prev?.events ?? []), event] }));
      if (event.type === 'pipeline:done') {
        setState((prev) => ({ ...prev, running: false, done: true, tokenUsage: event.payload.tokenUsage }));
        es.close();
      }
    };
    es.onerror = () => { setState((prev) => ({ ...prev, running: false })); es.close(); };
  }

  useEffect(() => {
    return () => { localEsRef.current?.close(); cloudEsRef.current?.close(); };
  }, []);

  const localCost = calcCost(localRun?.tokenUsage);
  const cloudCost = calcCost(cloudRun?.tokenUsage);
  const savingsPct = cloudCost.total > 0
    ? Math.round((1 - localCost.total / cloudCost.total) * 100)
    : null;

  return (
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      {/* Controls */}
      <div style={styles.compareControls}>
        <span style={styles.compareLabel}>Flow:</span>
        {Object.entries(FLOWS).map(([key, { label, color }]) => (
          <button key={key}
            style={{ ...styles.flowBtn, ...(flow === key ? { background: color, color: '#fff' } : {}) }}
            onClick={() => setFlow(key)} disabled={isRunning}
          >{label}</button>
        ))}
        {flow === 'refactor' && (
          <input style={{ ...styles.jiraInput, marginLeft: 12 }}
            placeholder="Jira ticket (e.g. OCTOPUS1-23)"
            value={jiraKey} onChange={(e) => setJiraKey(e.target.value)} disabled={isRunning} />
        )}
        <button
          style={{ ...styles.runBtn, background: '#f59e0b', marginLeft: 'auto', opacity: isRunning ? 0.6 : 1 }}
          disabled={isRunning || (flow === 'refactor' && !jiraKey)}
          onClick={startComparison}
        >
          {isRunning ? 'Running both…' : 'Run Comparison'}
        </button>
      </div>

      {/* Side-by-side runs */}
      <div style={styles.compareGrid}>
        <RunColumn
          title="Local Orchestrator"
          subtitle="gpt-oss:20b (free · on-prem)"
          accentColor="#10b981"
          run={localRun}
        />
        <RunColumn
          title="All Cloud"
          subtitle="Claude as orchestrator"
          accentColor="#f97316"
          run={cloudRun}
        />
      </div>

      {/* Savings banner */}
      {bothDone && (
        <div style={styles.savingsBanner}>
          <CostTable label="Local Orchestrator" costResult={localCost} accentColor="#10b981" />
          <div style={styles.savingsMiddle}>
            {savingsPct !== null && savingsPct > 0 ? (
              <>
                <div style={styles.savingsPct}>{savingsPct}%</div>
                <div style={styles.savingsLabel}>cheaper with<br/>local orchestrator</div>
                <div style={styles.savingsDelta}>
                  saves ${(cloudCost.total - localCost.total).toFixed(4)} per run
                </div>
              </>
            ) : (
              <div style={styles.savingsLabel}>Costs equal</div>
            )}
          </div>
          <CostTable label="All Cloud" costResult={cloudCost} accentColor="#f97316" />
        </div>
      )}

      {!localRun && (
        <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <p style={{ color: '#374151', fontSize: 14, textAlign: 'center' }}>
            Run Comparison to see local orchestrator vs all-cloud cost side by side.
            <br />The same pipeline — different orchestration cost.
          </p>
        </div>
      )}
    </div>
  );
}

function extractPipelineMeta(events) {
  let branch = null, jiraKey = null, jiraUrl = null,
      prUrl = null, prNumber = null,
      ciBuildUrl = null, cdBuildUrl = null, deployUrl = null, apiUrl = null;
  for (const e of events) {
    // Branch name from step labels or summaries (overridden by pipeline:done)
    if (e.type === 'step:start' || e.type === 'step:done') {
      const text = (e.payload?.label ?? '') + ' ' + (e.payload?.summary ?? '');
      const m = text.match(/octopus\/[\w.\-]+/);
      if (m && !branch) branch = m[0];
    }
    // Jira key from jira-create (deterministic) or jira_issues (agentic)
    if (e.type === 'step:done' && (e.payload?.step === 'jira-create' || e.payload?.step === 'jira_issues')) {
      const key = (e.payload?.summary ?? '').match(/[A-Z][A-Z0-9]+-\d+/)?.[0];
      if (key) jiraKey = key;
    }
    // Also scan mcp:result for jira key
    if (e.type === 'mcp:result' && !jiraKey) {
      const text = JSON.stringify(e.payload?.result ?? '');
      const key = text.match(/[A-Z][A-Z0-9]+-\d+/)?.[0];
      if (key) jiraKey = key;
    }
    // PR from step:done for pr or create_pull_request
    if (e.type === 'step:done' && (e.payload?.step === 'pr' || e.payload?.step === 'create_pull_request')) {
      const summary = e.payload?.summary ?? '';
      const urlMatch = summary.match(/https?:\/\/[^\s]+\/pull\/(\d+)/);
      if (urlMatch) { prUrl = urlMatch[0]; prNumber = urlMatch[1]; }
    }
    // Authoritative values from pipeline:done
    if (e.type === 'pipeline:done') {
      if (e.payload?.prUrl)       { prUrl = e.payload.prUrl; const m = prUrl.match(/\/pull\/(\d+)/); if (m) prNumber = m[1]; }
      if (e.payload?.jiraUrl)     jiraUrl    = e.payload.jiraUrl;
      if (e.payload?.patchBranch) branch     = e.payload.patchBranch;
      if (e.payload?.ciBuildUrl)  ciBuildUrl = e.payload.ciBuildUrl;
      if (e.payload?.deployResult?.buildUrl) cdBuildUrl = e.payload.deployResult.buildUrl;
      if (e.payload?.deployResult?.uiUrl)    deployUrl  = e.payload.deployResult.uiUrl;
      if (e.payload?.deployResult?.apiUrl)   apiUrl     = e.payload.deployResult.apiUrl;
    }
  }
  return { branch, jiraKey, jiraUrl, prUrl, prNumber, ciBuildUrl, cdBuildUrl, deployUrl, apiUrl };
}

function RunColumn({ title, subtitle, accentColor, run, predefinedSteps, hideStepIds }) {
  const liveSteps = buildStepSummary(run?.events ?? []);
  const agentEvents = (run?.events ?? []).filter((e) => e.type.startsWith('agent:'));
  const meta = extractPipelineMeta(run?.events ?? []);
  const ref = useRef(null);

  useEffect(() => {
    if (ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [agentEvents.length]);

  // Build the displayed step list:
  // - predefinedSteps: merge live state into the fixed list, show all steps upfront
  // - hideStepIds: filter out internal wrapper steps (e.g. agent-loop)
  const steps = predefinedSteps
    ? predefinedSteps.map((s) => {
        const live = liveSteps.find((l) => l.id === s.id);
        return live ?? { ...s, active: false, done: false, summary: null };
      })
    : liveSteps.filter((s) => !(hideStepIds ?? []).includes(s.id));

  return (
    <div style={{ ...styles.runColumn, borderTop: `3px solid ${accentColor}` }}>
      <div style={styles.runColHeader}>
        <span style={{ ...styles.runColTitle, color: accentColor }}>{title}</span>
        <span style={styles.runColSub}>{subtitle}</span>
        {run?.running && <span style={{ ...styles.runBadge, background: accentColor }}>running</span>}
        {run?.done   && <span style={{ ...styles.runBadge, background: '#10b981' }}>done</span>}
      </div>

      {/* Branch / Jira / PR / CI / CD / Deploy metadata strip */}
      {(meta.branch || meta.jiraKey || meta.prNumber || meta.ciBuildUrl || meta.cdBuildUrl || meta.deployUrl || meta.apiUrl) && (
        <div style={styles.metaStrip}>
          {meta.branch && (() => {
            const url = meta.prUrl ? meta.prUrl.replace(/\/pull\/\d+.*$/, `/tree/${meta.branch}`) : null;
            return url
              ? <a href={url} target="_blank" rel="noreferrer" style={{ ...styles.metaChip, color: '#9ca3af', textDecoration: 'none' }}>⎇ {meta.branch}</a>
              : <span style={styles.metaChip} title={meta.branch}><span style={{ color: '#6b7280' }}>⎇</span> {meta.branch}</span>;
          })()}
          {meta.jiraKey && (
            meta.jiraUrl
              ? <a href={meta.jiraUrl} target="_blank" rel="noreferrer" style={{ ...styles.metaChip, color: '#60a5fa', textDecoration: 'none' }}>🎫 {meta.jiraKey}</a>
              : <span style={{ ...styles.metaChip, color: '#60a5fa' }}>🎫 {meta.jiraKey}</span>
          )}
          {meta.prNumber && meta.prUrl && (
            <a href={meta.prUrl} target="_blank" rel="noreferrer" style={{ ...styles.metaChip, color: '#a78bfa', textDecoration: 'none' }}>🔀 PR #{meta.prNumber}</a>
          )}
          {meta.ciBuildUrl && (
            <a href={meta.ciBuildUrl} target="_blank" rel="noreferrer" style={{ ...styles.metaChip, color: '#f97316', textDecoration: 'none' }}>🔨 CI build</a>
          )}
          {meta.cdBuildUrl && (
            <a href={meta.cdBuildUrl} target="_blank" rel="noreferrer" style={{ ...styles.metaChip, color: '#f59e0b', textDecoration: 'none' }}>🚀 CD build</a>
          )}
          {meta.deployUrl && (() => {
            // Docker-internal hostnames (e.g. octopus-localstack) aren't reachable from the
            // host browser — rewrite to localhost so the link actually opens.
            const browserUrl = meta.deployUrl.replace(/https?:\/\/[^/:]+(:(\d+))/, (_, port) => `http://localhost${port}`);
            return <a href={browserUrl} target="_blank" rel="noreferrer" style={{ ...styles.metaChip, color: '#10b981', textDecoration: 'none' }}>🌐 Live app</a>;
          })()}
          {meta.apiUrl && (
            <a href={meta.apiUrl} target="_blank" rel="noreferrer" style={{ ...styles.metaChip, color: '#34d399', textDecoration: 'none' }}>⚡ Lambda API</a>
          )}
        </div>
      )}

      {/* Steps */}
      <div style={styles.runColSteps}>
        {steps.map((step) => {
          const icon = STEP_ICONS[step.id] ?? (step.active ? '▸' : step.done ? null : '○');
          return (
            <div key={step.id} style={styles.miniStepRow}>
              <span style={{ fontSize: 12, width: 16, flexShrink: 0, textAlign: 'center',
                             color: step.failed ? '#ef4444' : step.done ? '#10b981' : step.active ? accentColor : '#374151' }}>
                {step.failed ? '✗' : step.done ? '✓' : icon}
              </span>
              <span style={{ fontSize: 11, color: step.done ? '#9ca3af' : step.active ? '#e5e7eb' : '#4b5563',
                             fontStyle: (!run && !step.done && !step.active) ? 'italic' : 'normal' }}>
                {step.label}
              </span>
              {step.done && step.summary && (
                <span style={{ fontSize: 10, color: '#4b5563', marginLeft: 'auto', maxWidth: 120,
                               overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {step.summary}
                </span>
              )}
            </div>
          );
        })}
        {steps.length === 0 && <span style={{ fontSize: 11, color: '#374151' }}>Waiting for LLM decisions…</span>}
      </div>

      {/* Agent feed */}
      <div style={styles.runColFeed} ref={ref}>
        {agentEvents.map((e, i) => (
          <div key={i} style={styles.miniAgentRow}>
            <span style={{ ...styles.modelBadge, background: MODEL_COLORS[e.payload.model] ?? '#6b7280', fontSize: 10 }}>
              {shortModelName(e.payload.model)}
            </span>
            <span style={{ fontSize: 11, color: '#9ca3af' }}>{e.payload.skill}</span>
            {e.type === 'agent:done' && <span style={{ fontSize: 10, color: '#10b981', marginLeft: 'auto' }}>✓</span>}
          </div>
        ))}
      </div>
    </div>
  );
}

function CostTable({ label, costResult, accentColor }) {
  const { rows, total } = costResult;
  return (
    <div style={styles.costTable}>
      <div style={{ ...styles.costTableTitle, color: accentColor }}>{label}</div>
      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11 }}>
        <thead>
          <tr>
            <th style={styles.th}>Model</th>
            <th style={{ ...styles.th, textAlign: 'right' }}>In</th>
            <th style={{ ...styles.th, textAlign: 'right' }}>Out</th>
            <th style={{ ...styles.th, textAlign: 'right' }}>Cost</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              <td style={styles.td}>{r.slot}<br /><span style={{ color: '#6b7280', fontSize: 10 }}>{r.model}</span></td>
              <td style={{ ...styles.td, textAlign: 'right' }}>{r.inputTokens?.toLocaleString()}</td>
              <td style={{ ...styles.td, textAlign: 'right' }}>{r.outputTokens?.toLocaleString()}</td>
              <td style={{ ...styles.td, textAlign: 'right', color: r.isLocal ? '#10b981' : '#e5e7eb' }}>
                {r.isLocal ? 'free' : `$${r.cost.toFixed(4)}`}
              </td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <td colSpan={3} style={{ ...styles.td, fontWeight: 700, color: '#e5e7eb' }}>Total</td>
            <td style={{ ...styles.td, textAlign: 'right', fontWeight: 700, color: accentColor }}>
              ${total.toFixed(4)}
            </td>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function buildStepSummary(events) {
  const stepCounts = {};
  const steps = [];
  let currentKey = null;
  const activeMap = new Map(); // stepId → current unique key

  for (const e of events) {
    if (e.type === 'step:start') {
      const stepId = e.payload.step;
      stepCounts[stepId] = (stepCounts[stepId] ?? 0) + 1;
      const key = stepCounts[stepId] > 1 ? `${stepId}-${stepCounts[stepId]}` : stepId;
      const entry = { id: key, label: e.payload.label, active: true, done: false, summary: null, details: [] };
      steps.push(entry);
      activeMap.set(stepId, key);
      currentKey = key;
    }
    if (e.type === 'step:done') {
      const key = activeMap.get(e.payload.step);
      const entry = steps.find((s) => s.id === key);
      if (entry) { entry.active = false; entry.done = true; entry.failed = !!e.payload.failed; entry.summary = e.payload.summary; }
      if (key === currentKey) currentKey = null;
    }
    if (currentKey && (e.type === 'agent:done' || e.type === 'mcp:result')) {
      const entry = steps.find((s) => s.id === currentKey);
      if (entry) entry.details.push(e);
    }
  }
  return steps;
}

function shortModelName(model) {
  if (model?.includes('claude')) return 'Claude';
  if (model?.includes('gemini')) return 'Gemini';
  if (model?.includes('gpt-oss')) return 'Local LLM';
  if (model?.includes('gpt')) return 'GPT';
  if (model?.includes('phi')) return 'Phi';
  return model?.split(':')[0] ?? 'local';
}

function eventColor(type) {
  if (type.startsWith('agent')) return '#f97316';
  if (type.startsWith('mcp'))   return '#3b82f6';
  if (type.startsWith('step'))  return '#10b981';
  if (type === 'pipeline:done') return '#8b5cf6';
  return '#9ca3af';
}

// ─── Styles ───────────────────────────────────────────────────────────────────

const styles = {
  root:        { fontFamily: 'monospace', background: '#0f0f0f', color: '#e5e7eb', minHeight: '100vh', display: 'flex', flexDirection: 'column' },
  header:      { display: 'flex', alignItems: 'center', gap: 12, padding: '20px 32px', borderBottom: '1px solid #1f1f1f' },
  logo:        { fontSize: 32 },
  title:       { margin: 0, fontSize: 24, fontWeight: 700, color: '#f9fafb' },
  subtitle:    { fontSize: 13, color: '#6b7280' },
  tabs:        { display: 'flex', borderBottom: '1px solid #1f1f1f', padding: '0 32px' },
  tab:         { background: 'none', border: 'none', borderBottom: '2px solid transparent', color: '#6b7280', cursor: 'pointer', fontSize: 14, fontFamily: 'monospace', padding: '12px 20px' },
  layout:      { display: 'grid', gridTemplateColumns: '260px 1fr 320px', gap: 1, flex: 1, overflow: 'hidden' },
  stepPanel:   { background: '#111', padding: 20, overflowY: 'auto', borderRight: '1px solid #1f1f1f' },
  agentPanel:  { background: '#0f0f0f', padding: 20, overflowY: 'auto', borderRight: '1px solid #1f1f1f' },
  logPanel:    { background: '#111', padding: 20, overflowY: 'auto' },
  panelTitle:  { margin: '0 0 16px', fontSize: 12, textTransform: 'uppercase', color: '#4b5563', letterSpacing: 1 },
  hint:        { color: '#374151', fontSize: 13 },
  stepBlock:   { marginBottom: 14 },
  stepRow:     { display: 'flex', alignItems: 'flex-start', gap: 10, userSelect: 'none' },
  stepIcon:    { fontSize: 16, width: 24, flexShrink: 0 },
  stepLabel:   { fontSize: 13, fontWeight: 600 },
  stepSummary: { fontSize: 12, color: '#6b7280', marginTop: 2 },
  stepStatus:  { fontSize: 14, color: '#10b981', flexShrink: 0 },
  chevron:     { fontSize: 16, color: '#4b5563', flexShrink: 0, transition: 'transform 0.15s', lineHeight: 1 },
  detailWrap:  { marginTop: 8, borderLeft: '2px solid #1f2937', paddingLeft: 12, display: 'flex', flexDirection: 'column', gap: 10 },
  detailBlock: { display: 'flex', flexDirection: 'column', gap: 4 },
  detailLabel: { fontSize: 11, fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0.5 },
  detailPre:   { margin: 0, fontSize: 11, color: '#9ca3af', background: '#0a0a0a', padding: '8px 10px', borderRadius: 4, overflowX: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-all', maxHeight: 300, overflowY: 'auto' },
  detailEmpty: { fontSize: 11, color: '#374151', paddingLeft: 12 },
  agentFeed:   { display: 'flex', flexDirection: 'column', gap: 10 },
  agentEvent:  { display: 'flex', alignItems: 'center', gap: 10, padding: '8px 12px', background: '#1a1a1a', borderRadius: 6 },
  modelBadge:  { fontSize: 11, fontWeight: 700, padding: '2px 8px', borderRadius: 4, color: '#fff' },
  agentSkill:  { fontSize: 13, color: '#d1d5db', flex: 1 },
  agentDone:   { fontSize: 12, color: '#10b981' },
  logFeed:     { display: 'flex', flexDirection: 'column', gap: 4 },
  logLine:     { display: 'flex', gap: 8, fontSize: 12 },
  logTs:       { color: '#374151', flexShrink: 0, width: 60 },
  logType:     { flexShrink: 0, width: 120, fontSize: 11 },
  logMsg:      { color: '#9ca3af', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  bottomBar:   { display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: 20, padding: '16px 32px', borderTop: '1px solid #1f1f1f' },
  jiraInput:   { background: '#1a1a1a', border: '1px solid #374151', borderRadius: 6, color: '#e5e7eb', fontFamily: 'monospace', fontSize: 13, padding: '8px 12px', width: 220 },
  prLink:      { color: '#3b82f6', textDecoration: 'none', fontSize: 14 },
  watchBtn:    { background: '#1f2937', border: '1px solid #374151', borderRadius: 6, color: '#9ca3af', cursor: 'pointer', fontFamily: 'monospace', fontSize: 13, padding: '8px 16px' },
  stopBtn:     { background: '#1f2937', border: '1px solid #ef4444', borderRadius: 6, color: '#ef4444', cursor: 'pointer', fontFamily: 'monospace', fontSize: 13, fontWeight: 700, padding: '8px 16px' },
  cdBadge:     { fontSize: 13, color: '#f59e0b' },
  runBtn:      { border: 'none', borderRadius: 6, color: '#fff', cursor: 'pointer', fontFamily: 'monospace', fontSize: 14, fontWeight: 700, padding: '10px 24px' },

  // Token cost panel
  costBtn:         { background: '#1a1a1a', border: '1px solid #f59e0b', borderRadius: 6, color: '#f59e0b', cursor: 'pointer', fontFamily: 'monospace', fontSize: 13, padding: '8px 16px' },
  costPanel:       { background: '#0d0d0d', border: '1px solid #1f1f1f', borderTop: '2px solid #f59e0b', padding: '16px 32px', flexShrink: 0 },
  costPanelHeader: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 },
  closePanelBtn:   { background: 'none', border: 'none', color: '#4b5563', cursor: 'pointer', fontSize: 16, fontFamily: 'monospace' },
  costPanelBody:   { display: 'flex', flexDirection: 'column', gap: 10 },
  costRow:         { display: 'grid', gridTemplateColumns: '180px 1fr 100px 100px', alignItems: 'center', gap: 12 },
  costRowLeft:     { display: 'flex', alignItems: 'center', gap: 8 },
  costBarWrap:     { height: 20, background: '#1a1a1a', borderRadius: 3, overflow: 'hidden', position: 'relative' },
  costBar:         { height: '100%', borderRadius: 3, transition: 'width 0.4s ease' },
  costPanelFooter: { display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: 16, marginTop: 16, paddingTop: 12, borderTop: '1px solid #1f1f1f' },

  // Compare tab
  compareControls: { display: 'flex', alignItems: 'center', gap: 10, padding: '16px 32px', borderBottom: '1px solid #1f1f1f', flexShrink: 0 },
  compareLabel:    { fontSize: 12, color: '#6b7280', textTransform: 'uppercase', letterSpacing: 1 },
  flowBtn:         { background: '#1a1a1a', border: '1px solid #374151', borderRadius: 6, color: '#9ca3af', cursor: 'pointer', fontFamily: 'monospace', fontSize: 12, padding: '6px 14px' },
  compareGrid:     { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 1, flex: 1, overflow: 'hidden', minHeight: 0 },
  runColumn:       { background: '#111', padding: 20, display: 'flex', flexDirection: 'column', gap: 12, overflow: 'hidden' },
  runColHeader:    { display: 'flex', alignItems: 'center', gap: 10 },
  runColTitle:     { fontSize: 14, fontWeight: 700 },
  runColSub:       { fontSize: 11, color: '#6b7280' },
  runBadge:        { marginLeft: 'auto', fontSize: 10, fontWeight: 700, padding: '2px 8px', borderRadius: 10, color: '#fff' },
  metaStrip:       { display: 'flex', flexWrap: 'wrap', gap: 6, padding: '6px 0', borderBottom: '1px solid #1f1f1f', marginBottom: 6 },
  metaChip:        { fontSize: 10, fontFamily: 'monospace', color: '#9ca3af', background: '#1a1a1a', border: '1px solid #374151', borderRadius: 4, padding: '2px 7px', maxWidth: 180, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  runColSteps:     { display: 'flex', flexDirection: 'column', gap: 4 },
  miniStepRow:     { display: 'flex', gap: 6, alignItems: 'center' },
  runColFeed:      { flex: 1, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 6 },
  miniAgentRow:    { display: 'flex', alignItems: 'center', gap: 8, padding: '4px 8px', background: '#1a1a1a', borderRadius: 4 },

  // Savings banner
  savingsBanner:  { display: 'grid', gridTemplateColumns: '1fr auto 1fr', gap: 24, padding: '24px 32px', borderTop: '1px solid #1f1f1f', background: '#0a0a0a', flexShrink: 0 },
  savingsMiddle:  { display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 4 },
  savingsPct:     { fontSize: 48, fontWeight: 900, color: '#f59e0b', lineHeight: 1 },
  savingsLabel:   { fontSize: 12, color: '#6b7280', textAlign: 'center' },
  savingsDelta:   { fontSize: 11, color: '#4b5563', marginTop: 4 },
  costTable:      { background: '#111', borderRadius: 8, padding: 16 },
  costTableTitle: { fontSize: 12, fontWeight: 700, textTransform: 'uppercase', letterSpacing: 1, marginBottom: 12 },
  th:             { fontSize: 10, color: '#4b5563', textTransform: 'uppercase', letterSpacing: 0.5, padding: '4px 8px', borderBottom: '1px solid #1f1f1f', textAlign: 'left' },
  td:             { padding: '6px 8px', color: '#9ca3af', borderBottom: '1px solid #1a1a1a', verticalAlign: 'top' },
};
