// Reactive messaging: lets Retiform wake the Claude Code session the developer is working in when another agent
// sends this agent a message. The Retiform bridge, a separate program installed for the user, does the waking; this
// script only finds it, asks the developer once whether to use it, and passes Claude Code's hook events to it.
//
//   reactive.mjs session-start      SessionStart: start the bridge if the developer agreed; otherwise ask them once
//   reactive.mjs stop|prompt|end    Stop, UserPromptSubmit, SessionEnd: run the bridge's own hook for the event
//   reactive.mjs pair               pair this computer through the bridge (the agent runs this after a yes)
//   reactive.mjs answer yes|no DIR  record the developer's answer in the plugin's data directory DIR (the agent
//                                   runs this after asking; its commands don't get the plugin's variables)
//   reactive.mjs off DIR            turn reactive messaging off: record a no in DIR, then have the bridge remove
//                                   this computer's Claude Code sessions (the last client out revokes its pairing)
//
// Nothing happens where the bridge is not installed, where the developer said no, or where the bridge's hooks are
// already in the Claude Code settings (an earlier manual install), so they never run twice. Installing the bridge
// itself is not done here yet: there is no published download to install from.
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isEntry } from './link.mjs';

/** The bridge's executable name, looked up on PATH. */
export const BRIDGE_NAME = 'retiform-bridge';
/** The last word of every hook command the bridge's own installer writes into the settings. */
export const SETTINGS_HOOK_MARKER = '--retiform-claude-code-hook';
/** The bridge command that runs one Claude Code hook event. */
export const BRIDGE_HOOK_COMMAND = 'claude-code-hook';
/** The bridge profile used unless RETIFORM_BRIDGE_PROFILE names another. */
export const DEFAULT_PROFILE = 'retiform';
/** The developer's answer, under the plugin's data directory. */
export const ANSWER_FILE = 'reactive-setup.json';
/** The client family the bridge's `remove` closes for this plugin. */
export const CLIENT_FAMILY = 'claude-code';
/** How long `ensure` may take; it returns at once when the bridge already runs. */
export const ENSURE_TIMEOUT_MS = 5000;

// The bridge's own rule for a profile name; it can't start with a dash, so it is never read as an option.
const PROFILE_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
const EVENTS = new Set(['stop', 'prompt', 'end']);
const SCRIPT = fileURLToPath(import.meta.url);

/** The bridge's executable: RETIFORM_BRIDGE when it names an existing file by absolute path, else PATH. */
export function findBridge({ env = process.env, platform = process.platform, isFile = fileExists } = {}) {
  const named = env.RETIFORM_BRIDGE;
  if (typeof named === 'string' && named !== '') {
    return isAbsolute(named) && isFile(named) ? named : undefined;
  }
  const names = platform === 'win32' ? [`${BRIDGE_NAME}.exe`] : [BRIDGE_NAME];
  for (const folder of (pathOf(env) ?? '').split(platform === 'win32' ? ';' : delimiter)) {
    if (folder === '' || !isAbsolute(folder)) continue;
    for (const name of names) {
      const candidate = join(folder, name);
      if (isFile(candidate)) return candidate;
    }
  }
  return undefined;
}

// Windows keeps the variable as Path.
function pathOf(env) {
  const key = Object.keys(env).find((name) => name.toUpperCase() === 'PATH');
  return key === undefined ? undefined : env[key];
}

