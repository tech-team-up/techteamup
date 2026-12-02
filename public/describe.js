// Plain-language description of a tool call, the way a person would log their work.
// Used for live steps and as the fallback label until the assistant's own wording is ready.
// Shared by the server (import) and the browser (<script type="module">).

export function toolName(name) {
  return String(name || 'tool').replace(/^mcp__[^_]+(?:_[^_]+)*?__/, '');
}

function host(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

function base(p) {
  const s = String(p || '').replace(/\/+$/, '');
  return s.slice(s.lastIndexOf('/') + 1) || s;
}

function firstUrl(s) {
  const m = String(s || '').match(/https?:\/\/[^\s'"<>)]+/);
  return m ? m[0] : '';
}

const quote = (s, n = 60) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return `"${t.length > n ? t.slice(0, n - 1) + '…' : t}"`;
};

// A leading "# comment" in code is usually the best description there is.
function codeComment(code) {
  const m = String(code || '').match(/^\s*(?:#|\/\/)\s*(.{6,120})$/m);
  return m ? m[1].trim().replace(/\.$/, '') : '';
}

const STATUS_WORDS = { needs_you: 'Needs you', working: 'Working', waiting: 'Waiting', done: 'Done' };

function describeShell(cmd) {
  let c = String(cmd || '').trim();
  const comment = codeComment(c);
  if (comment && c.startsWith('#')) return cap(comment);
  c = c.replace(/^\s*cd\s+\S+\s*(&&|;)\s*/, '').replace(/^([A-Z_][A-Z0-9_]*=\S+\s+)+/, '').replace(/^(timeout\s+\S+|nohup|sudo|xvfb-run(\s+-\S+)*)\s+/, '');
  const ssh = c.match(/^(ssh|scp)\b(?:\s+-\S+(?:\s+[^\s-]\S*)?)*\s+(?:[\w.-]+@)?([\w.-]+)/);
  if (ssh) {
    if (ssh[1] === 'scp') return `Copied files to or from ${ssh[2]}`;
    const inner = c.match(/'([^']+)'|"([^"]+)"/);
    if (/\bwp\s/.test(c)) return `Worked on the WordPress site on ${ssh[2]}`;
    if (inner) return `${describeShell(inner[1] || inner[2]).replace(/ on the server$/, '')} on ${ssh[2]}`;
    return `Ran a command on ${ssh[2]}`;
  }
  const [prog, ...rest] = c.split(/\s+/);
  const p = base(prog);
  const arg = rest.find((a) => !a.startsWith('-')) || '';
  if (/^(curl|wget)$/.test(p)) {
    const u = firstUrl(c);
    return u ? `Fetched ${host(u) || u}` : 'Fetched a web address';
  }
  if (/^python[\d.]*$|^node$|^bash$|^sh$/.test(p)) {
    if (arg && /\.(py|js|sh)$/.test(arg)) {
      const sub = rest[rest.indexOf(arg) + 1];
      return `Ran the ${base(arg).replace(/\.(py|js|sh)$/, '').replace(/[_-]+/g, ' ')} script${sub && /^[a-z][\w-]*$/.test(sub) ? ` (${sub})` : ''}`;
    }
    const comment2 = codeComment(c);
    if (comment2) return cap(comment2);
    const u = firstUrl(c);
    if (u) return `Fetched and processed ${host(u)}`;
    return 'Ran a script';
  }
  if (/\.(sh|py)$/.test(p)) return `Ran the ${p.replace(/\.(py|sh)$/, '').replace(/[_-]+/g, ' ')} script`;
  if (/^(cat|head|tail|less|sed|wc)$/.test(p)) {
    const file = rest.filter((a) => /^[\w~./-]+$/.test(a) && !a.startsWith('-') && (/\.[a-z]\w*$/i.test(a) || a.includes('/'))).pop();
    return file ? `Read ${base(file)}` : 'Read some files';
  }
  if (p === 'ls' || p === 'find') return `Looked at the files in ${/^[\w~./-]+$/.test(arg) && base(arg) ? base(arg) : 'a folder'}`;
  if (p === 'grep' || p === 'rg') return `Searched files for ${quote(arg.replace(/^['"]|['"]$/g, ''), 40)}`;
  if (p === 'git') return `Checked the code repository (${rest[0] || 'git'})`;
  if (p === 'systemctl' || p === 'journalctl') return `Checked the ${base(rest.filter((a) => !a.startsWith('-')).pop() || 'system')} service`;
  if (p === 'docker') return 'Checked the Docker containers';
  if (p === 'sleep') return 'Waited for a background job';
  if (p === 'mkdir' || p === 'cp' || p === 'mv' || p === 'rm') return 'Tidied up files';
  if (p === 'convert' || p === 'magick' || p === 'ffmpeg') return 'Processed an image or video';
  if (/^(date|uptime|df|free|hostname|whoami|uname)/.test(p)) {
    const what = [...c.matchAll(/(?:^|[;&|]\s*)(date|uptime|df|free|hostname)\b/g)].map((m) => ({ date: 'the time', uptime: 'uptime', df: 'disk space', free: 'memory', hostname: 'the server name' })[m[1]]);
    return `Checked ${[...new Set(what)].join(' and ') || 'the server'}`;
  }
  if (p === 'wp') return 'Worked on the WordPress site';
  if (p === 'psql' || p === 'sqlite3') return 'Looked up data in a database';
  return 'Ran a command on the server';
}

function cap(s) {
  const t = String(s).trim();
  return t.charAt(0).toUpperCase() + t.slice(1);
}

// Claude Code and Codex tool names, described the same way.
function describeCoder(tool, a) {
  switch (tool) {
    case 'Bash':
    case 'shell':
    case 'exec_command':
      return describeShell(Array.isArray(a.command) ? a.command.join(' ').replace(/^(bash|sh) -lc /, '') : a.command || a.cmd);
    case 'Read':
      return `Read ${base(a.file_path)}`;
    case 'Write':
      return `Wrote ${base(a.file_path)}`;
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      return `Edited ${base(a.file_path || a.notebook_path)}`;
    case 'apply_patch':
      return 'Edited files';
    case 'Grep':
      return `Searched files for ${quote(a.pattern, 40)}`;
    case 'Glob':
      return `Looked for files matching ${quote(a.pattern, 40)}`;
    case 'WebFetch':
      return `Read the ${host(a.url) || 'web'} page`;
    case 'WebSearch':
      return `Searched the web for ${quote(a.query)}`;
    case 'Task':
    case 'Agent':
      return `Asked a helper to ${String(a.description || a.prompt || 'do part of the work').slice(0, 80)}`;
    case 'Skill':
      return `Looked up how we do ${String(a.skill || 'this').replace(/[-_:]+/g, ' ')}`;
    case 'SendMessage':
      return 'Sent a message to another session';
    case 'Monitor':
    case 'ScheduleWakeup':
      return 'Waited for a background job';
    case 'TodoWrite':
    case 'ToolSearch':
    case 'update_plan':
      return 'Got ready for the next step';
    default:
      return null;
  }
}

export function describeCall(rawTool, args = {}) {
  const tool = toolName(rawTool);
  const a = args && typeof args === 'object' ? args : {};
  const coder = describeCoder(tool, a);
  if (coder) return coder;
  const url = a.url || (Array.isArray(a.urls) && a.urls[0]) || '';
  switch (true) {
    case tool === 'terminal' || tool === 'shell' || tool === 'bash':
      return describeShell(a.command);
    case tool === 'execute_code':
      return cap(codeComment(a.code) || (firstUrl(a.code) ? `Fetched and processed ${host(firstUrl(a.code))}` : 'Worked through some data'));
    case tool === 'web_extract' || tool === 'web_fetch' || tool === 'fetch':
      return `Read ${Array.isArray(a.urls) && a.urls.length > 1 ? `${a.urls.length} web pages` : `the ${host(url) || 'web'} page`}`;
    case tool === 'web_search' || tool === 'search':
      return `Searched the web for ${quote(a.query)}`;
    case tool.startsWith('browser'): {
      const c = codeComment(a.code);
      if (c) return cap(c);
      const u = url || firstUrl(a.code);
      return u ? `Opened ${host(u)} in the browser` : 'Worked in the browser';
    }
    case tool === 'read_file':
      return `Read ${base(a.path)}`;
    case tool === 'write_file':
      return `Wrote ${base(a.path)}`;
    case tool === 'patch' || tool === 'edit_file':
      return `Edited ${base(a.path)}`;
    case tool === 'search_files':
      return `Searched ${base(a.path) || 'files'} for ${quote(a.pattern, 40)}`;
    case tool === 'vision_analyze':
      return 'Looked at an image';
    case tool === 'image_generate':
      return 'Made an image';
    case tool === 'skill_view' || tool === 'skills_list':
      return `Looked up how we do ${String(a.name || 'this').replace(/[-_]+/g, ' ')}`;
    case tool === 'skill_manage' || tool === 'memory':
      return 'Updated my notes on how we do this';
    case tool === 'delegate_task': {
      const g = Array.isArray(a.tasks) && a.tasks[0]?.goal;
      return g ? `Asked a helper to ${String(g).charAt(0).toLowerCase()}${String(g).slice(1, 80)}` : 'Asked a helper to do part of the work';
    }
    case tool === 'send_message':
      return `Sent a message${a.target || a.to ? ` to ${a.target || a.to}` : ''}`;
    case tool === 'task_update':
      if (a.status === 'needs_you') return `Asked for an answer: ${String(a.needs || '').slice(0, 100)}`;
      if (a.status === 'done') return 'Marked the task done';
      if (a.status) return `Set the task to ${STATUS_WORDS[a.status] || a.status}`;
      if (!a.summary && (a.add_tags || a.remove_tags)) return 'Updated the task tags';
      return 'Updated the task summary';
    case tool === 'task_create':
      return `Filed a task: ${a.title || ''}`.trim();
    case tool === 'task_message':
      return 'Passed a message on to a task';
    case tool === 'task_get' || tool === 'task_list' || tool === 'brands_projects':
      return 'Looked up tasks';
    case tool === 'tags_list':
      return 'Looked up the tags';
    case tool === 'tag_set':
      return a.merge_into ? `Merged the ${a.name} tag into ${a.merge_into}` : a.rename_to ? `Renamed the ${a.name} tag` : `Set up the ${a.name || ''} tag`.replace('  ', ' ');
    case tool === 'task_type_set':
      return `Tagged the routine${a.name ? ` ${a.name}` : ''}`;
    case tool === 'tool_describe' || tool === 'tool_search' || tool === 'process_manage' || tool === 'todo':
      return 'Got ready for the next step';
    case tool === 'ListAgents':
      return 'Checked the other sessions';
    case tool === 'SendMessage':
      return `Sent a message to ${a.to ? String(a.to).replace(/\s*\[[^\]]*\]$/, '') : 'another session'}`;
    default:
      // Plain-word tool names read fine ("Used send email"); coder internals (CamelCase) don't.
      return /[a-z][A-Z]/.test(tool) ? 'Used a tool' : `Used ${tool.replace(/[_-]+/g, ' ')}`;
  }
}

// Consecutive calls with the same key read as one human step (e.g. many clicks on one site).
export function groupKey(rawTool, args = {}) {
  const tool = toolName(rawTool);
  if (tool.startsWith('browser') && !codeComment(args?.code)) return `browser:${host(args?.url || firstUrl(args?.code)) || 'same'}`;
  if (['tool_describe', 'tool_search', 'process_manage', 'todo', 'TodoWrite', 'ToolSearch', 'update_plan'].includes(tool)) return 'prep';
  return `label:${describeCall(rawTool, args)}`;
}

// Live tool events only carry a short preview string; turn it back into likely arguments.
export function argsFromPreview(rawTool, preview) {
  const tool = toolName(rawTool);
  const p = String(preview || '');
  if (tool === 'terminal') return { command: p };
  if (tool === 'web_search') return { query: p };
  if (tool === 'execute_code' || tool.startsWith('browser')) return { code: p, url: firstUrl(p) };
  if (/file|patch/.test(tool)) return { path: p };
  return { url: firstUrl(p), query: p };
}

// Whether a tool call failed, and why in one plain line (shown under a step that ended in a
// failure, so a red cross is never left unexplained). raw: the stored result, or the live event's
// preview (cut at 500 characters, so possibly not whole JSON). flagged: Hermes' own error flag,
// which is set for any non-zero exit. A command that exits 1 with no output and no error message
// (grep, test, diff finding nothing) answered "no"; it did not fail.
const oneLine = (s, n = 160) => {
  const lines = String(s || '').split('\n').map((l) => l.trim()).filter(Boolean);
  const l = lines.findLast((x) => /error|fail|denied|not found|refused|timed out|blocked|traceback|exception/i.test(x)) || lines.at(-1) || '';
  return l.length > n ? `${l.slice(0, n - 1)}…` : l;
};
export function callOutcome(raw, flagged = false) {
  const s = raw == null ? '' : String(raw);
  let v;
  try {
    v = JSON.parse(s);
  } catch {
    v = null;
  }
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const out = typeof v.output === 'string' ? v.output : '';
    const code = v.exit_code == null ? null : Number(v.exit_code);
    const msg = typeof v.error === 'string' ? v.error.trim() : v.error ? JSON.stringify(v.error) : '';
    if (code === 1 && !msg && !out.trim()) return { error: false, reason: '' };
    const failed = (code != null && code !== 0) || !!msg || v.success === false;
    if (!failed) return { error: false, reason: '' };
    if (msg) return { error: true, reason: oneLine(msg) };
    if (v.success === false) return { error: true, reason: oneLine(v.message || v.result || out) || 'It reported a failure' };
    const line = oneLine(out);
    return { error: true, reason: `Exited with code ${code}${line ? `: ${line}` : ''}` };
  }
  // A live preview cut short: read what it can.
  const code = s.match(/"exit_code":\s*(-?\d+)/);
  const err = s.match(/"error":\s*"((?:[^"\\]|\\.)*)/);
  if (/^\s*\{/.test(s) && (code || err)) {
    if (err && err[1].trim()) return { error: true, reason: oneLine(err[1].replace(/\\n/g, '\n').replace(/\\"/g, '"')) };
    if (code && Number(code[1]) !== 0) return { error: true, reason: `Exited with code ${code[1]}` };
  }
  if (/^(error|BLOCKED)\b/i.test(s.trim())) return { error: true, reason: oneLine(s) };
  return flagged ? { error: true, reason: oneLine(s.replace(/^\s*\{\s*"output":\s*"/, '')) || 'It reported an error' } : { error: false, reason: '' };
}
