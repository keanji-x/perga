import {
    AREA_LIST_TOOL,
    DEV_PUBLISH_TOOL,
    MAIL_SEND_TOOL,
    normalizeMcpToolName,
    REPORT_READ_TOOLS, REPORT_WRITE_TOOLS,
    TASK_ACCEPT_TOOL,
    TASK_LIST_TOOL,
    TASK_REJECT_TOOL,
    TRACK_LIST_TOOL, TRACK_RENAME_TOOL, TRACK_SET_TOOL, TRACK_TOOL_PREFIX,
    USER_ASK_TOOL,
} from '../keys/mcp-tools.js';
import { activityContent, toolInput, toolOutput } from './conversation-activity-content.js';

const ACTIVITY_TARGET_MAX = 64;

function clip(text: string): string | null {
  const line = text.trim().split('\n', 1)[0]?.trim() ?? '';
  if (line === '') return null;
  const label = line.length <= ACTIVITY_TARGET_MAX
    ? line
    : `${line.slice(0, ACTIVITY_TARGET_MAX - 1).trimEnd()}…`;
  // Even a short first line may be a slice of a much larger error.
  return text.length > ACTIVITY_TARGET_MAX ? Array.from(label).join('') : label;
}

type ActivityShape = Readonly<{ running: string; done: string; target: string | null }>;

/**
 * The tools whose names are worth saying in English; an unknown tool keeps its wire name rather
 * than an invented phrase. `args` is the call's `arguments`, read only by a tool whose line names one.
 */
export function conversationToolShape(recordedTool: string, args: unknown): ActivityShape {
  const tool = normalizeMcpToolName(recordedTool);
  if (REPORT_WRITE_TOOLS.includes(tool)) {
    return { running: 'Writing report', done: 'Wrote report', target: null };
  }
  if (REPORT_READ_TOOLS.includes(tool)) {
    const trackId = typeof args === 'object' && args !== null ? (args as { trackId?: unknown }).trackId : undefined;
    return { running: 'Reading report', done: 'Read report', target: typeof trackId === 'string' ? clip(trackId) : null };
  }
  if (tool === TASK_ACCEPT_TOOL) {
    return { running: 'Accepting task', done: 'Accepted task', target: null };
  }
  if (tool === TASK_REJECT_TOOL) {
    return { running: 'Rejecting task', done: 'Rejected task', target: null };
  }
  if (tool === TASK_LIST_TOOL) {
    return { running: 'Reading plan', done: 'Read plan', target: null };
  }
  // Recognize track writes before the track prefix fallback.
  if (tool === TRACK_RENAME_TOOL) {
    return { running: 'Naming the track', done: 'Named the track', target: null };
  }
  if (tool === TRACK_SET_TOOL) {
    return { running: 'Updating the track', done: 'Updated the track', target: null };
  }
  if (tool === DEV_PUBLISH_TOOL) {
    return { running: 'Publishing the PR', done: 'Published the PR', target: null };
  }
  if (tool === MAIL_SEND_TOOL) {
    const summary = typeof args === 'object' && args !== null ? (args as { summary?: unknown }).summary : undefined;
    return { running: 'Sending mail', done: 'Sent mail', target: typeof summary === 'string' ? clip(summary) : null };
  }
  if (tool === AREA_LIST_TOOL) {
    return { running: 'Listing areas', done: 'Listed areas', target: null };
  }
  if (tool === TRACK_LIST_TOOL) {
    const filters = typeof args === 'object' && args !== null ? args as { area?: unknown; query?: unknown } : {};
    const area = filters.area === '*' ? 'all areas' : typeof filters.area === 'string' ? clip(filters.area) : null;
    const query = typeof filters.query === 'string' ? clip(filters.query) : null;
    return { running: 'Listing tracks', done: 'Listed tracks', target: area ?? query };
  }
  if (tool.startsWith(TRACK_TOOL_PREFIX)) {
    return { running: 'Reading the track', done: 'Read the track', target: null };
  }
  return { running: 'Calling', done: 'Called', target: clip(recordedTool) };
}

export function toolEntryId(position: number) {
  return `tool-${position}`;
}

export function toolCall(name: string, args: unknown) {
  return { name, shape: conversationToolShape(name, args), question: conversationToolQuestion(name, args), input: toolInput(args) };
}

export function toolResult(output: unknown, failed: boolean) {
  const message = typeof output === 'string' ? output : typeof output === 'object' && output !== null
    && 'message' in output && typeof output.message === 'string' ? output.message : null;
  return { failed, detail: failed && message ? clip(message) : null, output: toolOutput(output, failed) };
}

/** Both a streamed completion and the persisted result update the original call. */
export function toolActivity(call: ReturnType<typeof toolCall>, result?: ReturnType<typeof toolResult>) {
  const { shape, input } = call;
  const content = result?.failed ? activityContent(result.output, input) : activityContent(input, result?.output);
  return { author: 'activity', verb: result ? shape.done : shape.running, target: shape.target,
    state: result?.failed ? 'failed' : result ? 'done' : 'running', durationMs: null,
    detail: result?.detail ?? null, tool: call.name, ...content } as const;
}

/** A successful application ask is speech. Refused or incomplete calls remain activities. */
function conversationToolQuestion(tool: string, args: unknown): string | null {
  if (normalizeMcpToolName(tool) !== USER_ASK_TOOL || typeof args !== 'object' || args === null || !('questions' in args) || !Array.isArray(args.questions)) return null;
  const text = args.questions.flatMap((question: unknown) => {
    if (typeof question !== 'object' || question === null || !('title' in question) || typeof question.title !== 'string' || !question.title.trim()) return [];
    const options = 'options' in question && Array.isArray(question.options)
      ? question.options.filter((option): option is string => typeof option === 'string' && option.trim() !== '').map(option => option.trim()) : [];
    return [options.length > 0 ? `${question.title.trim()} (${options.join(' / ')})` : question.title.trim()];
  }).join('\n');
  return text === '' ? null : text;
}
