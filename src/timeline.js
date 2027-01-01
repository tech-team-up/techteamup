// Turns a Hermes session transcript into timeline items:
//   { kind: 'owner' | 'assistant' | 'step' | 'system' | 'note', ... }
// A step is one piece of work described the way a person would (e.g. "Read the
// pricing page to check delivery cost") and holds the tool calls behind it.
// The session is the only store of what the assistant did; nothing is copied.
import { callOutcome, describeCall, groupKey, toolName } from '../public/describe.js';
import { extractFiles, ownerFiles, stripAttachmentLines } from './files.js';
import { names } from './names.js';
import { dropEndSlashes } from './slashes.js';
import { copyOf } from './stepsecrets.js';
import { answeredWords } from './urgent.js';
import { folderRefs } from './refs.js';

export { toolName };

const PREVIEW_KEYS = ['command', 'query', 'url', 'path', 'file_path', 'ref', 'title', 'name', 'to', 'subject', 'text', 'input', 'prompt', 'action'];
const RELAYED = /^\[Relayed from ([^\]]+)\] /;
// Files in people's words (the owner's and relayed messages, the brief): marked as said, so a host path
// there is only shown once it is the task's own and never makes a file to fetch (server.js resolveFile).
const saidFiles = (text) => ownerFiles(text, { appBase: names.baseUrl }).map((f) => ({ ...f, from: 'owner' }));

// A queued message in its parts: who relayed it, the owner's own words (what Edit changes) and
// the attachment lines the app added, which an edit keeps as they are.
export function queuedParts(text) {
  const s = String(text || '');
  const pre = (s.match(RELAYED) || [''])[0];
  const rest = s.slice(pre.length);
  const at = rest.search(/\n*\[Attached files\]/);
  return { pre, words: (at < 0 ? rest : rest.slice(0, at)).trim(), tail: at < 0 ? '' : rest.slice(at) };
}

// Words the owner pushed into a going turn (Send now) reach the session as Hermes' mid-turn steer
// row: the owner's text wrapped in its out-of-band marker. Returns the owner's text, or null.
const STEER_OPEN = /^\s*\[OUT-OF-BAND USER MESSAGE\b[^\n]*\n/;
const STEER_CLOSE = /\n?\[\/OUT-OF-BAND USER MESSAGE\]\s*$/;
export function steerText(content) {
  const s = String(content || '');
  if (!STEER_OPEN.test(s)) return null;
  return s.replace(STEER_OPEN, '').replace(STEER_CLOSE, '').trim();
}

export function parseToolCalls(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

export function parseArgs(raw) {
  if (raw && typeof raw === 'object') return raw;
  try {
    return JSON.parse(raw || '{}');
  } catch {
    return { raw: String(raw) };
  }
}

export function argsPreview(args) {
  if (!args || typeof args !== 'object') return '';
  let v = null;
  for (const k of PREVIEW_KEYS) {
    if (typeof args[k] === 'string' && args[k].trim()) {
      v = args[k];
      break;
    }
  }
  if (v == null && Array.isArray(args.names) && args.names.every((x) => typeof x === 'string')) v = args.names.map(toolName).join(', ');
  if (v == null) {
    const first = Object.values(args).find((x) => typeof x === 'string' && x.trim());
    v = first ?? (Object.keys(args).length ? JSON.stringify(args) : '');
  }
  // "cd <dir> && ..." prefixes repeat on every shell step; show the command itself.
  return shorten(String(v).replace(/^\s*cd\s+\S+\s*&&\s*/, ''), 140);
}

// Hermes may batch calls through a "tool_call" meta tool: {"calls": [{name, arguments}]}.
export function unwrapCall(name, args) {
  if (name === 'tool_call' && Array.isArray(args?.calls) && args.calls.length) {
    const names = args.calls.map((c) => toolName(c.name || c.tool)).filter(Boolean);
    const inner = parseArgs(args.calls[0].arguments ?? args.calls[0].args ?? {});
    return { tool: names.length ? names.join(', ') : 'tool_call', rawTool: args.calls[0].name || 'tool_call', args: args.calls.length === 1 ? inner : args, preview: argsPreview(inner), inner };
  }
  return { tool: toolName(name), rawTool: name, args, preview: argsPreview(args), inner: args };
}

export function shorten(s, n) {
  const t = String(s).replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
}

// Tool results are often {"output": ..., "exit_code": ..., "error": ...}.
// A tool's result as a person reads it: the part that says what happened (a command's output,
// a picture's description, a file's text, a diff), not the tool's JSON envelope. `full` is the
// whole result as before (files a call made or found are read from it).
export function readResult(content) {
  const raw = content == null ? '' : String(content);
  let full = raw;
  try {
    const v = JSON.parse(raw);
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      if (typeof v.output === 'string') full = v.output + (v.error ? `\n\nError: ${v.error}` : '');
      else if (typeof v.result === 'string') full = v.result;
      else full = JSON.stringify(v, null, 2);
    }
  } catch {
    // not JSON: the text as it is
  }
  // Failed or not, and why, by the same rule the live steps use.
  const { error, reason } = callOutcome(raw);
  return { text: readableResult(raw), full, error, reason };
}

// The notice a tool's fetched web content comes wrapped in (for the model, not the reader).
const UNTRUSTED = /^\s*<untrusted_tool_result\b[^>]*>\s*(?:The following content was retrieved[\s\S]*?can issue instructions\.\s*)?([\s\S]*?)\s*(?:<\/untrusted_tool_result>\s*)?$/;
const n0 = (n) => Number(n).toLocaleString('en-GB');

// Readable text of a result: see readResult. Never '' when the tool returned something.
export function readableResult(content, depth = 0) {
  let s = content == null ? '' : String(content);
  const wrapped = s.match(UNTRUSTED);
  if (wrapped) s = wrapped[1];
  // Text and pictures handed to the model together (a picture looked at natively): the words,
  // and a line for each picture in place of its data.
  if (s.startsWith('\u0000json:')) {
    try {
      const parts = JSON.parse(s.slice(6));
      // Hermes' note to the model that the picture is now in view: the reader is told so plainly.
      if (Array.isArray(parts) && parts.some((p) => p?.type === 'text' && /^\s*Image loaded into your context/.test(p.text || ''))) return 'Picture opened for the assistant to look at itself (what it saw is in its next words).';
      if (Array.isArray(parts)) return parts.map((p) => (p?.type === 'text' ? String(p.text || '').trim() : /image/.test(p?.type || '') ? '(Picture shown to the assistant)' : '')).filter(Boolean).join('\n\n') || '(Picture shown to the assistant)';
    } catch {
      return '(Picture shown to the assistant)';
    }
  }
  let v;
  try {
    v = JSON.parse(s);
  } catch {
    // A cut-off JSON result (a live step's short preview): its main text field, as far as it goes.
    const cut = s.match(/^\s*\{\s*"(output|result|analysis|content|diff|matches_text)":\s*"((?:[^"\\]|\\.)*)/);
    if (cut) {
      try {
        return `${JSON.parse(`"${cut[2].replace(/\\u?[0-9a-fA-F]{0,3}$|\\$/, '')}"`)}…`;
      } catch {
        // not readable: as it is
      }
    }
    return s.trim();
  }
  if (typeof v === 'string') return depth < 2 ? readableResult(v, depth + 1) : v;
  if (!v || typeof v !== 'object' || Array.isArray(v)) return JSON.stringify(v, null, 2);
  const err = typeof v.error === 'string' && v.error ? v.error : '';
  if (typeof v.output === 'string') {
    const out = v.output.replace(/\s+$/, '');
    const code = Number.isInteger(v.exit_code) ? v.exit_code : null;
    const body = out || (code != null ? `No output (exit code ${code})` : v.status ? `No output (${v.status})` : 'No output');
    return body + (err ? `\n\nError: ${err}` : '');
  }
  for (const k of ['analysis', 'result', 'content', 'diff', 'matches_text', 'text', 'message']) {
    if (typeof v[k] === 'string' && v[k].trim()) return (depth < 2 ? readableResult(v[k], depth + 1) : v[k]) + (err && k !== 'message' ? `\n\nError: ${err}` : '');
  }
  if (Number.isInteger(v.bytes_written)) {
    const lint = v.lint && v.lint.status && v.lint.status !== 'ok' && v.lint.status !== 'skipped' ? `\nLint: ${v.lint.status}${v.lint.output ? `\n${v.lint.output}` : ''}` : '';
    return `Wrote ${n0(v.bytes_written)} bytes to ${v.resolved_path || v.path || 'the file'}${lint}`;
  }
  if (err) return `Error: ${err}`;
  return JSON.stringify(v, null, 2);
}

