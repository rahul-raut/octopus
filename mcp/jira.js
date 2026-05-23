import { callTool } from './client.js';

const projectKey = () => process.env.JIRA_PROJECT_KEY;

export async function createSecurityTicket({ summary, description, severity }) {
  const priorityMap = { critical: 'Highest', high: 'High', moderate: 'Medium', low: 'Low' };

  const result = await callTool('jira_issues', {
    action: 'create',
    projectKey: projectKey(),
    summary,
    description,
    issueType: 'Task',
    priority: priorityMap[severity] ?? 'Medium',
  });

  // Jira MCP returns a markdown string like "✅ Issue created...\n**Key**: OCTOPUS1-4\n..."
  const raw = typeof result === 'string' ? result : JSON.stringify(result);
  const keyMatch = raw.match(/\*\*Key\*\*:\s*([A-Z][A-Z0-9]*-\d+)/);
  const key = keyMatch?.[1] ?? result?.key ?? raw;
  return {
    key,
    url: `${process.env.JIRA_BASE_URL}/browse/${key}`,
  };
}

export async function addComment(ticketKey, comment) {
  return callTool('jira_comments', {
    action: 'add',
    issueKey: ticketKey,
    body: comment,
  });
}

export async function transitionTicket(ticketKey, statusName) {
  // First get available transitions
  const raw = await callTool('jira_workflow', {
    action: 'get_transitions',
    issueKey: ticketKey,
  });

  // Jira MCP returns a markdown string: "- **Done** (ID: 31) → Done"
  let target;
  if (typeof raw === 'string') {
    const re = /\*\*(.+?)\*\*\s*\(ID:\s*(\d+)\)/g;
    let match;
    while ((match = re.exec(raw)) !== null) {
      if (match[1].toLowerCase() === statusName.toLowerCase()) {
        target = { id: match[2], name: match[1] };
        break;
      }
    }
  } else {
    const list = Array.isArray(raw) ? raw : raw?.transitions ?? [];
    target = list.find((t) => t.name?.toLowerCase() === statusName.toLowerCase());
  }

  if (!target) throw new Error(`No transition "${statusName}" on ${ticketKey}`);

  return callTool('jira_workflow', {
    action: 'transition',
    issueKey: ticketKey,
    transitionId: target.id,
  });
}
