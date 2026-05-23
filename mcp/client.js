import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const SERVER_CONFIGS = {
  'security-audit': {
    command: 'npx',
    args: ['-y', 'mcp-security-audit'],
    env: {},
  },
  github: {
    command: 'docker',
    args: () => ['run', '-i', '--rm', '-e', `GITHUB_PERSONAL_ACCESS_TOKEN=${process.env.GITHUB_TOKEN}`, 'ghcr.io/github/github-mcp-server'],
    env: {},
  },
  jira: {
    command: 'npx',
    args: ['-y', '@nexus2520/jira-mcp-server'],
    env: () => ({
      JIRA_BASE_URL: process.env.JIRA_BASE_URL,
      JIRA_EMAIL: process.env.JIRA_EMAIL,
      JIRA_API_TOKEN: process.env.JIRA_API_TOKEN,
      JIRA_PROJECT_KEY: process.env.JIRA_PROJECT_KEY,
    }),
  },
};

// Persistent connections: serverName -> Client
const connections = new Map();

// Tool registry: toolName -> serverName (model's decision gets routed here)
const toolRegistry = new Map();

// Full tool schemas: toolName -> schema (passed to the model so it knows what's available)
const toolSchemas = new Map();

async function connectServer(serverName) {
  const config = SERVER_CONFIGS[serverName];
  if (!config) throw new Error(`Unknown MCP server: ${serverName}`);

  const env = {
    ...process.env,
    ...(typeof config.env === 'function' ? config.env() : config.env),
  };
  const args = typeof config.args === 'function' ? config.args() : config.args;

  const client = new Client({ name: 'octopus', version: '1.0.0' });
  const transport = new StdioClientTransport({ command: config.command, args, env });

  await client.connect(transport);
  connections.set(serverName, client);

  // Register all tools this server exposes
  const { tools } = await client.listTools();
  for (const tool of tools) {
    toolRegistry.set(tool.name, serverName);
    toolSchemas.set(tool.name, tool);
  }

  console.log(`[MCP] ${serverName} connected — ${tools.length} tools registered`);
}

/**
 * Start all (or selected) MCP servers and build the tool registry.
 * Call this once at app startup.
 *
 * Returns the full list of tool schemas to pass to the model,
 * so the model knows what tools exist across all servers.
 */
export async function init(serverNames = Object.keys(SERVER_CONFIGS)) {
  await Promise.all(serverNames.map(connectServer));
  return getAllTools();
}

/**
 * All tool schemas from all connected servers.
 * Pass this to the model with every prompt — the model uses this
 * to decide which tool to call and with what arguments.
 */
export function getAllTools() {
  return [...toolSchemas.values()];
}

const CALL_PACE_MS = 600; // minimum gap between tool calls — keeps GitHub/Jira happy

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function jitter(base) {
  return base + Math.floor((Math.random() - 0.5) * base * 0.4);
}

function isConnErr(err) {
  const msg = (err.message ?? '').toLowerCase();
  return msg.includes('closed') || msg.includes('disconnected') || msg.includes('transport') ||
         msg.includes('econnreset') || msg.includes('not connected') || msg.includes('stream');
}

/**
 * Execute a tool call decided by the model.
 * - Paces calls with a minimum gap to avoid secondary rate limits.
 * - Auto-reconnects once if the MCP server connection has died.
 * - Rate limit errors surface to the caller (orchestrator handles retry logic).
 */
export async function callTool(toolName, toolArgs = {}) {
  const serverName = toolRegistry.get(toolName);
  if (!serverName) throw new Error(`Unknown tool: "${toolName}". Available: ${[...toolRegistry.keys()].join(', ')}`);

  try {
    const client = connections.get(serverName);
    const result = await client.callTool({ name: toolName, arguments: toolArgs });
    await sleep(jitter(CALL_PACE_MS));
    return extractContent(result);
  } catch (err) {
    if (!isConnErr(err)) throw err;

    // Connection dropped — reconnect and retry once
    console.warn(`[MCP] ${serverName} connection lost (${err.message}) — reconnecting...`);
    try {
      const old = connections.get(serverName);
      connections.delete(serverName);
      await old?.close().catch(() => {});
      await connectServer(serverName);
      console.log(`[MCP] ${serverName} reconnected`);
    } catch (reconnErr) {
      throw new Error(`${serverName} MCP reconnect failed: ${reconnErr.message}`);
    }

    const client = connections.get(serverName);
    const result = await client.callTool({ name: toolName, arguments: toolArgs });
    await sleep(jitter(CALL_PACE_MS));
    return extractContent(result);
  }
}

/**
 * Gracefully shut down all server connections.
 * Call this on app exit.
 */
export async function shutdown() {
  await Promise.all([...connections.values()].map((c) => c.close()));
  connections.clear();
  toolRegistry.clear();
  toolSchemas.clear();
  console.log('[MCP] All servers disconnected');
}

function extractContent(result) {
  if (!result?.content?.length) return null;
  const parts = result.content.map((c) => (c.type === 'text' ? c.text : c));
  const text = parts.length === 1 ? parts[0] : parts;
  // GitHub MCP returns errors as content with isError:true — throw so callers can handle them
  if (result.isError) throw new Error(typeof text === 'string' ? text : JSON.stringify(text));
  return text;
}