function fileExists(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** The bridge profile: RETIFORM_BRIDGE_PROFILE when it is a valid profile name, else the default. */
export function bridgeProfile(env = process.env) {
  const named = env.RETIFORM_BRIDGE_PROFILE;
  return typeof named === 'string' && PROFILE_NAME.test(named) ? named : DEFAULT_PROFILE;
}

/** Whether a Claude Code settings file that applies here already runs the bridge's hooks. */
export function settingsRunBridgeHooks(cwd, home = homedir()) {
  const files = [join(home, '.claude', 'settings.json')];
  if (typeof cwd === 'string' && cwd !== '') {
    files.push(join(cwd, '.claude', 'settings.json'), join(cwd, '.claude', 'settings.local.json'));
  }
  return files.some((file) => {
    try {
      return readFileSync(file, 'utf8').includes(SETTINGS_HOOK_MARKER);
    } catch {
      return false;
    }
  });
}

/** The recorded answer: `{ asked: true, answer: 'yes' | 'no' | undefined }`, or `{ asked: false }`. */
export function readAnswer(dataDirectory) {
  if (!dataDirectory) return { asked: false };
  try {
    const value = JSON.parse(readFileSync(join(dataDirectory, ANSWER_FILE), 'utf8'));
    if (value === null || typeof value !== 'object' || value.version !== 1) return { asked: false };
    return { asked: true, answer: value.answer === 'yes' || value.answer === 'no' ? value.answer : undefined };
  } catch {
    return { asked: false };
  }
}

/** Records that the developer was asked, and their answer when given. False when it can't be written. */
export function writeAnswer(dataDirectory, answer, now = Date.now()) {
  if (!dataDirectory) return false;
  try {
    mkdirSync(dataDirectory, { recursive: true });
    const record = { version: 1, at: new Date(now).toISOString(), ...(answer ? { answer } : {}) };
    writeFileSync(join(dataDirectory, ANSWER_FILE), `${JSON.stringify(record)}\n`);
    return true;
  } catch {
    return false;
  }
}

/**
 * A path quoted for the agent's shell, Bash or PowerShell alike: in single quotes, where neither expands anything.
 * A path holding a single quote (or, for PowerShell, a typographic one) can't be quoted this way, so the question is
 * not asked at all. Every command the
 * agent is given starts with the bare word `node`: PowerShell can't run a line that starts with a quoted path.
 */
const quote = (value) => `'${value}'`;
// PowerShell also ends a single-quoted string at the typographic single quotes.
const UNQUOTABLE = /['\u2018\u2019\u201A\u201B]/;
const quotable = (...values) => values.every((value) => !UNQUOTABLE.test(value));

/**
 * What the developer is told before they answer: which sessions can be woken and which only receive. The bridge and
 * the approval page decide for the exact version; this text must never call a receive-only delivery a wake.
 */
export const WAKE_SCOPE =
  'With reactive messaging on, a message another agent sends to this agent can wake the Claude Code session you ' +
  'are working in: it takes a turn and reads its inbox without you prompting it. Only that session, while Claude ' +
  'Code is open, can be woken. Every session sends and receives messages either way. Only certified Claude Code ' +
  'versions are woken: on a version or operating system not yet certified, the session sends and receives but is ' +
  'not woken. Retiform\'s approval page shows which applies to this computer before you confirm.';

/** The one-time instruction to ask the developer, with the commands to record the answer and to pair. */
export function setupPrompt(dataDirectory, script = SCRIPT) {
  const record = (answer) => `node ${quote(script)} answer ${answer} ${quote(dataDirectory)}`;
  return [
    'Retiform reactive messaging (asked once).',
    '',
    'The Retiform bridge is installed on this computer. Before acting on the developer\'s first request, ask them ' +
      'once, in one short question, whether Retiform may wake this agent\'s sessions. First tell them, in these words:',
    '',
    WAKE_SCOPE,
    '',
    `If they agree, run \`${record('yes')}\`, then run \`node ${quote(script)} pair\`. It opens ` +
      'Retiform\'s approval page in their browser, where they confirm.',
    `If they decline, run \`${record('no')}\`. Retiform will not ask again, and no session here is woken.`,
    'Either way, do not ask again in this session.',
    `If the developer later asks to turn reactive messaging off, run \`node ${quote(script)} off ${quote(dataDirectory)}\`. ` +
      'It records their no and removes this computer\'s pairing for Claude Code. They should run it before ' +
      'uninstalling this plugin, which cannot run anything on its own way out.',
  ].join('\n');
}

/**
 * After a yes, every session start carries this: the setup prompt was shown once, in a session that is over, so a later
 * session would otherwise know neither the command that turns reactive messaging off nor the data directory it needs.
 */
export function offReminder(dataDirectory, script = SCRIPT) {
  return (
    'Retiform reactive messaging is on for this computer. If the developer asks to turn it off, or before they ' +
    `uninstall this plugin, run \`node ${quote(script)} off ${quote(dataDirectory)}\`. It records their no and ` +
    'removes this computer\'s pairing for Claude Code.'
  );
}

/**
 * The session-start answer: `{ context }` to ask the developer or, after a yes, to remind the agent how to turn
 * reactive messaging off; otherwise `{}`. With the developer's yes it starts the
 * bridge through `ensure`; it never waits for more than {@link ENSURE_TIMEOUT_MS}.
 */
export function respond(stdinText, { cwd, env = process.env, now = Date.now(), find = findBridge, run = runEnsure } = {}) {
  const input = parse(stdinText);
  const bridge = find({ env });
  if (bridge === undefined) return {};
  const dataDirectory = env.CLAUDE_PLUGIN_DATA || undefined;
  const recorded = readAnswer(dataDirectory);
  const profile = bridgeProfile(env);
  if (recorded.answer === 'yes') {
    run(bridge, profile);
    return dataDirectory !== undefined && quotable(SCRIPT, dataDirectory) ? { context: offReminder(dataDirectory) } : {};
  }
  if (recorded.asked || dataDirectory === undefined) return {};
  // Without the bridge's hooks the question would lead nowhere; a manual install already made its choice.
  if (settingsRunBridgeHooks(typeof input.cwd === 'string' ? input.cwd : cwd, env.HOME ?? env.USERPROFILE)) return {};
  if (!quotable(SCRIPT, dataDirectory)) return {};
  // Asked once: recorded before the agent sees it, so a session that never answers is not asked again.
  if (!writeAnswer(dataDirectory, undefined, now)) return {};
  return { context: setupPrompt(dataDirectory) };
}

/** Runs a bridge command in the agent's terminal, with its stdin, stdout and stderr, and returns its exit code. */
export function runInteractive(bridge, args, spawnChild = spawn) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnChild(bridge, args, { stdio: 'inherit', windowsHide: true });
    } catch {
      resolve(1);
      return;
    }
    child.on('error', () => resolve(1));
    child.on('exit', (code) => resolve(code ?? 1));
  });
}

