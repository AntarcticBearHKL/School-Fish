'use strict';

// RHSI automation: statistics conditions trigger a prompt conversation in the
// global or project-scoped RHSI list. Every trigger creates a new chain
// (conversation) that runs through the normal task/chain/requirement/Block flow.
const store = require('./store');
const engine = require('./engine');
const connection = require('./db/connection');
const rhsi = require('./rhsi');

const EVAL_INTERVAL_MS = 10000;

const METRICS = [
  { id: 'projects_total', label: 'Projects', unit: '' },
  { id: 'tasks_total', label: 'Total Tasks', unit: '' },
  { id: 'tasks_doing', label: 'Tasks In Progress', unit: '' },
  { id: 'tasks_done', label: 'Completed Tasks', unit: '' },
  { id: 'tasks_review', label: 'Tasks in Review', unit: '' },
  { id: 'tasks_today', label: 'New Tasks Today', unit: '' },
  { id: 'requirements_total', label: 'Total Requirements', unit: '' },
  { id: 'requirements_today', label: 'New Requirements Today', unit: '' },
  { id: 'blocks_total', label: 'Total Blocks', unit: '' },
  { id: 'blocks_done', label: 'Completed Blocks', unit: '' },
  { id: 'blocks_error', label: 'Failed Blocks', unit: '' },
  { id: 'blocks_running', label: 'Running Blocks', unit: '' },
  { id: 'blocks_today', label: 'New Blocks Today', unit: '' },
  { id: 'tool_calls_total', label: 'Tool Calls', unit: '' },
  { id: 'tool_failures_total', label: 'Tool Failures', unit: '' },
  { id: 'tool_failure_rate', label: 'Tool Failure Rate', unit: '%' },
  { id: 'tokens_total', label: 'Token Usage', unit: '' },
  { id: 'tokens_today', label: 'Token Usage Today', unit: '' },
];

const OPERATORS = [
  { id: '>=', label: '≥' },
  { id: '>', label: '>' },
  { id: '<=', label: '≤' },
  { id: '<', label: '<' },
  { id: '==', label: '=' },
  { id: '!=', label: '≠' },
];

const METRIC_IDS = new Set(METRICS.map(item => item.id));
const OPERATOR_IDS = new Set(OPERATORS.map(item => item.id));

let timer = null;
let evaluating = false;

