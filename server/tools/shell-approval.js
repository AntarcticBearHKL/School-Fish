'use strict';

// Path-aware approval analyzer for the shell tool.
//
// Rules:
//   - Destructive filesystem commands need approval only when any target is
//     outside the Block's workspace/worktree. Everything inside the working
//     directory is allowed without approval.
//   - System-level / remote-sensitive actions (shutdown, reboot, disk format,
//     git push) still need approval because they affect things outside the
//     workspace.
//   - git reset --hard / git clean -f are treated like local destructive
//     commands: allowed in the workspace, approval required when run on a
//     repository outside the workspace.
const os = require('node:os');
const path = require('node:path');

function norm(value) {
  const resolved = path.resolve(String(value || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isInside(root, target) {
  const rootNorm = norm(root);
  const targetNorm = norm(target);
  const rel = path.relative(rootNorm, targetNorm);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function insideAny(roots, target) {
  return roots.some(root => isInside(root, target));
}

// Small shell-ish lexer: handles quotes, backslash escapes and separates
// commands on ; && || | & and newlines. Good enough to track cd/git -C and
// locate destructive command targets without executing anything.
function splitSegments(command) {
  const segments = [];
  let tokens = [];
  let token = '';
  let quote = '';
  let escaped = false;
  let inToken = false;
  const pushChar = ch => { token += ch; inToken = true; };
  const flushSegment = () => {
    if (inToken) { tokens.push(token); token = ''; inToken = false; }
    if (tokens.length) { segments.push(tokens); tokens = []; }
  };
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (escaped) {
      pushChar(ch);
      escaped = false;
      continue;
    }
    if (quote) {
      if (ch === '\\' && quote === '"') { escaped = true; continue; }
      if (ch === quote) { quote = ''; continue; }
      pushChar(ch);
      continue;
    }
    if (ch === '\\' && process.platform !== 'win32') { escaped = true; continue; }
    if (ch === '"' || ch === "'") { quote = ch; inToken = true; continue; }
    if (ch === '`' || ch === '$' && command[i + 1] === '(') {
      // Keep command substitutions as part of the token; unresolved dynamic
      // paths are handled conservatively later.
      pushChar(ch);
      continue;
    }
    if (ch === '\n' || ch === '\r' || ch === ';' || ch === '|' || ch === '&') {
      if (ch === '&' && command[i + 1] === '>') { pushChar(ch); continue; }
      flushSegment();
      if ((ch === '|' || ch === '&') && command[i + 1] === ch) i += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) { tokens.push(token); token = ''; inToken = false; }
      continue;
    }
    pushChar(ch);
  }
  flushSegment();
  return segments;
}

function baseCommand(token) {
  const name = path.basename(String(token || '').replace(/\\/g, '/'));
  return process.platform === 'win32' ? name.toLowerCase().replace(/\.(exe|cmd|bat|com)$/i, '') : name;
}

function hasUnresolved(value) {
  const raw = String(value || '');
  return /\$[A-Za-z_{(]|\$[0-9]|`|%[^%]+%/.test(raw);
}

function resolveTarget(raw, cwd) {
  let value = String(raw || '').trim();
  if (!value) return { unknown: true, raw: value };
  if (value === '~' || value.startsWith('~/') || value.startsWith('~\\')) {
    value = path.join(os.homedir(), value.slice(1));
  }
  if (hasUnresolved(value)) return { unknown: true, raw: value };
  if (process.platform === 'win32') {
    const drive = /^\/([a-zA-Z])(?:\/|$)/.exec(value);
    if (drive) value = `${drive[1].toUpperCase()}:${value.length > 2 ? `\\${value.slice(3)}` : '\\'}`;
  }
  if (path.isAbsolute(value)) return { path: path.resolve(value), raw: value };
  if (!cwd) return { unknown: true, raw: value };
  return { path: path.resolve(cwd, value), raw: value };
}

function isFlag(token, commandName, platformWin) {
  const value = String(token || '');
  if (!value) return false;
  if (value.startsWith('-')) return true;
  if (!platformWin) return false;
  // Windows cmd style switches (/s /q /f /a ...), but never POSIX-like paths
  // such as /tmp/foo or /c/Programs.
  return /^\/[a-zA-Z?](?::.*)?$/.test(value) && (commandName === 'del' || commandName === 'erase' || commandName === 'rd' || commandName === 'rmdir' || commandName === 'format' || commandName === 'shutdown');
}

function commandPaths(tokens, startIndex, commandName) {
  const out = [];
  const win = process.platform === 'win32';
  const takesValue = new Set(['-filter', '-include', '-exclude', '-erroraction', '-warningaction']);
  let skipNext = false;
  let pastDoubleDash = false;
  for (let i = startIndex; i < tokens.length; i += 1) {
    const token = String(tokens[i] || '');
    if (skipNext) { skipNext = false; continue; }
    if (token === '--') { pastDoubleDash = true; continue; }
    if (!pastDoubleDash && isFlag(token, commandName, win)) {
      if (takesValue.has(token.toLowerCase())) skipNext = true;
      continue;
    }
    // PowerShell array arguments: a,b,c
    if (commandName === 'remove-item' || commandName === 'ri') {
      for (const part of token.split(',')) if (part.trim()) out.push(part.trim());
      continue;
    }
    out.push(token);
  }
  return out;
}

function gitTarget(tokens) {
  // Returns { cwdOverride, subcommand, rest } for `git [-C path] sub ...`.
  let i = 1;
  let cwdOverride = null;
  while (i < tokens.length) {
    const token = String(tokens[i] || '');
    if (token === '-C' && tokens[i + 1]) { cwdOverride = tokens[i + 1]; i += 2; continue; }
    if (token.startsWith('-c') || token === '--git-dir' || token === '--work-tree') { i += 2; continue; }
    if (token.startsWith('-')) { i += 1; continue; }
    break;
  }
  return { cwdOverride, subcommand: String(tokens[i] || '').toLowerCase(), rest: tokens.slice(i + 1) };
}

function hasFlag(tokens, names) {
  const wanted = new Set(names.map(name => name.toLowerCase()));
  for (const token of tokens) {
    const value = String(token || '');
    if (wanted.has(value.toLowerCase())) return true;
    if (/^-[a-zA-Z]+$/.test(value)) {
      const chars = value.slice(1).toLowerCase().split('');
      for (const name of wanted) {
        if (name.length === 2 && name.startsWith('-') && chars.includes(name[1])) return true;
      }
    }
  }
  return false;
}

function extractSubstitutions(command) {
  const text = String(command || '');
  const out = [];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '`') {
      const end = text.indexOf('`', i + 1);
      if (end > i + 1) { out.push(text.slice(i + 1, end)); i = end; }
      continue;
    }
    if (text[i] === '$' && text[i + 1] === '(') {
      let depth = 1;
      let j = i + 2;
      let quote = '';
      for (; j < text.length && depth > 0; j += 1) {
        const ch = text[j];
        if (quote) { if (ch === quote) quote = ''; continue; }
        if (ch === '"' || ch === "'") { quote = ch; continue; }
        if (ch === '(') depth += 1;
        else if (ch === ')') depth -= 1;
      }
      if (depth === 0) {
        out.push(text.slice(i + 2, j - 1));
        i = j - 1;
      }
    }
  }
  return out;
}

function needsApproval(command, options = {}) {
  const cmd = String(command || '');
  if (!cmd.trim()) return false;
  for (const inner of extractSubstitutions(cmd)) {
    if (needsApproval(inner, options)) return true;
  }
  const roots = (Array.isArray(options.workspaceDirs) ? options.workspaceDirs : [])
    .filter(Boolean)
    .map(dir => path.resolve(String(dir)));
  if (!roots.length) return /(\brm\s+-rf\b|\bdel\s+\/|\bformat\s+[a-z]:|\bshutdown\b|\breboot\b|remove-item\b.*-recurse|\bgit\s+push\b|\bgit\s+reset\s+--hard\b|\bgit\s+clean\s+-[a-z]*f)/i.test(cmd);
  let currentCwd = options.cwd ? path.resolve(String(options.cwd)) : roots[0];
  let cwdKnown = true;
  const segments = splitSegments(cmd);
  for (const rawTokens of segments) {
    let tokens = rawTokens.slice();
    while (tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) tokens.shift();
    while (tokens.length && ['sudo', 'env', 'command', 'builtin', 'nohup'].includes(baseCommand(tokens[0]))) {
      tokens.shift();
      while (tokens.length && String(tokens[0]).startsWith('-')) tokens.shift();
    }
    if (!tokens.length) continue;
    const cmdName = baseCommand(tokens[0]);
    const rest = tokens.slice(1);

    if (cmdName === 'cd' || cmdName === 'chdir' || cmdName === 'pushd' || cmdName === 'set-location') {
      const target = rest.find(token => !String(token).startsWith('-')) || '';
      if (!target) {
        currentCwd = os.homedir();
        cwdKnown = insideAny(roots, currentCwd);
      } else if (target === '-') {
        // Unknown previous directory; stay conservative only for later commands.
        cwdKnown = false;
      } else {
        const resolved = resolveTarget(target, cwdKnown ? currentCwd : null);
        if (resolved.path) { currentCwd = resolved.path; cwdKnown = true; }
        else { currentCwd = currentCwd || roots[0]; cwdKnown = false; }
      }
      continue;
    }

    const globalSensitive = new Set([
      'shutdown', 'reboot', 'halt', 'poweroff',
      'diskpart', 'format', 'mkfs', 'mkfs.ext4', 'mkfs.xfs', 'mkfs.ntfs', 'mkfs.vfat',
      'format-volume', 'clear-disk', 'initialize-disk',
    ]);
    if (globalSensitive.has(cmdName)) return true;

    if (cmdName === 'git') {
      const git = gitTarget(tokens);
      if (git.subcommand === 'push') return true;
      let gitCwd = currentCwd;
      let known = cwdKnown;
      if (git.cwdOverride) {
        const resolved = resolveTarget(git.cwdOverride, cwdKnown ? currentCwd : null);
        if (resolved.path) { gitCwd = resolved.path; known = true; } else known = false;
      }
      const destructive = (git.subcommand === 'reset' && hasFlag(git.rest, ['--hard']))
        || (git.subcommand === 'clean' && (hasFlag(git.rest, ['--force']) || hasFlag(git.rest, ['-f'])));
      if (destructive && (!known || !insideAny(roots, gitCwd))) return true;
      continue;
    }

    const removeCommands = new Set(['rm', 'rmdir', 'rd', 'del', 'erase', 'remove-item', 'ri', 'unlink']);
    const findDelete = cmdName === 'find' && hasFlag(rest, ['-delete']);
    if (!removeCommands.has(cmdName) && !findDelete) continue;

    let targets;
    if (cmdName === 'find') {
      targets = rest.filter(token => !String(token).startsWith('-') && !['!', '(' , ')'].includes(token)).slice(0, 1);
    } else {
      targets = commandPaths(tokens, 1, cmdName);
    }
    if (!targets.length) continue;
    for (const target of targets) {
      const resolved = resolveTarget(target, cwdKnown ? currentCwd : null);
      if (resolved.unknown) return true;
      if (!insideAny(roots, resolved.path)) return true;
    }
  }
  return false;
}

module.exports = { needsApproval, splitSegments, resolveTarget, isInside };