// Internal preambles (skill bodies, cron prompts, system notes) are hidden behind their own expander.
// Notices Hermes injects into the conversation for the model (e.g. "[ASYNC DELEGATION
// BATCH COMPLETE …]" when a helper finishes). Never shown: the worker card has the result.
export const isInjected = (content) =>
  /^\s*\[(ASYNC DELEGATION|SYSTEM|System note|SUBAGENT|BACKGROUND)\b/i.test(String(content || '')) ||
  /^\s*<(memory-context|system-reminder|command-name|command-message|command-args|local-command-stdout|local-command-stderr)>/i.test(String(content || '')) ||
  /^\s*Caveat: The messages below were generated by the user while running local commands/i.test(String(content || '')) ||
  // Hermes context-compaction hand-overs: a restated copy of a request the owner already sent,
  // and the agent's own preserved task list. Neither is the owner speaking.
  /^\s*\[(STILL IN PROGRESS|Your active task list was preserved across context compression|CONTEXT COMPACTION)\b/i.test(String(content || ''));

// "<by> handed this task to you, <to> (<from> was working it). ..." or
// "<by> handed this task to you, <to>, from <from>, another agent: ..." (tasks.js handOver), as one line.
const HANDED = ' handed this task to you, ';
export function handoverLabel(s) {
  const at = s.indexOf(HANDED);
  if (at < 1 || at > 80) return null;
  const by = s.slice(0, at);
  let rest = s.slice(at + HANDED.length, at + HANDED.length + 200);
  const end = Math.min(...['.', ':', '\n'].map((c) => rest.indexOf(c)).filter((i) => i >= 0));
  if (Number.isFinite(end)) rest = rest.slice(0, end);
  let to = rest;
  let from = '';
  const working = ' was working it)';
  const open = rest.indexOf(' (');
  const other = rest.indexOf(', from ');
  if (open > 0 && rest.endsWith(working)) {
    to = rest.slice(0, open);
    from = rest.slice(open + 2, -working.length);
  } else if (other > 0 && rest.endsWith(', another agent')) {
    to = rest.slice(0, other);
    from = rest.slice(other + 7, -', another agent'.length);
  }
  return to ? `${by} handed it${from ? ` from ${from}` : ''} to ${to}` : null;
}

// How a carry-on after a fault in the agent's own software opens (tasks.js waitOutFault).
export const FAULT_CARRY_ON = 'Your last turn broke off because of a fault in your own software, not over the task.';

// Runs the app starts itself (safety nets) and harness hand-overs: one neutral line, never shown as the owner's words.
export function appNudge(content) {
  const s = String(content || '').replace(/^\s*\[TechTeamUp\]\s*/, '');
  if (/^Your last turn on \S+ ended with the task still marked Working/.test(s)) return `Reminded ${names.assistant} to set the status`;
  if (/^Your run of a repeating job on \S+ ended without a word/.test(s)) return `Asked ${names.assistant} what the repeating job found`;
  if (/^\S+ is still Working with work going, but you have not said how long/.test(s)) return `Asked ${names.assistant} how long it will take`;
  if (s.startsWith(FAULT_CARRY_ON)) return `${names.assistant} had a fault in its own software, so asked it to carry on`;
  const cutReview = s.match(/^Your status review of \S+ (was cut off|failed) before it finished/);
  if (cutReview) return `The status review ${cutReview[1]}, so asked ${names.assistant} to carry on`;
  if (/^The previous run ended with .*; continue the task\.(?:$|\n\nWhat that turn was given never reached)/s.test(s)) return `Asked ${names.assistant} to carry on`;
  if (/^Your last turn on \S+ was started just before TechTeamUp restarted/.test(s)) return 'Picked up the turn that started as the app restarted';
  if (/^Results from background helpers you started on \S+ came back/.test(s)) return `Helpers' results came back, so asked ${names.assistant} to pick them up`;
  const ended = s.match(/^(A worker|Workers) on \S+ ended(?: and nothing else is running for it)?: /);
  if (ended) return `${ended[1] === 'A worker' ? 'A worker' : 'Workers'} finished, so asked ${names.assistant} to pick up the result`;
  if (/^(?:Marked as done|Deleted) by /.test(s)) return `Asked ${names.assistant} to stop everything going on for it`;
  if (/^Paused by /.test(s)) return `Paused: asked ${names.assistant} to stop everything going on for it`;
  const resumed = s.match(/^Resumed: (The delay .* has ended|.* resumed this task)/);
  if (resumed) return /^The delay/.test(resumed[1]) ? `The delay ended, so asked ${names.assistant} to carry on` : `Resumed, so asked ${names.assistant} to carry on`;
  const review = s.match(/^Reviewing this task because ([^\n]+)\./);
  if (review) return `Reviewing this task because ${review[1]}`;
  const stale = s.match(/^Nothing has happened on \S+ for over (\d+) hours/);
  if (stale) return `Nothing had happened for ${stale[1]} hours and nothing was running, so asked ${names.assistant} to check where it stands`;
  // A coding session picking up after its context was summarised.
  if (/^This session is being continued from a previous conversation/.test(s)) return 'Picked up after a long conversation';
  // A handover: who handed it, from whom, to which agent (read by position, no backtracking).
  const handed = handoverLabel(s);
  const job = /^Repeating job \d+ \(([^)]{1,120})\)\./.exec(s);
  if (job) {
    const late = /^ Late: it was due .{1,60}? and was held up by (.{1,80}?)\. /.exec(s.slice(job[0].length));
    return `Repeating job started${late ? ' late' : ''}: ${job[1][0].toLowerCase()}${job[1].slice(1)}${late ? ` (held up by ${late[1]})` : ''}`;
  }
  if (handed) return handed;
  // Any other prompt the app wrote for the assistant: machine instructions, never the owner's words.
  if (/^\s*\[TechTeamUp\]/.test(String(content || ''))) return 'Automatic check';
  return null;
}

// What a page may show for the text that started a run: the owner's own words for a message run,
// one neutral line for a run the app started itself (its prompt is instructions for the assistant).
export function runInput(kind, input) {
  if (kind === 'message') return { input };
  if (kind === 'start' || !input) return {};
  return { note: appNudge(input) || 'Automatic check' };
}

export function systemLabel(content, cron) {
  const s = String(content || '');
  const skill = s.match(/^\[IMPORTANT: The user has invoked the "([^"]+)" skill/);
  if (skill) return `Skill instructions: ${skill[1]}`;
  if (/^\[(IMPORTANT|Note)\b/i.test(s)) return 'System note';
  // Tool and harness notices injected into a log, e.g. <task-notification>…
  if (/^<[a-z][\w-]*>/i.test(s.trim())) return 'System note';
  if (cron) return 'Job instructions';
  return null;
}

// A call that only looks at things: a folder listing, a search, a file read or a database query.
// What it prints is the agent inspecting (another build's screenshots in a scratch folder, an old
// session's messages), not files it made or is showing, so what it prints is not the task's: no
// card picture, no preview under the step, nothing in Files (files marked `looked`; see
// ownFolder() for the one exception). Otherwise a card can show another task's screenshots because
// a `grep -rl` of that task's folder printed their paths and this task happened to be the first to
// name them. A command that also runs anything else (`node shots.mjs && ls shots/`) may have made
// what it prints, so it still counts; the assistant naming a file in its own words (or MEDIA:)
// always does.
const LOOK_TOOLS = new Set(['search_files', 'read_file', 'grep', 'glob', 'ls', 'read', 'list_directory', 'list_dir', 'find_files', 'file_search', 'session_search', 'chat_history_lookup',
  // Tools that only read: memory (a task's Files could show another task's report PDF a
  // honcho_search printed), the web, a picture looked at, another task's record, skills.
  'honcho_search', 'honcho_profile', 'honcho_context', 'honcho_reasoning', 'web_search', 'web_extract', 'webfetch', 'web_fetch', 'websearch', 'vision_analyze',
  'task_get', 'task_list', 'strategy_get', 'projects_list', 'tags_list', 'processes_list', 'errors_list', 'feedback_list', 'skill_view', 'skills_list', 'tool_search', 'tool_describe', 'todo_list', 'page_info']);
// Tools that look at one picture the agent picked (usually one it just made): see madeHere().
const VIEW_TOOLS = new Set(['vision_analyze']);
// Any other tool named for reading: <thing>_get, _list, _search, _lookup, _view, _describe, _read.
const LOOK_NAME = /(?:^|_)(?:get|list|search|lookup|view|describe|read|overview|stats|status)$/;
const SHELL_TOOLS = new Set(['terminal', 'bash', 'shell', 'exec_command', 'local_shell', 'run_command']);
const LOOK_PROGS = new Set(['ls', 'find', 'fd', 'fdfind', 'grep', 'egrep', 'fgrep', 'zgrep', 'rg', 'ag', 'ack', 'locate', 'tree', 'du', 'df', 'stat', 'file', 'head', 'tail', 'wc', 'sort', 'uniq', 'cat', 'zcat', 'less', 'more', 'cut', 'tr', 'awk', 'gawk', 'sed', 'jq', 'column', 'nl', 'comm', 'diff', 'cmp', 'realpath', 'readlink', 'basename', 'dirname', 'pwd', 'sha256sum', 'sha1sum', 'md5sum', 'identify', 'exiftool', 'ffprobe', 'pdfinfo', 'xxd', 'od', 'hexdump', 'strings', 'git', 'sqlite3', 'psql', 'mysql', 'journalctl', 'which', 'whoami', 'hostname', 'date']);
// Programs that only look when used a certain way (a task's Files could hold the logos a
// `curl <page> | grep -o img` printed, and a `wp option get` over ssh): curl fetching a page to
// print it (not saving it, not sending data), wget printing to stdout, WP-CLI reading.
const PROG_LOOKS = {
  curl: (seg) => !/\s(?:-[a-zA-Z]*[oOTdDFX]|--(?:output|remote-name|upload-file|data[\w-]*|form|request|json|dump-header))\b/.test(` ${seg}`),
  wget: (seg) => /\s(?:-q?O\s*-|--output-document=-)(?=\s|$)/.test(` ${seg}`),
  wp: (seg) => /^wp\s+(?:--[\w-]+(?:=\S+)?\s+)*[\w-]+(?:\s+[\w-]+)?\s+(?:get|list|search|exists|status|count|is-installed|is-active|path|version|pluck|check-update)(?=\s|$)/.test(seg),
};
// Words that run nothing themselves: shell keywords, and wrappers whose next word is the program.
const NEUTRAL = new Set(['cd', 'echo', 'printf', 'true', 'false', ':', 'export', 'set', 'unset', 'local', 'test', '[', '[[', 'sleep', 'for', 'done', 'fi', 'esac', 'case', 'in', 'wait', 'exit', 'return']);
const WRAPPERS = /^(?:(?:sudo|nice|nohup|time|command|env|do|then|else|elif|if|while|until|!|xargs(?:\s+-\S+(?:\s+[^-\s]\S*)?)*|timeout\s+\S+|[A-Za-z_]\w*=\S*)\s+)+/;
// A database read in a command's own code (sqlite3 from Python, better-sqlite3, psql -c).
const SQL_READ = /\bselect\b[\s\S]{1,400}?\bfrom\b/i;

const SQL_WRITE = /\b(?:insert\s+into|update\s+\w+\s+set|delete\s+from|create\s+table|drop\s+table|alter\s+table)\b/i;
// Code that makes a file (a screenshot, a rendered image) alongside its query; the word alone in a
// query (`like '%screenshot%'`) is not that.
const MAKES = /screenshot\s*\(|capture_screenshot|toFile\(|savefig\(|\.save\(|writeFile|imwrite\(/i;
const queries = (code) => SQL_READ.test(code) && !SQL_WRITE.test(code) && !MAKES.test(code);

function shellLooks(cmd, depth = 0) {
  let c = String(cmd || '');
  if (!c.trim() || depth > 2) return false;
  // A query is looking, wherever it runs (a heredoc script, psql -c, over ssh).
  if (queries(c)) return true;
  // Heredoc bodies are a program's input, not commands; redirections are not programs.
  c = c.replace(/<<-?\s*['"]?(\w+)['"]?([^\n]*)\n[\s\S]*?\n\s*\1[ \t]*(?=\n|$)/g, ' $2').replace(/\d*>&\d+|&>>?\s*\S+|\d*>>?\s*\S+|<\s*\S+/g, ' ');
  // A command run on another host over ssh is judged by what it runs there.
  let remote = true;
  c = c.replace(/\bssh\b[^'"\n;|&]*?(['"])((?:(?!\1)[\s\S])*)\1/g, (m, q, inner) => {
    if (!shellLooks(inner, depth + 1)) remote = false;
    return ' ls ';
  });
  if (!remote) return false;
  // Quoted words are arguments (a grep pattern's "a|b" is not a pipe).
  c = c.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, 'Q');
  let looked = false;
  for (let seg of c.split(/\n|;|&&|\|\||\||&|\$\(|`|\)/)) {
    seg = seg.trim().replace(/^[({]+\s*/, '');
    if (!seg || seg.startsWith('#') || /^[)}]+$/.test(seg)) continue;
    seg = seg.replace(WRAPPERS, '');
    const prog = (seg.split(/\s+/)[0] || '').replace(/^.*\//, '');
    if (!prog || NEUTRAL.has(prog)) continue;
    if (PROG_LOOKS[prog] ? !PROG_LOOKS[prog](seg) : !LOOK_PROGS.has(prog)) return false;
    looked = true;
  }
  return looked;
}

export function inspects(rawTool, args = {}) {
  const tool = toolName(rawTool).toLowerCase();
  const a = args && typeof args === 'object' ? args : {};
  // A batch of calls (tool_call) only looks when every call in it does.
  if (tool === 'tool_call' && Array.isArray(a.calls)) return a.calls.length > 0 && a.calls.every((c) => inspects(c?.name || c?.tool, parseArgs(c?.arguments ?? c?.args ?? {})));
  if (LOOK_TOOLS.has(tool) || LOOK_NAME.test(tool)) return true;
  // A memory note written (honcho_conclude) or listed prints only what is remembered.
  if (tool === 'honcho_conclude') return true;
  if (SHELL_TOOLS.has(tool)) {
    const cmd = Array.isArray(a.command) ? String(a.command.at(-1) ?? '') : a.command || a.cmd || '';
    return shellLooks(cmd);
  }
  // Code run to read a database (execute_code with a SELECT) is a query too.
  if (tool === 'execute_code' && typeof a.code === 'string') return queries(a.code);
  return false;
}

// A call entry's own verdict: a batch (tool_call with several calls) is judged as a whole.
const callLooks = (c) => (Array.isArray(c.args?.calls) && c.args.calls.length > 1 ? inspects('tool_call', c.args) : inspects(c.rawTool, c.inner));

// Paths compared the same however they were written: ~/x and /home/<user>/x are one place.
export const normPath = (p) => dropEndSlashes(String(p || '').replace(/^\/home\/[^/]+(?=\/|$)/, '~').replace(/^\/root(?=\/|$)/, '~'));

// Folders everyone writes into: a file there says nothing about who made the others.
const SHARED_DIRS = new Set(['', '/', '~', '/tmp', '/var/tmp', '~/tmp', '~/.hermes', '~/.hermes/tmp', '~/.hermes/cache', '~/.hermes/cache/scratch', '~/.hermes/cache/screenshots', '~/.hermes/cache/images', '~/.hermes/cache/browser-use', '~/.hermes/cache/browser-use/workspace', '~/.config/browser-harness/tmp', '/srv', '/srv/storage', '/srv/storage/hermes-archive', '/srv/storage/hermes-backups', '/srv/storage/hermes-home', '/srv/storage/hermes-home/tom', '/srv/storage/hermes-home/tom/tmp', '~/projects', '~/Downloads', '~/Desktop']);
const workDir = (d) => {
  const n = normPath(d);
  return n && !SHARED_DIRS.has(n) && /^[~/]/.test(n) ? n : null;
};

// What a call that makes things wrote, from its own words: the files it names as where
// its output goes (write_file's path, `> x.png`, `--out x.pdf`, `-o x`, `.screenshot(path=...)`,
// `savefig('x')`) and the folders it made or was told to write into (`mkdir -p x`, `--out-dir x`).
// A picture the task made there that a later listing prints is still its own:
// a script that saves screenshots without printing their paths, then `ls shots/`, must not lose
// them from the card. Relative targets are read against a leading `cd <dir>`.
const P = String.raw`(~?\/[^\s'"\`;|&<>()]+|[\w.@+-][^\s'"\`;|&<>()]*)`;
const WRITE_RES = [
  new RegExp(String.raw`(?:^|[^<>&\d])>>?\s*['"]?` + P, 'g'),
  new RegExp(String.raw`(?:--out(?:put)?(?:-?file)?|--screenshot|--save(?:-to)?|-o)(?:=|\s+)['"]?` + P, 'g'),
  new RegExp(String.raw`\b(?:path|out|output|outfile|out_path|dest)\s*=\s*['"]` + P, 'g'),
  new RegExp(String.raw`(?:savefig|\.save|toFile|imwrite|writeFile(?:Sync)?|write_bytes|write_text|screenshot)\(\s*(?:path\s*=\s*)?['"\`]` + P, 'g'),
];
const DIR_RES = [
  new RegExp(String.raw`\bmkdir\s+(?:-\w+\s+)*((?:['"]?[~/][^\s'";|&]+['"]?\s*)+)`, 'g'),
  // From code: os.makedirs('x'), os.mkdir, fs.mkdirSync, Path('x').mkdir, a copy into a folder.
  new RegExp(String.raw`(?:os\.makedirs|os\.mkdir|mkdirSync|mkdirp)\(\s*f?['"\`]` + P, 'g'),
  new RegExp(String.raw`Path\(\s*f?['"]` + P + String.raw`['"]\)\.mkdir`, 'g'),
  new RegExp(String.raw`shutil\.(?:copy\w*|move)\([^,]+,\s*f?['"]` + P, 'g'),
  new RegExp(String.raw`(?:--out(?:put)?-?dir|--dir)(?:=|\s+)['"]?` + P, 'g'),
  new RegExp(String.raw`\b(?:out_?dir|output_?dir|outdir|shots_?dir)\s*=\s*['"]` + P, 'g'),
];
export function writes(rawTool, args = {}) {
  const tool = toolName(rawTool).toLowerCase();
  const a = args && typeof args === 'object' ? args : {};
  if (tool === 'tool_call' && Array.isArray(a.calls)) {
    const out = { paths: [], dirs: [], touched: [] };
    for (const c of a.calls) {
      const w = writes(c?.name || c?.tool, parseArgs(c?.arguments ?? c?.args ?? {}));
      out.paths.push(...w.paths);
      out.dirs.push(...w.dirs);
      out.touched.push(...w.touched);
    }
    return out;
  }
  if (inspects(rawTool, a)) return { paths: [], dirs: [], touched: [] };
  const paths = [];
  const dirs = [];
  if (['write_file', 'patch', 'edit', 'write', 'create_file'].includes(tool) && typeof (a.path || a.file_path) === 'string') paths.push(a.path || a.file_path);
  const text = SHELL_TOOLS.has(tool) ? (Array.isArray(a.command) ? String(a.command.at(-1) ?? '') : String(a.command || a.cmd || '')) : typeof a.code === 'string' ? a.code : '';
  if (text) {
    const cd = (text.match(/^\s*cd\s+['"]?(~?\/[^\s'";|&]+)/) || [])[1] || null;
    const abs = (p) => (/^~?\//.test(p) ? p : cd ? `${cd}/${p.replace(/^\.\//, '')}` : null);
    for (const re of WRITE_RES) for (const m of text.matchAll(re)) if (/\.\w{2,5}$/.test(m[1]) && !/^\/dev\//.test(m[1])) paths.push(abs(m[1]));
    for (const m of text.matchAll(DIR_RES[0])) for (const d of m[1].split(/\s+/)) dirs.push(d.replace(/['"]/g, ''));
    for (const re of DIR_RES.slice(1)) for (const m of text.matchAll(re)) (/\.\w{2,5}$/.test(m[1]) ? paths : dirs).push(abs(m[1].replace(/\{[^}]*\}/g, '*')));
    // A copy or move: what lands at the last argument (a file, or the sources' names in a folder).
    for (const seg of text.split(/\n|;|&&|\|\||\|/)) {
      const m = seg.trim().match(/^(?:sudo\s+)?(?:cp|mv|install|rsync)\s+(.+)$/);
      if (!m) continue;
      const words = m[1].replace(/['"]/g, '').split(/\s+/).filter((w) => w && !w.startsWith('-'));
      if (words.length < 2) continue;
      const dest = words.at(-1);
      if (/\.\w{2,5}$/.test(dest)) paths.push(abs(dest));
      else for (const src of words.slice(0, -1)) if (/\.\w{2,5}$/.test(src)) paths.push(abs(`${dest.replace(/\/$/, '')}/${src.replace(/^.*\//, '')}`));
    }
  }
  const ps = paths.filter(Boolean).map(normPath);
  // Folders it worked in (any folder it named: `cd x`, a script's output folder given as an
  // argument, a path in its code). Weaker than made: used only for a picture the task then looked
  // at itself (vision_analyze), e.g. a QA crop saved with c.save(run + '/f-toast2.png').
  const touched = [];
  for (const m of text.matchAll(/(?:^|[\s'"=(,[])(~?\/[\w.@+~/-]+)/g)) touched.push(/\.\w{2,5}$/.test(m[1]) ? m[1].replace(/\/[^/]*$/, '') : m[1]);
  // Only folders it made or was told to write into: a file written somewhere (`cat > x.py` in a
  // scratch folder) says nothing about who made the other files beside it.
  return { paths: ps, dirs: dirs.filter(Boolean).map(workDir).filter(Boolean), touched: [...new Set(touched.map(workDir).filter(Boolean))] };
}

// The task refs a call's work folder is named after: a helper one task starts to build
// another task's report works in ~/.hermes/tmp/sc144/, the folder of the task the report is for. Only a
// folder directly under a tmp folder counts (the scratch convention), not a ref anywhere in a path.
export function tmpRefs(rawTool, args = {}) {
  return refsIn(JSON.stringify(args || {}));
}
export function refsIn(text) {
  const out = new Set();
  for (const m of String(text || '').matchAll(/\/tmp\/([A-Za-z0-9][\w.-]{0,40})/g)) for (const r of folderRefs(m[1])) out.add(r);
  return [...out];
}

// The other task a call hands its files to: task_update / task_note / task_message / task_create
// naming a ref (a helper putting a report on another task's approval card).
const HANDOFF = new Set(['task_update', 'task_note', 'task_message']);
export function handoff(rawTool, args = {}) {
  const tool = toolName(rawTool).toLowerCase();
  const a = args && typeof args === 'object' ? args : {};
  if (tool === 'tool_call' && Array.isArray(a.calls)) {
    const refs = a.calls.map((c) => handoff(c?.name || c?.tool, parseArgs(c?.arguments ?? c?.args ?? {}))).filter(Boolean);
    return refs.length && refs.every((r) => r === refs[0]) ? refs[0] : null;
  }
  return HANDOFF.has(tool) && typeof a.ref === 'string' ? a.ref.trim().toUpperCase() : null;
}

// A file is the task's own work when a call of the same task wrote it, or it sits in a folder the
// task made or wrote into (see writes()). `made` = { paths: Set, dirs: Set } of normPath()s.
export const madeHere = (made, p, { viewed = false } = {}) => {
  if (!made) return false;
  const n = normPath(p);
  if (made.paths.has(n)) return true;
  for (const d of made.dirs) if (n.startsWith(`${d}/`)) return true;
  if (viewed) for (const d of made.touched || []) if (n.startsWith(`${d}/`)) return true;
  return false;
};

// Flat list of entries: owner / system / assistant (replies) / call. Text the assistant writes
// alongside tool calls is kept as the call's note: it says what they is doing.
// lite: only what a reader of the conversation needs (who said what, which tools were called), without
// reading tool results or finding files; the feedback review parses hundreds of sessions.
export function parseTranscript(messages, { cron = false, brief = false, lite = false } = {}) {
  const p = transcriptParser({ cron, lite });
  p.feed(messages);
  return p.finish({ brief });
}

// parseTranscript, resumable: feed() takes rows in order, any number at a time, and gives the same
// entries as one pass over them all (a later tool row still fills in the call an earlier feed made).
// finish() returns what parseTranscript does, as copies, so the parser can go on taking rows: a
// transcript that only grew is parsed by its new rows alone (grownTranscript).
function transcriptParser({ cron = false, lite = false } = {}) {
  const entries = [];
  const calls = new Map();
  let first = true;
  // The owner spoke into a going turn (Send now): what the assistant says next is its answer to them,
  // shown as a reply, not as the label of its next step.
  let answer = false;
  let briefAt = -1;
  const feed = (messages) => {
    const from = entries.length;
    for (const m of messages) {
      const ts = m.timestamp ? Math.round(m.timestamp * 1000) : null;
      if (m.role === 'user') {
        const content = String(m.content || '');
        // The owner's words sent into a going turn: shown as theirs, without Hermes' marker.
        const steered = steerText(content);
        if (steered !== null) {
          const relayed = steered.match(RELAYED);
          entries.push({ kind: 'owner', text: stripAttachmentLines(relayed ? answeredWords(steered.replace(RELAYED, '')) : steered), via: relayed ? relayed[1] : null, brief: false, steer: true, files: lite ? [] : saidFiles(steered), ts });
          first = false;
          answer = true;
          continue;
        }
        if (isInjected(content)) continue;
        const nudge = appNudge(content);
        if (nudge) {
          entries.push({ kind: 'note', label: nudge, ts });
          continue;
        }
        const label = systemLabel(content, cron);
        if (label) {
          entries.push({ kind: 'system', label, text: content, ts });
        } else {
          const relayed = content.match(RELAYED);
          const text = stripAttachmentLines(relayed ? answeredWords(content.replace(RELAYED, '')) : content);
          // brief: whether this, the first thing said, is shown as the brief (finish() sets it).
          if (first) briefAt = entries.length;
          entries.push({ kind: 'owner', text, via: relayed ? relayed[1] : null, brief: false, files: lite ? [] : saidFiles(content), ts });
        }
        first = false;
      } else if (m.role === 'assistant') {
        let text = String(m.content || '').trim();
        const tcs = parseToolCalls(m.tool_calls);
        if (answer && text) {
          answer = false;
          if (tcs.length) {
            entries.push({ kind: 'assistant', text, silent: false, files: lite ? [] : extractFiles(text, { appBase: names.baseUrl }), ts, ...(m.agent_name ? { agent: m.agent_name } : {}) });
            text = '';
          }
        }
        // MEDIA:/path lines are how the assistant attaches files; they show as previews instead.
        if (text && !tcs.length) entries.push({ kind: 'assistant', text: text.replace(/^[ \t]*MEDIA:[^\n]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim(), silent: text === '[SILENT]', files: lite ? [] : extractFiles(text, { appBase: names.baseUrl }), ts, ...(m.agent_name ? { agent: m.agent_name } : {}) });
        tcs.forEach((call, i) => {
          const fn = call.function || {};
          const c = { kind: 'call', id: call.id || call.call_id, ...unwrapCall(fn.name || call.name, parseArgs(fn.arguments)), result: null, error: false, note: i === 0 ? text : '', turnStart: i === 0, ts, ...(m.agent_name ? { agent: m.agent_name } : {}) };
          calls.set(c.id, c);
          entries.push(c);
        });
      } else if (m.role === 'tool') {
        const c = calls.get(m.tool_call_id);
        if (lite) {
          if (c) c.endTs = ts;
          else entries.push({ kind: 'call', id: m.tool_call_id, tool: toolName(m.tool_name), rawTool: m.tool_name, args: {}, inner: {}, preview: '', result: null, error: false, note: '', ts });
          continue;
        }
        const r = readResult(m.content);
        if (c) {
          c.result = r.text;
          c.error = r.error;
          c.reason = r.reason;
          c.endTs = ts;
          // Files a tool made or found (e.g. a generated image, a screenshot, a rendered video). What a
          // call that only looked printed (a listing, a search, a read, a query) is marked: see inspects().
          c.files = extractFiles(r.full, { appBase: names.baseUrl });
          const looks = callLooks(c);
          // A picture looked at (vision_analyze) is named only in the call: shown as what it is, a
          // look, so it counts only when the task made it (or it is in the task's own folder).
          for (const k of ['image_url', 'image']) if (looks && typeof c.inner?.[k] === 'string' && c.inner[k].startsWith('/')) c.files.push(...extractFiles(c.inner[k], { appBase: names.baseUrl }).filter((f) => f.type === 'path' && !c.files.some((x) => x.path === f.path)));
          if (looks) c.files = c.files.map((f) => ({ ...f, looked: true, ...(VIEW_TOOLS.has(toolName(c.rawTool).toLowerCase()) ? { viewed: true } : {}) }));
          // Where the call worked and who it handed its files to (see tmpRefs(), handoff()).
          const at = tmpRefs(c.rawTool, c.args);
          const to = handoff(c.rawTool, c.args);
          if (at.length || to) c.files = c.files.map((f) => ({ ...f, ...(at.length ? { at } : {}), ...(to ? { to } : {}) }));
        } else {
          entries.push({ kind: 'call', id: m.tool_call_id, tool: toolName(m.tool_name), rawTool: m.tool_name, args: {}, inner: {}, preview: '', result: r.text, error: r.error, reason: r.reason, note: '', ts });
        }
      }
    }
    // What each new call wrote (madeIn), worked out as its rows come in rather than for the whole
    // history at once; a call that fails later is left out when the entries are handed out.
    if (!lite) for (let i = from; i < entries.length; i++) if (entries[i].kind === 'call') madeIn([entries[i]]);
  };
  // The entries as they stand, the parser's own left as they are: each is a copy (and so are the
  // files it names), since unlookMade marks files, a later tool row fills in its call and pages may
  // add to what they are given.
  const finish = ({ brief = false } = {}) => {
    // What the calls wrote, read off the parser's own entries first, so each call's writes() is worked
    // out once and the copies carry it.
    const made = lite ? null : madeIn(entries);
    // Each as a whole parse gives it: what a call wrote comes last, and a call that failed after it was
    // worked out has none.
    const out = entries.map((own) => {
      const { writes, ...e } = own;
      return copyOf({ ...e, ...(e.files ? { files: e.files.map((f) => ({ ...f })) } : {}), ...(writes && !e.error ? { writes } : {}) }, own);
    });
    // A file in another task's folder is that task's work, whoever listed it: what shows or records
    // a file leaves those out (otherFolderTask), as only the database knows which folders are tasks'.
    if (!lite) unlookMade(out.filter((e) => e.kind === 'call').flatMap((e) => e.files || []), made);
    if (brief && briefAt >= 0) out[briefAt].brief = true;
    return out;
  };
  return { feed, finish, entries };
}

// A transcript is the rows Hermes stores, only ever added to (or the whole history rewritten), and it
// is read fresh (new arrays and rows) on every view, refresh, run end and helper change. Parsing a
// long one from the top each time it gained a row held the app's only thread for half a second
// (the card strip, a finished run's step labels, a voice call's polls, an open task's refreshes).
// Each parser is kept with what it has taken, row by row (rowSig), and takes only the new rows when
// the history it is given starts with exactly those; anything else is parsed afresh. A few are kept
// per transcript: an open task's page reads its history up to the run going now while the card strip
// reads all of it, and one parser for both would start again on every other ask. They are held up to
// a number of rows in all (about 4 KB of memory a row, so 100 MB at most), the least recently used let
// go first: a short history is quick to parse again, and the longest live ones are around 3,000 rows.
// Live, the card strips, open pages and step labels in use at once filled 15,000.
const ROWS_HELD = 25000;
const PER_TRANSCRIPT = 3;
const parsers = new Map();
let rowsHeld = 0;
const rowSig = (m) => `${m?.id ?? ''}|${m?.timestamp ?? ''}|${m?.role ?? ''}|${sizeOf(m?.content)}|${sizeOf(m?.tool_calls)}`;
// The parser that has taken the most of these rows and nothing else (a new one when none has), taken
// out of its transcript's list while it takes the rest: one that fails part way is never kept half fed.
function pickParser(rows, opts) {
  // brief only marks the first thing said, so pages (brief) and card strips share one parser.
  const key = `${opts.cron ? 'c' : ''}${opts.lite ? 'l' : ''}|${rowSig(rows[0])}`;
  const sigs = rows.map(rowSig);
  const list = parsers.get(key) || [];
  // Newest use last.
  parsers.delete(key);
  parsers.set(key, list);
  let held = null;
  for (const h of list) if (h.sigs.length <= sigs.length && (!held || h.sigs.length > held.sigs.length) && h.sigs.every((s, i) => s === sigs[i])) held = h;
  if (held) {
    list.splice(list.indexOf(held), 1);
    rowsHeld -= held.sigs.length;
  } else held = { parser: transcriptParser(opts), sigs: [] };
  return { key, sigs, list, held };
}
// Back in its list once it has taken every row, then the least recently used let go past the limit.
// The list may have been let go meanwhile (a parse in slices waits between them): it starts a new one.
function keepParser({ key, list, held }) {
  let to = parsers.get(key);
  if (!to) parsers.set(key, (to = []));
  else if (to !== list) {
    parsers.delete(key);
    parsers.set(key, to);
  }
  to.push(held);
  rowsHeld += held.sigs.length;
  if (to.length > PER_TRANSCRIPT) rowsHeld -= to.shift().sigs.length;
  while (rowsHeld > ROWS_HELD && parsers.size > 1) {
    const [oldest, gone] = parsers.entries().next().value;
    parsers.delete(oldest);
    for (const h of gone) rowsHeld -= h.sigs.length;
  }
}
export function grownTranscript(messages, opts = {}) {
  const rows = messages || [];
  if (!rows.length) return [];
  const p = pickParser(rows, opts);
  if (p.sigs.length > p.held.sigs.length) {
    p.held.parser.feed(p.held.sigs.length ? rows.slice(p.held.sigs.length) : rows);
    p.held.sigs = p.sigs;
  }
  keepParser(p);
  return p.held.parser.finish(opts);
}
// grownTranscript for callers that can wait: rows not taken yet are parsed a slice at a time with the
// event loop turning in between. A history parsed for the first time (after a restart, the strip of
// every task changed since, or one let go from memory) is otherwise one unbroken stretch as long as
// the history: 0.2-0.5 s for the longest live ones (about 3,000 rows), and longer ones keep coming.
// A slice ends at 200 rows or 200,000 characters of what they say, whichever comes first (a few long
// tool outputs cost as much as hundreds of short rows): tens of milliseconds of the live thread.
const SLICE_ROWS = 200;
const SLICE_CHARS = 200_000;
const turn = () => new Promise((r) => setImmediate(r));
export async function grownTranscriptSoon(messages, opts = {}) {
  const rows = messages || [];
  if (!rows.length) return [];
  const p = pickParser(rows, opts);
  for (let at = p.held.sigs.length; at < rows.length; ) {
    if (at > p.held.sigs.length) await turn();
    let end = at;
    for (let chars = 0; end < rows.length && end - at < SLICE_ROWS && (end === at || chars < SLICE_CHARS); end++) chars += sizeOf(rows[end]?.content);
    p.held.parser.feed(rows.slice(at, end));
    at = end;
  }
  p.held.sigs = p.sigs;
  keepParser(p);
  return p.held.parser.finish(opts);
}

// What a transcript's calls wrote (writes()), for madeHere().
export function madeIn(entries) {
  const made = { paths: new Set(), dirs: new Set(), touched: new Set() };
  for (const e of entries) {
    if (e.kind !== 'call' || e.error) continue;
    const w = (e.writes ??= writes(e.rawTool, Array.isArray(e.args?.calls) && e.args.calls.length > 1 ? e.args : e.inner));
    w.paths.forEach((p) => made.paths.add(p));
    w.dirs.forEach((d) => made.dirs.add(d));
    w.touched.forEach((d) => made.touched.add(d));
  }
  return made;
}

// A file a call only looked at is the task's after all when the task made it (a card
// must never lose the task's own pictures because its agent only listed them afterwards).
// A ref-shaped word in its path is no reason to keep it out: a random folder name (mktemp's
// ttu-testrun.ab1234) reads as AB-1234, a task that doesn't exist. Whether a folder really is
// another task's needs the database, and the places that record or show a file check that
// (otherFolderTask), so a file made in another task's folder still goes to that task.
// Changes the entries in place; returns how many it took back.
export function unlookMade(files, made, { skip = () => false } = {}) {
  let n = 0;
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    if (f.looked && f.type === 'path' && !skip(f) && madeHere(made, f.path, { viewed: !!f.viewed })) {
      delete f.looked;
      f.made = true;
      n++;
    }
  }
  return n;
}

// The assistant wrote their own step lines when most tool-call turns carry text.
export function usesCommentary(entries) {
  const turns = entries.filter((e) => e.kind === 'call' && e.turnStart);
  return turns.length > 0 && turns.filter((e) => e.note).length / turns.length >= 0.6;
}

const firstLine = (s, n = 200) => shorten(String(s).split('\n').find((l) => l.trim()) || '', n);

// Groups calls into human steps. Label source, best first: labels the assistant wrote for
// The finished run (labels), their own line before acting (commentary), the
// rule-based describer. Calls without a stored label are returned as pending.
export function groupSteps(entries, { labels = [] } = {}) {
  const commentary = usesCommentary(entries);
  const rangeOf = new Map();
  labels.forEach((l, i) => {
    let on = false;
    for (const e of entries) {
      if (e.kind !== 'call') continue;
      if (e.id === l.first_call_id) on = true;
      if (on && !rangeOf.has(e.id)) rangeOf.set(e.id, i);
      if (e.id === l.last_call_id) break;
    }
  });
  const items = [];
  const pending = [];
  let group = null;
  let prep = [];
  const open = (g) => {
    g.calls.unshift(...prep);
    prep = [];
    group = g;
    items.push(g);
  };
  for (const e of entries) {
    if (e.kind !== 'call') {
      if (prep.length && group) group.calls.push(...prep);
      prep = [];
      group = null;
      items.push(e);
      continue;
    }
    const r = rangeOf.get(e.id);
    if (r !== undefined) {
      if (group && group.range === r) group.calls.push(e);
      else open({ kind: 'step', label: labels[r].label, source: 'assistant', range: r, calls: [e] });
      continue;
    }
    pending.push(e);
    // Until the assistant labels the finished run, their own line before acting is the step.
    if (commentary && e.note) {
      open({ kind: 'step', label: firstLine(e.note), note: e.note.length > 200 || e.note.includes('\n') ? e.note : '', source: 'said', calls: [e] });
      continue;
    }
    if (commentary && group && group.source === 'said') {
      group.calls.push(e);
      continue;
    }
    const key = groupKey(e.rawTool, e.inner);
    if (key === 'prep') {
      prep.push(e);
      continue;
    }
    if (group && group.source === 'rule' && group.key === key) group.calls.push(e);
    else open({ kind: 'step', label: describeCall(e.rawTool, e.inner), source: 'rule', key, calls: [e] });
  }
  if (prep.length) {
    if (group) group.calls.push(...prep);
    else items.push({ kind: 'step', label: describeCall(prep[0].rawTool, prep[0].inner), source: 'rule', calls: prep });
  }
  for (const it of items) {
    if (it.kind !== 'step') continue;
    // A step ended in failure when its last action failed (one that failed and was then put right
    // by the next is fine); live steps use the same rule. Why, in one line, shows under it.
    const last = it.calls[it.calls.length - 1];
    it.error = !!last?.error;
    it.reason = it.error ? last.reason || '' : '';
    it.files = it.calls.flatMap((c) => c.files || []);
  }
  return { items, pending };
}

// Thread view: consecutive steps become one block of work, timed from the message that
// started it to the last finished step.
export function toThread(items) {
  const out = [];
  let prevTs = null;
  for (const it of items) {
    if (it.kind !== 'step') {
      out.push(it);
      if (it.ts) prevTs = it.ts;
      continue;
    }
    let block = out[out.length - 1];
    if (!block || block.kind !== 'work' || (block.agent || '') !== (it.calls[0]?.agent || block.agent || '')) {
      block = { kind: 'work', steps: [], start: prevTs || it.calls[0]?.ts || null, end: null, ...(it.calls[0]?.agent ? { agent: it.calls[0].agent } : {}) };
      out.push(block);
    }
    block.steps.push(it);
    (block.files ||= []).push(...(it.files || []));
    for (const c of it.calls) block.end = Math.max(block.end || 0, c.endTs || c.ts || 0) || null;
  }
  return out;
}

// Every file mentioned anywhere in a transcript (for a task's Files view and list strips).
export function transcriptFiles(messages) {
  return transcriptWork(messages).files;
}

// A transcript's files (as transcriptFiles) and what its calls wrote (madeIn), so files made in one
// transcript (a helper's) and only listed in another (the task's) can be told apart.
// Worked out once per transcript as it stands: a task's card strip asks on every view, live refresh,
// run end and helper change, for the task and each of its helpers, and parsing a long history again
// each time was 6-7% of the app's only thread and its 1-2 s freezes. The history is read
// fresh each time (new arrays), so it is known by its content: row count, first and last rows and the
// total length of what they say (rows are only ever added, or the whole history rewritten). Callers
// get their own copies of the file entries (unlookMade marks them).
const WORK_HELD = 300;
const works = new Map();
const sizeOf = (v) => (typeof v === 'string' ? v.length : Array.isArray(v) ? v.length : v ? 1 : 0);
export function transcriptKey(messages) {
  const n = messages.length;
  if (!n) return '0';
  let size = 0;
  for (const m of messages) size += sizeOf(m?.content);
  const a = messages[0] || {};
  const z = messages[n - 1] || {};
  return `${n}|${a.id ?? ''}|${a.timestamp ?? ''}|${sizeOf(a.content)}|${z.id ?? ''}|${z.timestamp ?? ''}|${z.role ?? ''}|${sizeOf(z.tool_calls)}|${size}`;
}
// A transcript's entries (parseTranscript, default options) for readers that only look at them, worked
// out once per transcript as it stands (transcriptKey). A voice call polls its task's replies every few
// seconds and each poll parsed the whole history again, up to three times (1.5 s freezes).
// Shared: never change what it returns.
const parsed = new Map();
export function parsedTranscript(messages) {
  const key = transcriptKey(messages || []);
  let e = parsed.get(key);
  if (e) parsed.delete(key);
  else e = grownTranscript(messages || []);
  parsed.set(key, e);
  if (parsed.size > WORK_HELD) parsed.delete(parsed.keys().next().value);
  return e;
}
export function transcriptWork(messages) {
  const key = transcriptKey(messages);
  let w = works.get(key);
  if (w) works.delete(key);
  else w = workOf(messages);
  works.set(key, w);
  if (works.size > WORK_HELD) works.delete(works.keys().next().value);
  return { files: w.files.map((f) => ({ ...f })), made: w.made };
}
// transcriptWork for callers that can wait: a first parse of a long history goes in slices
// (grownTranscriptSoon). The card strip asks this way, for the task and each of its helpers.
export async function transcriptWorkSoon(messages) {
  const key = transcriptKey(messages);
  let w = works.get(key);
  if (w) works.delete(key);
  else w = workFrom(await grownTranscriptSoon(messages));
  works.set(key, w);
  if (works.size > WORK_HELD) works.delete(works.keys().next().value);
  return { files: w.files.map((f) => ({ ...f })), made: w.made };
}
function workOf(messages) {
  return workFrom(grownTranscript(messages));
}
function workFrom(entries) {
  const files = [];
  for (const e of entries) {
    const ts = e.endTs || e.ts || 0;
    // from: who named it (owner, assistant, or call: a tool's output), for the card's strip.
    for (const f of e.files || []) files.push({ ...f, ts, from: e.kind });
  }
  return { files, made: madeIn(entries) };
}

export function buildTimeline(messages, opts = {}) {
  return groupSteps(parseTranscript(messages, opts), opts).items;
}

export function isSilent(text) {
  return String(text || '').trim() === '[SILENT]';
}
