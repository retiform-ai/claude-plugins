// Add a context reminder beside each user prompt, including a message from another session or a scheduled turn.
// The reminder works in a linked or unlinked repository because assemble_context needs no Project.
//
// A background task's notification is not a request, so it gets nothing. Claude Code gives no field for a prompt's
// origin, so a notification is recognised by its markers in the prompt's first 500 characters, where a wrapper such
// as <system-reminder> may come first. A message from another session gets the reminder even
// when it quotes a notification.
// It makes no network call. Post-tool state contains only a numeric count under a hashed session ID, never tool text.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isEntry } from './link.mjs';
import { pruneStateFiles } from './state-files.mjs';

/** The reminder's own version, raised whenever its text changes. */
export const REMINDER_VERSION = 1;

/** The fixed reminder added only when a Retiform inbox count rises. */
export const MESSAGE_REMINDER =
  'Retiform inbox: undelivered messages are available; call `read_inbox` and follow `nextCursor` to the final page.';

const RETIFORM_TOOL_PREFIX = 'mcp__plugin_retiform_retiform__';
const BASELINES = 'messaging-count-baselines';

/** The fixed sentence added beside each prompt. */
export function reminder() {
  return `Retiform (prompt reminder version ${REMINDER_VERSION}): if this asks about something the team may ` +
    'already have settled (steps for others to follow, a value from a contract or specification, the reason for a ' +
    'past decision), call assemble_context with the question first and cite what it returns.';
}

const NOTIFICATION = /<task-notification>|\[SYSTEM NOTIFICATION/;
const PEER_MESSAGE = /^\s*<cross-session-message[\s>]/;
const HEAD = 500;

function parse(text) {
  try {
    const value = JSON.parse(text);
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function toolData(response) {
  const result = object(response);
  if (result === null) return {};
  const structured = object(result.structuredContent);
  if (structured !== null) return structured;
  if (Array.isArray(result.content)) {
    for (const item of result.content) {
      if (typeof item?.text !== 'string') continue;
      const parsed = parse(item.text);
      if (Object.keys(parsed).length > 0) return parsed;
    }
  }
  return result;
}

function baselinePath(dataDirectory, sessionId) {
  const sessionKey = createHash('sha256').update(sessionId, 'utf8').digest('hex');
  return join(dataDirectory, BASELINES, sessionKey);
}

function readBaseline(path) {
  try {
    const text = readFileSync(path, 'utf8');
    return /^(0|[1-9]\d*)$/.test(text) ? Number(text) : 0;
  } catch (error) {
    if (error?.code === 'ENOENT') return 0;
    throw error;
  }
}

function writeBaseline(path, count) {
  pruneStateFiles(dirname(path), Date.now());
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, String(count), { encoding: 'utf8', mode: 0o600 });
  renameSync(temporary, path);
}

function clearBaseline(path) {
  try {
    unlinkSync(path);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
}

function postToolResponse(input, { dataDirectory } = {}) {
  const toolName = input.tool_name;
  if (typeof toolName !== 'string' || !toolName.startsWith(RETIFORM_TOOL_PREFIX)) return '';

  const response = object(input.tool_response);
  const data = toolData(input.tool_response);
  const sessionId = typeof input.session_id === 'string' && input.session_id !== '' ? input.session_id : null;
  const hasState = typeof dataDirectory === 'string' && dataDirectory !== '' && sessionId !== null;

  if (toolName === `${RETIFORM_TOOL_PREFIX}read_inbox`) {
    if (response?.isError !== true && hasState && Array.isArray(data.messages) && data.nextCursor === null) {
      clearBaseline(baselinePath(dataDirectory, sessionId));
    }
    return '';
  }

  const count = data.undeliveredMessageCount;
  if (!hasState || !Number.isSafeInteger(count) || count < 0) return '';

  const path = baselinePath(dataDirectory, sessionId);
  const previous = readBaseline(path);
  if (count <= previous) {
    if (count < previous) writeBaseline(path, count);
    return '';
  }

  writeBaseline(path, count);
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PostToolUse',
      additionalContext: MESSAGE_REMINDER,
    },
  });
}

/** The hook's stdout for its stdin text, by event type. */
export function respond(stdinText, options = {}) {
  const input = parse(stdinText);
  if (input.hook_event_name === 'PostToolUse') return postToolResponse(input, options);

  const { prompt } = input;
  if (typeof prompt !== 'string') return reminder();
  if (prompt.trim() === '') return '';
  if (!PEER_MESSAGE.test(prompt) && NOTIFICATION.test(prompt.slice(0, HEAD))) return '';
  return reminder();
}

async function readAll(stream) {
  let text = '';
  for await (const chunk of stream) text += chunk;
  return text;
}

/** Runs the hook: reads stdin, writes its output. Never throws, so the prompt always goes ahead. */
export async function main({ stdin, stdout, env = process.env }) {
  try {
    stdin.setEncoding?.('utf8');
    stdout.write(respond(await readAll(stdin), {
      dataDirectory: typeof env.CLAUDE_PLUGIN_DATA === 'string' ? env.CLAUDE_PLUGIN_DATA : undefined,
    }));
  } catch {
    // The prompt goes ahead without the reminder.
  }
}

if (isEntry(import.meta.url, process.argv[1])) {
  await main({ stdin: process.stdin, stdout: process.stdout, env: process.env });
}
