'use strict';

/*
 * English display metadata for the built-in tool catalog.
 * Tool names, descriptions, and parameter descriptions are all English; the
 * canonical descriptions live in definitions.js and tool modules.
 */

(function (root) {
const TOOL_I18N = {};

const PARAM_I18N = {
  action: 'Action type',
  awaitPromise: 'Await the Promise returned by eval (default true)',
  blockId: 'Block ID',
  button: 'Mouse button (default left)',
  category: 'Category',
  channel: 'Browser to launch (default chrome)',
  commands: 'Shell commands to execute in parallel',
  clear: 'Clear recorded console/network entries or the input first',
  clickCount: 'Click count, 1-3 (default 1)',
  content: 'Content',
  count: 'Count',
  cursor: 'Pagination cursor (default 0)',
  data: 'Legacy structured value',
  delta: 'Wheel delta; positive scrolls up, negative scrolls down (default 120)',
  duration_ms: 'Drag duration in milliseconds (default 350)',
  expression: 'JavaScript expression',
  filter: 'Only keep network requests whose URL contains this text',
  format: 'Format',
  fullPage: 'Capture the full scrollable page',
  headless: 'Launch headless (default false)',
  height: 'Window height',
  id: 'ID',
  include_archived: 'Include archived Blocks (default true)',
  key: 'Key or key name',
  level: 'Console level filter',
  limit: 'Maximum number of items',
  maxChars: 'Maximum characters returned',
  max_results: 'Number of results to return (1-8)',
  mode: 'Mode',
  modifiers: 'Modifier keys, e.g. ["ctrl","shift"]',
  newWindow: 'Open in a new window instead of a new tab',
  note: 'Short note',
  pid: 'Process ID',
  port: 'Port or remote debugging port',
  profile: 'Chrome profile directory or name',
  quality: 'JPEG quality 1-100 (default 82)',
  query: 'Query text',
  path: 'File path',
  offset: 'Line number to start reading from (1-indexed)',
  limit: 'Maximum number of lines to read',
  edits: 'One or more targeted replacements',
  oldText: 'Exact text to replace',
  newText: 'Replacement text',
  paths: 'Paths to delete (relative to the workspace or absolute paths inside it)',
  question: 'A single question or multi-line question text',
  questions: 'Questions to ask',
  scope: 'Search scope: project (current project) or all (all projects)',
  selector: 'CSS selector',
  state: 'Selector state (default visible)',
  submit: 'Press Enter after typing',
  summary: 'One-line summary',
  tabId: 'Tab id, id prefix, URL fragment, or title fragment',
  tags: 'Search tags',
  target: 'Target',
  text: 'Text',
  timeout: 'Timeout in seconds',
  timeoutMs: 'Timeout in milliseconds',
  timeoutSeconds: 'Timeout in seconds',
  timeout_seconds: 'Timeout in seconds',
  to_x: 'Drag end X',
  to_y: 'Drag end Y',
  url: 'URL',
  value: 'Legacy plain-text value',
  waitFor: 'What to wait for',
  waitForLoad: 'Wait for page load to complete after open (default true)',
  waitMs: 'Milliseconds to wait after click, type, or press',
  width: 'Window width',
  workdir: 'Working directory',
  x: 'X coordinate',
  y: 'Y coordinate',
};

const TYPE_I18N = {
  string: 'string',
  number: 'number',
  integer: 'integer',
  boolean: 'boolean',
  object: 'object',
  array: 'array',
  null: 'null',
};

function toolDisplayName(name) {
  return String(name || '');
}

function toolDisplayDescription(name, fallback = '') {
  return (
    TOOL_I18N[String(name || '')]?.description ||
    String(fallback || '')
  );
}

function toolParamDescription(name, paramName) {
  const key = String(name || '');
  return (
    TOOL_I18N[key]?.params?.[paramName] ||
    PARAM_I18N[paramName] ||
    ''
  );
}

function toolTypeLabel(type) {
  return TYPE_I18N[String(type || '')] || String(type || '');
}

const api = {
  TOOL_I18N,
  PARAM_I18N,
  toolDisplayName,
  toolDisplayDescription,
  toolParamDescription,
  toolTypeLabel,
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = api;
}
if (root) {
  Object.assign(root, api);
}
})(typeof window !== 'undefined' ? window : null);
