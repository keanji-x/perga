/** Normalize session item names recorded by built-in MCP servers and OAR. */
export function normalizeMcpToolName(tool: string): string {
  const name = tool.replace(/^(?:perga|vcs):/, '').replace(/^(?:perga|vcs)_/, '');
  return name === 'task_ls' ? TASK_LIST_TOOL : name;
}

/** Everything that changes the report. `report_commit` is the canonical Perga batch/block writer. */
export const REPORT_WRITE_TOOLS: readonly string[] = Object.freeze([
  'report_commit',
]);

/** Governance decisions on a task attempt. */
export const TASK_ACCEPT_TOOL = 'task_accept';
export const TASK_REJECT_TOOL = 'task_reject';
export const TASK_LIST_TOOL = 'task_list';

/** Reads of the report. */
export const REPORT_READ_TOOLS: readonly string[] = Object.freeze([
  'report_read',
]);

/** Every report tool, read or write, is under this prefix: an unknown report tool counts as a change. */
export const REPORT_TOOL_PREFIX = 'report_';

export const AREA_LIST_TOOL = 'area_list';
export const TRACK_LIST_TOOL = 'track_list';
export const TRACK_TOOL_PREFIX = 'track_';

/** A `track_*` tool that is a WRITE — keep it out of the `TRACK_TOOL_PREFIX` read bucket. */
export const TRACK_RENAME_TOOL = 'track_rename';
export const TRACK_SET_TOOL = 'track_set';

/** VCS publication: pushes the candidate branch and opens or reuses its PR (`/mcp/vcs`). */
export const DEV_PUBLISH_TOOL = 'publish_pr';

/** Human approval/question prompt (`user_ask`). */
export const USER_ASK_TOOL = 'user_ask';

/** Reply to external mail links (`mail_send`). */
export const MAIL_SEND_TOOL = 'mail_send';