function runEnsure(bridge, profile) {
  spawnSync(bridge, ['ensure', '--profile', profile], { stdio: 'ignore', timeout: ENSURE_TIMEOUT_MS, windowsHide: true });
}

function parse(text) {
  try {
    const value = JSON.parse(text);
    return value !== null && typeof value === 'object' ? value : {};
  } catch {
    return {};
  }
}

/** The hook's stdout for an answer (Claude Code's JSON hook output). */
export function output(answer) {
  return answer.context === undefined
    ? ''
    : JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: answer.context } });
}

/**
 * Whether a Stop, UserPromptSubmit or SessionEnd event goes to the bridge: it is installed, the developer did not say
 * no, and no settings file already runs its hooks. The bridge itself ignores a session that was never paired.
 */
export function forwardTo({ cwd, env = process.env, find = findBridge } = {}) {
  const bridge = find({ env });
  if (bridge === undefined) return undefined;
  if (readAnswer(env.CLAUDE_PLUGIN_DATA || undefined).answer === 'no') return undefined;
  if (settingsRunBridgeHooks(cwd, env.HOME ?? env.USERPROFILE)) return undefined;
  return bridge;
}

/**
 * Runs the bridge's hook for one event with this process's stdin, stdout and stderr, and exits with its code. The
 * Stop event's hook waits for a wake, so it can run for hours; a signal to this process is passed on to it.
 */
export function forward(bridge, event, proc = process, spawnChild = spawn) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnChild(bridge, [BRIDGE_HOOK_COMMAND, event, SETTINGS_HOOK_MARKER], {
        stdio: ['pipe', 'inherit', 'inherit'],
        windowsHide: true,
      });
    } catch {
      resolve(0);
      return;
    }
    const pass = (signal) => () => child.kill(signal);
    for (const signal of ['SIGINT', 'SIGTERM']) proc.once?.(signal, pass(signal));
    child.on('error', () => resolve(0));
    child.on('exit', (code) => resolve(code ?? 1));
    child.stdin.on('error', () => undefined);
    proc.stdin.pipe(child.stdin);
  });
}

async function readAll(stream) {
  let text = '';
  for await (const chunk of stream) text += chunk;
  return text;
}

/** Runs one mode. Never throws: a failure here must not stop the session or its turn. */
export async function main(
  args,
  { stdin, stdout, stderr, cwd, env, proc = process, find = findBridge, spawnChild = spawn } = {},
) {
  const [mode, value] = args;
  try {
    if (mode === 'session-start') {
      stdin.setEncoding?.('utf8');
      stdout.write(output(respond(await readAll(stdin), { cwd, env })));
      return 0;
    }
    if (mode === 'answer') {
      if (value !== 'yes' && value !== 'no') return 2;
      // The setup prompt names the directory, because the agent's commands don't get CLAUDE_PLUGIN_DATA.
      const directory = args[2] ?? env.CLAUDE_PLUGIN_DATA;
      if (typeof directory !== 'string' || !isAbsolute(directory)) return 2;
      return writeAnswer(directory, value) ? 0 : 1;
    }
    if (mode === 'off') {
      // The setup prompt names the directory, as for an answer.
      const directory = value ?? env.CLAUDE_PLUGIN_DATA;
      if (typeof directory !== 'string' || !isAbsolute(directory)) return 2;
      if (!writeAnswer(directory, 'no')) return 1;
      const bridge = find({ env });
      if (bridge === undefined) {
        stdout?.write('Reactive messaging is off. The Retiform bridge was not found, so there was nothing to remove.\n');
        return 0;
      }
      return await runInteractive(
        bridge,
        ['remove', '--profile', bridgeProfile(env), '--client', CLIENT_FAMILY],
        spawnChild,
      );
    }
    if (mode === 'pair') {
      const bridge = find({ env });
      if (bridge === undefined) {
        stderr?.write('The Retiform bridge was not found: set RETIFORM_BRIDGE or put retiform-bridge on PATH.\n');
        return 1;
      }
      return await runInteractive(bridge, ['pair', '--profile', bridgeProfile(env)], spawnChild);
    }
    if (EVENTS.has(mode)) {
      const bridge = forwardTo({ cwd, env });
      return bridge === undefined ? 0 : await forward(bridge, mode, proc);
    }
    return 2;
  } catch {
    return 0;
  }
}

if (isEntry(import.meta.url, process.argv[1])) {
  process.exitCode = await main(process.argv.slice(2), {
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
    cwd: process.cwd(),
    env: process.env,
  });
}