function httpError(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

function metricDefs() {
  return METRICS.map(item => ({ ...item }));
}

function operatorDefs() {
  return OPERATORS.map(item => ({ ...item }));
}

function operatorSymbol(op) {
  return OPERATORS.find(item => item.id === op)?.label || op;
}

function round1(value) {
  return Math.round((Number(value) || 0) * 10) / 10;
}

function todayStart() {
  const date = new Date();
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

function formatNumber(value) {
  const num = Number(value) || 0;
  return Number.isInteger(num) ? String(num) : String(round1(num));
}

function formatShortTime(ts) {
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return '';
  const pad = n => String(n).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function computeStats() {
  const db = connection.getDb();
  const ts = Date.now();
  const dayStart = todayStart();
  const rhsiId = rhsi.getRhsiProject()?.id || rhsi.RHSI_PROJECT_ID;

  const projects = db.prepare(`
    SELECT id, name FROM projects
    WHERE id != ? AND COALESCE(kind, 'normal') != 'rhsi'
    ORDER BY sort_order ASC, created_at ASC
  `).all(rhsiId);

  const conversations = db.prepare(`
    SELECT c.id, c.project_id, c.status, c.created_at
    FROM conversations c JOIN projects p ON p.id = c.project_id
    WHERE p.id != ? AND COALESCE(p.kind, 'normal') != 'rhsi'
  `).all(rhsiId);

  const blocks = db.prepare(`
    SELECT b.id, b.conversation_id, c.project_id, b.kind, b.status, b.input_meta, b.created_at,
           b.tool_calls, b.tool_failures, b.output_tokens, b.input_hit, b.input_miss, b.reasoning_tokens
    FROM blocks b
    JOIN conversations c ON c.id = b.conversation_id
    JOIN projects p ON p.id = c.project_id
    WHERE p.id != ? AND COALESCE(p.kind, 'normal') != 'rhsi'
      AND (b.archived_at IS NULL OR b.archived_at = 0)
  `).all(rhsiId);

  const metrics = {
    projects_total: projects.length,
    tasks_total: 0,
    tasks_doing: 0,
    tasks_done: 0,
    tasks_review: 0,
    tasks_today: 0,
    requirements_total: 0,
    requirements_today: 0,
    blocks_total: 0,
    blocks_done: 0,
    blocks_error: 0,
    blocks_running: 0,
    blocks_today: 0,
    tool_calls_total: 0,
    tool_failures_total: 0,
    tool_failure_rate: 0,
    tokens_total: 0,
    tokens_today: 0,
  };

  const perProject = new Map(projects.map(project => [project.id, {
    id: project.id,
    name: project.name,
    tasks: 0,
    doing: 0,
    done: 0,
    review: 0,
    blocks: 0,
    blocksError: 0,
    toolCalls: 0,
    toolFailures: 0,
    tokens: 0,
  }]));

  for (const conv of conversations) {
    metrics.tasks_total += 1;
    if (conv.created_at >= dayStart) metrics.tasks_today += 1;
    const row = perProject.get(conv.project_id);
    if (row) row.tasks += 1;
    if (conv.status === 'doing') {
      metrics.tasks_doing += 1;
      if (row) row.doing += 1;
    } else if (conv.status === 'review') {
      metrics.tasks_review += 1;
      if (row) row.review += 1;
    } else if (conv.status === 'done') {
      metrics.tasks_done += 1;
      if (row) row.done += 1;
    }
  }

  for (const block of blocks) {
    const row = perProject.get(block.project_id);
    let meta = {};
    try { meta = JSON.parse(block.input_meta || '{}'); } catch (_) { meta = {}; }
    const isRequirement = block.kind === 'task' && meta.requirement === true;
    if (isRequirement) {
      metrics.requirements_total += 1;
      if (block.created_at >= dayStart) metrics.requirements_today += 1;
    }
    if (block.kind !== 'agent' && block.kind !== 'compact') {
      metrics.blocks_total += 1;
      if (block.created_at >= dayStart) metrics.blocks_today += 1;
      if (row) row.blocks += 1;
    }
    if (block.kind === 'task') {
      if (block.status === 'done') metrics.blocks_done += 1;
      if (block.status === 'error') {
        metrics.blocks_error += 1;
        if (row) row.blocksError += 1;
      }
      if (['running', 'waiting', 'queued'].includes(block.status)) metrics.blocks_running += 1;
    }
    const toolCalls = Number(block.tool_calls) || 0;
    const toolFailures = Number(block.tool_failures) || 0;
    metrics.tool_calls_total += toolCalls;
    metrics.tool_failures_total += toolFailures;
    if (row) {
      row.toolCalls += toolCalls;
      row.toolFailures += toolFailures;
    }
    const tokens = (Number(block.input_hit) || 0) + (Number(block.input_miss) || 0)
      + (Number(block.output_tokens) || 0) + (Number(block.reasoning_tokens) || 0);
    metrics.tokens_total += tokens;
    if (row) row.tokens += tokens;
    if (block.created_at >= dayStart) metrics.tokens_today += tokens;
  }

  metrics.tool_failure_rate = metrics.tool_calls_total > 0
    ? round1((metrics.tool_failures_total / metrics.tool_calls_total) * 100)
    : 0;

  let runsToday = 0;
  let runsTotal = 0;
  try {
    runsToday = Number(db.prepare('SELECT COUNT(*) AS n FROM automation_runs WHERE created_at >= ?').get(dayStart).n) || 0;
    runsTotal = Number(db.prepare('SELECT COUNT(*) AS n FROM automation_runs').get().n) || 0;
  } catch (_) {}

  return {
    generatedAt: ts,
    todayStart: dayStart,
    metrics,
    projects: [...perProject.values()],
    runs: { today: runsToday, total: runsTotal },
  };
}

function conditionMet(value, operator, threshold) {
  const left = Number(value) || 0;
  const right = Number(threshold) || 0;
  if (operator === '>=') return left >= right;
  if (operator === '>') return left > right;
  if (operator === '<=') return left <= right;
  if (operator === '<') return left < right;
  if (operator === '==') return left === right;
  if (operator === '!=') return left !== right;
  return false;
}

function normalizePayload(input, current = null) {
  const src = input && typeof input === 'object' ? input : {};
  const name = String(src.name ?? current?.name ?? '').trim().slice(0, 80);
  if (!name) throw httpError('Please enter an automation name');
  const metric = String(src.metric ?? current?.metric ?? 'blocks_error');
  if (!METRIC_IDS.has(metric)) throw httpError('Unknown metric');
  const operator = String(src.operator ?? current?.operator ?? '>=');
  if (!OPERATOR_IDS.has(operator)) throw httpError('Unknown comparison operator');
  const threshold = Number(src.threshold ?? current?.threshold ?? 0);
  if (!Number.isFinite(threshold)) throw httpError('Threshold must be a number');
  const prompt = String(src.prompt ?? current?.prompt ?? '').trim();
  if (!prompt) throw httpError('Please enter a prompt');
  let scope = String(src.scope ?? current?.scope ?? 'global').trim() || 'global';
  if (scope !== 'global') {
    const project = store.getProject(scope);
    if (!project || project.kind === 'rhsi') throw httpError('Target output project does not exist');
  }
  const cooldownMinutes = Math.max(0, Math.min(10080, Math.round(Number(src.cooldownMinutes ?? current?.cooldownMinutes ?? 30) || 0)));
  const enabled = src.enabled !== undefined ? !!src.enabled : (current ? current.enabled : true);
  return { name, metric, operator, threshold, prompt, scope, cooldownMinutes, enabled };
}

function createAutomation(input) {
  const data = normalizePayload(input, null);
  const automation = store.createAutomation(data);
  engine.publish({ type: 'automations' });
  return automation;
}

function updateAutomation(id, patch) {
  const current = store.getAutomation(id);
  if (!current) throw httpError('automation not found', 404);
  const data = normalizePayload({ ...current, ...(patch || {}) }, current);
  const automation = store.updateAutomation(id, data);
  engine.publish({ type: 'automations' });
  return automation;
}

function deleteAutomation(id) {
  const current = store.getAutomation(id);
  if (!current) throw httpError('automation not found', 404);
  store.deleteAutomation(id);
  engine.publish({ type: 'automations' });
  return true;
}

function buildPrompt(auto, metrics, value) {
  const metric = METRICS.find(item => item.id === auto.metric);
  const label = metric?.label || auto.metric;
  const unit = metric?.unit || '';
  const footer = [
    `[Auto Trigger] ${auto.name}`,
    `Condition: ${label} ${operatorSymbol(auto.operator)} ${formatNumber(auto.threshold)}${unit} (current ${formatNumber(value)}${unit})`,
    `Stats: Tasks ${metrics.tasks_total} (in progress ${metrics.tasks_doing} / review ${metrics.tasks_review}) · Requirements ${metrics.requirements_total} · Blocks ${metrics.blocks_total} (failed ${metrics.blocks_error} / running ${metrics.blocks_running}) · Tool calls ${metrics.tool_calls_total} (failed ${metrics.tool_failures_total}, ${metrics.tool_failure_rate}%) · Tokens ${metrics.tokens_total}`,
  ].join('\n');
  return `${String(auto.prompt || '').trim()}\n\n---\n${footer}`;
}

function resolveScope(scope) {
  const raw = String(scope || 'global').trim() || 'global';
  if (raw === 'global') return 'global';
  const project = store.getProject(raw);
  if (!project || project.kind === 'rhsi') return 'global';
  return raw;
}

function triggerAutomation(auto, options = {}) {
  const stats = options.stats || computeStats();
  const metricValue = options.value !== undefined ? Number(options.value) : Number(stats.metrics[auto.metric] || 0);
  const reason = options.reason || 'condition';
  const rhsiProject = rhsi.ensureRhsiProject();
  const scope = resolveScope(auto.scope);
  const ts = Date.now();
  const title = `Automation · ${auto.name} · ${formatShortTime(ts)}`;
  const prompt = buildPrompt(auto, stats.metrics, metricValue);
  const firstLine = String(auto.prompt || '').split(/\r?\n/).map(line => line.trim()).find(Boolean) || '';
  const question = (firstLine || `Automation · ${auto.name}`).slice(0, 100);
  const meta = {
    source: 'automation',
    automationId: auto.id,
    automationName: auto.name,
    scope,
    reason,
    triggeredAt: ts,
    condition: { metric: auto.metric, operator: auto.operator, threshold: auto.threshold, value: metricValue },
    snapshot: { ...stats.metrics },
  };
  let conversation = null;
  try {
    conversation = store.createConversation(rhsiProject.id, title, {
      status: 'doing',
      requirementInput: prompt,
      rhsiScope: scope,
      rhsiMeta: meta,
    });
    const result = engine.createRequirement(rhsiProject.id, conversation.id, prompt, {
      inputMeta: { question, automation: meta },
      sender: { kind: 'system', name: 'RHSI' },
    });
    const updated = store.recordAutomationTrigger(auto.id, ts);
    const run = store.createAutomationRun({
      automationId: auto.id,
      automationName: auto.name,
      scope,
      metric: auto.metric,
      operator: auto.operator,
      threshold: auto.threshold,
      metricValue,
      snapshot: stats.metrics,
      conversationId: conversation.id,
      blockId: result.block?.id || '',
      status: 'triggered',
      createdAt: ts,
    });
    engine.publish({ type: 'automations' });
    engine.publish({ type: 'projects', projects: store.listProjects() });
    return { run, automation: updated, conversation: result.conversation, block: result.block };
  } catch (error) {
    try {
      store.createAutomationRun({
        automationId: auto.id,
        automationName: auto.name,
        scope,
        metric: auto.metric,
        operator: auto.operator,
        threshold: auto.threshold,
        metricValue,
        snapshot: stats.metrics,
        conversationId: conversation?.id || '',
        status: 'error',
        error: String(error?.message || error),
        createdAt: ts,
      });
      engine.publish({ type: 'automations' });
    } catch (_) {}
    throw error;
  }
}

async function evaluate() {
  if (evaluating) return [];
  evaluating = true;
  try {
    const automations = store.listAutomations().filter(auto => auto.enabled);
    if (!automations.length) return [];
    const stats = computeStats();
    const nowTs = Date.now();
    const triggered = [];
    for (const auto of automations) {
      const value = Number(stats.metrics[auto.metric] || 0);
      if (!conditionMet(value, auto.operator, auto.threshold)) continue;
      const cooldownMs = Math.max(0, Number(auto.cooldownMinutes) || 0) * 60000;
      if (cooldownMs > 0 && auto.lastTriggeredAt && nowTs - auto.lastTriggeredAt < cooldownMs) continue;
      try {
        const result = triggerAutomation(auto, { stats, value, reason: 'condition' });
        triggered.push({ automationId: auto.id, run: result.run });
      } catch (error) {
        console.error(`automation trigger failed (${auto.name}):`, error?.message || error);
      }
    }
    return triggered;
  } finally {
    evaluating = false;
  }
}

function runAutomationNow(id) {
  const auto = store.getAutomation(id);
  if (!auto) throw httpError('automation not found', 404);
  return triggerAutomation(auto, { reason: 'manual' });
}

function init() {
  if (timer) clearInterval(timer);
  timer = setInterval(() => {
    evaluate().catch(error => console.error('automation evaluate failed:', error?.message || error));
  }, EVAL_INTERVAL_MS);
  if (timer.unref) timer.unref();
}

module.exports = {
  EVAL_INTERVAL_MS,
  METRICS,
  OPERATORS,
  metricDefs,
  operatorDefs,
  computeStats,
  conditionMet,
  createAutomation,
  updateAutomation,
  deleteAutomation,
  triggerAutomation,
  runAutomationNow,
  evaluate,
  init,
};
