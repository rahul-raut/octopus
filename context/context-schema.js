/**
 * Canonical shapes for the objects that flow through the pipeline.
 * Used as documentation and for lightweight runtime validation.
 */

export const VulnerabilitySchema = {
  package: String,      // e.g. 'axios'
  severity: String,     // 'critical' | 'high' | 'moderate' | 'low'
  cve: String,          // e.g. 'CVE-2023-45857'
  via: [String],        // dependency chain
  fixAvailable: Boolean,
  fixedIn: String,      // version that resolves it, e.g. '1.8.4'
  description: String,
};

export const AnalystDecisionSchema = {
  package: String,
  action: String,       // 'patch' | 'skip' | 'manual-review'
  reason: String,       // why this action
  targetVersion: String,
  riskIfUnpatched: String,
  moduleContext: String, // which SkyRoute module is affected
};

export const ReviewFeedbackSchema = {
  approved: Boolean,
  issues: [String],
  suggestions: [String],
  securityConcerns: [String],
};

export const BuildResultSchema = {
  status: String,       // 'SUCCESS' | 'FAILURE' | 'ABORTED'
  url: String,
  duration: Number,     // ms
  testsPassed: Number,
  testsFailed: Number,
  consoleOutput: String,
};

export const EventTypes = {
  STEP_START: 'step:start',
  STEP_DONE: 'step:done',
  STEP_ERROR: 'step:error',
  AGENT_THINKING: 'agent:thinking',
  AGENT_DONE: 'agent:done',
  MCP_CALL: 'mcp:call',
  MCP_RESULT: 'mcp:result',
  PIPELINE_DONE: 'pipeline:done',
};
