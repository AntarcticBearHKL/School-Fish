'use strict';

// Async per-Block work summary. A Block becomes terminal immediately; this
// background job then summarizes the Block's LOCAL transcript with the fixed
// summary Skill belonging to the Agent that produced it, stores summary +
// output token count on the Block, and updates the work index.
const store = require('../store');
const events = require('./events');
const model = require('../model');
const workIndex = require('../work-index');
const { summarySkillIdFor } = require('../agent-defaults');
const agentScope = require('../agent-scope');
const { localTranscriptText, estimateTokens } = require('../local-transcript');

const TERMINAL = new Set(['done', 'error', 'cancelled']);
const MAX_SUMMARY_TRANSCRIPT_CHARS = 30000;
const SUMMARY_HEAD_CHARS = 10000;
const generations = new Map();

// Very long work loops can produce a transcript far beyond the summary model's
// context. Keep the task input + early work at the head and the latest work at
// the tail so the summary request stays within the model window.
function clipTranscriptForSummary(transcript) {
  const raw = String(transcript || '');
  if (raw.length <= MAX_SUMMARY_TRANSCRIPT_CHARS) return raw;
  const tailChars = MAX_SUMMARY_TRANSCRIPT_CHARS - SUMMARY_HEAD_CHARS;
  const omitted = raw.length - SUMMARY_HEAD_CHARS - tailChars;
  return [
    raw.slice(0, SUMMARY_HEAD_CHARS),
    `\n\n[... ${omitted} chars of middle transcript omitted ...]\n\n`,
    raw.slice(-tailChars),
  ].join('');
}

function nextGeneration(blockId) {
  const next = (generations.get(blockId) || 0) + 1;
  generations.set(blockId, next);
  return next;
}

function agentIdFor(block) {
  const meta = block?.inputMeta || {};
  if (meta.agentId) return agentScope.normalizeRole(meta.agentId, 'worker');
  try {
    const chain = store.getChain(block.id);
    const agent = chain.find(item => item.kind === 'agent');
    if (agent?.inputMeta?.agentId) return agentScope.normalizeRole(agent.inputMeta.agentId, 'worker');
  } catch (_) {}
  return 'worker';
}

function resolveSummarySkill(block) {
  const agentId = agentIdFor(block);
  let projectId = '';
  try {
    projectId = store.getConversationRow(block.conversationId)?.project_id || '';
  } catch (_) { projectId = ''; }
  // The project's own Agent owns a Work Summary Skill cloned from the system
  // template; fall back to the system template Skill for legacy blocks.
  const ownId = summarySkillIdFor(projectId ? agentScope.projectAgentKey(projectId, agentId) : agentId);
  const skill = store.getSkill(ownId) || store.getSkill(summarySkillIdFor(agentId)) || store.getSkill(summarySkillIdFor('worker'));
  if (!skill || !String(skill.status || 'active').includes('active')) return { agentId, skill: null };
  return { agentId, skill };
}

// Earlier knowledge of the same project (already reviewed Blocks), newest
// first. The reviewer uses it to detect temporal relations/conflicts; newer
// knowledge always wins when facts disagree.
function earlierKnowledge(projectId, blockId) {
  if (!projectId) return [];
  try {
    const { getDb } = require('../db/connection');
    return getDb().prepare(`SELECT block_id, title, summary, facts, keywords, knowledge_time, updated_at
        FROM work_index
        WHERE project_id = ? AND block_id != ? AND reviewed = 1 AND TRIM(COALESCE(summary, '')) != ''
        ORDER BY knowledge_time DESC, updated_at DESC LIMIT 8`).all(String(projectId), String(blockId || ''));
  } catch (_) { return []; }
}

function candidateLines(candidates) {
  const list = Array.isArray(candidates) ? candidates : [];
  if (!list.length) return '(No earlier project knowledge yet)';
  const lines = [];
  for (const row of list) {
    const facts = (() => {
      try { return JSON.parse(row.facts || '[]'); } catch (_) { return []; }
    })();
    const when = Number(row.knowledge_time) ? new Date(Number(row.knowledge_time)).toISOString() : '';
    lines.push(`- blockId: ${row.block_id}${when ? ` · knowledgeTime: ${when}` : ''} · ${String(row.title || '').slice(0, 100)}`);
    if (row.summary) lines.push(`  summary: ${String(row.summary).slice(0, 700)}`);
    if (Array.isArray(facts) && facts.length) {
      lines.push(`  facts: ${facts.slice(0, 14).map(fact => String(fact).slice(0, 260)).join(' | ')}`);
    }
  }
  return lines.join('\n');
}

function buildSummaryInput(block, candidates = []) {
  const title = String(block?.inputMeta?.title || block?.input || '').split(/\r?\n/)[0].slice(0, 120);
  const transcript = clipTranscriptForSummary(localTranscriptText(block));
  return [
    title ? `# Block: ${title}` : '# Block',
    `blockId: ${block.id}`,
    '',
    '## Block Local Work Content',
    transcript || '(No work process recorded)',
    '',
    '## Existing Project Knowledge (oldest to newest; if it conflicts with facts in this Block, this Block takes precedence)',
    candidateLines(candidates),
  ].join('\n');
}

function tryJson(text) {
  try { return JSON.parse(text); } catch (_) { return null; }
}

// LLMs occasionally emit raw newlines/tabs inside JSON strings or trailing
// commas. Repair those local issues before giving up on the structured review.
function repairJsonText(text) {
  let out = '';
  let inString = false;
  let escaped = false;
  for (const ch of String(text || '')) {
    if (inString) {
      if (escaped) { out += ch; escaped = false; continue; }
      if (ch === '\\') { out += ch; escaped = true; continue; }
      if (ch === '"') { out += ch; inString = false; continue; }
      if (ch === '\n') { out += '\\n'; continue; }
      if (ch === '\r') { out += '\\r'; continue; }
      if (ch === '\t') { out += '\\t'; continue; }
      out += ch;
      continue;
    }
    if (ch === '"') { out += ch; inString = true; continue; }
    out += ch;
  }
  return out.replace(/,\s*([}\]])/g, '$1');
}

function parseJsonLoose(text) {
  const direct = tryJson(text);
  if (direct && typeof direct === 'object' && !Array.isArray(direct)) return direct;
  const repaired = tryJson(repairJsonText(text));
  if (repaired && typeof repaired === 'object' && !Array.isArray(repaired)) return repaired;
  return null;
}

// The Work Summary Skill asks for strict JSON { summary, facts, keywords }.
// Be tolerant of code fences and stray prose around the object, but a plain
// non-JSON answer is rejected so the review is retried instead of storing junk.
function parseStructuredSummary(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) throw new Error('summary model returned empty text');
  const fenced = trimmed.match(/^```[a-zA-Z0-9_-]*\s*([\s\S]*?)\s*```$/);
  const body = fenced ? fenced[1].trim() : trimmed;
  let parsed = parseJsonLoose(body);
  if (!parsed) {
    const start = body.indexOf('{');
    const end = body.lastIndexOf('}');
    parsed = start >= 0 && end > start ? parseJsonLoose(body.slice(start, end + 1)) : null;
  }
  if (!parsed) {
    throw new Error('summary model did not return a valid JSON object');
  }
  const summary = String(parsed.summary ?? '').replace(/\s+/g, ' ').trim();
  if (!summary) throw new Error('summary JSON is missing "summary"');
  const asList = value => {
    if (Array.isArray(value)) return value;
    if (typeof value === 'string') return value.split(/\r?\n/);
    return [];
  };
  const unique = list => [...new Set(list)];
  const facts = unique(asList(parsed.facts).map(item => String(item ?? '').trim()).filter(Boolean)).slice(0, 300);
  const keywords = unique(
    asList(parsed.keywords)
      .flatMap(item => String(item ?? '').split(/,/))
      .map(item => item.replace(/^#+/, '').trim().toLowerCase())
      .filter(Boolean)
  ).slice(0, 30);
  const relations = (Array.isArray(parsed.relations) ? parsed.relations : [])
    .filter(item => item && typeof item === 'object')
    .map(item => ({
      olderBlockId: String(item.olderBlockId ?? item.older_block_id ?? item.blockId ?? '').trim(),
      relation: String(item.relation ?? '').trim().toLowerCase(),
      topic: String(item.topic ?? '').trim(),
      reason: String(item.reason ?? '').trim(),
    }))
    .filter(item => item.olderBlockId && item.relation)
    .slice(0, 20);
  const agentMemory = (Array.isArray(parsed.agentMemory) ? parsed.agentMemory : (Array.isArray(parsed.agent_memory) ? parsed.agent_memory : []))
    .filter(item => item && typeof item === 'object')
    .map(item => ({
      kind: String(item.kind ?? '').trim().toLowerCase(),
      title: String(item.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 160),
      content: String(item.content ?? '').replace(/\s+/g, ' ').trim().slice(0, 1200),
    }))
    .filter(item => item.title && item.content)
    .slice(0, 8);
  return { summary, facts, keywords, relations, agentMemory };
}

async function runSummary(blockId, generation) {
  let block = store.getBlock(blockId);
  if (!block || block.kind !== 'task') return;
  if (!TERMINAL.has(block.status)) return;
  if (generations.get(blockId) !== generation) return;

  const projectId = (() => {
    try { return store.getConversationRow(block.conversationId)?.project_id || ''; } catch (_) { return ''; }
  })();
  const { agentId, skill } = resolveSummarySkill(block);
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (generations.get(blockId) !== generation) return;
    try {
      if (!skill) throw new Error('no work-summary Skill found for this Agent');
      const system = (Array.isArray(skill.content) ? skill.content.join('\n') : String(skill.content || '')).trim();
      const candidates = earlierKnowledge(projectId, blockId);
      const baseInput = buildSummaryInput(block, candidates);
      const retryHint = attempt < 2
        ? 'Your previous output was not valid JSON. Output only one compact, valid, complete JSON object with keys summary, facts, keywords, relations, agentMemory; do not output any other text. Keep fact entries concise but complete, and avoid output truncation.'
        : 'Your previous output was not valid JSON (possibly truncated). Output only one smaller, valid, complete JSON object with keys summary, facts, keywords, relations, agentMemory. Keep at most 24 facts, 12 relations and 6 agentMemory items; every string must be concise. Do not output any other text.';
      const input = attempt === 0 ? baseInput : `${baseInput}\n\n## Retry Instructions\n${retryHint}`;
      const result = await model.streamModel({
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: input },
        ],
        tools: [],
        reasoningEffort: 'low',
        task: 'chat',
        // Structured reviews (all facts + relations + agentMemory) can be
        // long; 4000 tokens occasionally truncated the JSON mid-object.
        maxTokens: 8000,
        sessionId: blockId,
      });
      const fresh = store.getBlock(blockId);
      if (!fresh || fresh.kind !== 'task' || !TERMINAL.has(fresh.status)) return;
      if (generations.get(blockId) !== generation) return;
      const rawOutput = String(result?.content || '').trim();
      const { summary, facts, keywords, relations, agentMemory } = parseStructuredSummary(rawOutput);
      const outputTokens = Number(result?.usage?.outputTokens) || 0;
      const tokens = outputTokens > 0 ? outputTokens : estimateTokens(rawOutput);
      const estimated = outputTokens <= 0;
      const updated = store.updateBlock(blockId, {
        summary,
        facts,
        keywords,
        // One successful structured review increments the Block's review count.
        reviewed: true,
        reviewCount: (Number(fresh.reviewCount) || 0) + 1,
        summaryStatus: 'ready',
        summaryTokens: tokens,
        summaryTokensEstimated: estimated,
        summaryModel: String(result?.route?.model || result?.request?.model || ''),
        summaryAgentId: agentId,
        summarySkillId: skill.id,
        summarySkillVersion: Number(skill.version) || null,
        summaryGeneratedAt: Date.now(),
        summaryError: null,
      });
      if (updated) {
        // Temporal knowledge relations (newer Block -> earlier knowledge) and
        // RSI Agent memories belong to the same successful review pass.
        try {
          if (relations.length) store.saveBlockRelations(updated.id, projectId, relations);
        } catch (error) {
          console.error('knowledge relations save failed:', error?.message || error);
        }
        try {
          const memoryAgentId = projectId ? agentScope.projectAgentKey(projectId, agentId) : agentId;
          for (const item of agentMemory) {
            store.saveAgentMemory({
              agentId: memoryAgentId,
              projectId,
              kind: item.kind,
              title: item.title,
              content: item.content,
              keywords,
              sourceBlockId: updated.id,
              sourceConversationId: updated.conversationId || '',
            });
          }
        } catch (error) {
          console.error('agent memory save failed:', error?.message || error);
        }
        events.publish({ type: 'block', block: { ...updated, process: [] } });
        try {
          workIndex.indexBlock(updated);
          events.publish({ type: 'work-index', projectId: projectId || '' });
        } catch (error) {
          console.error('work index update failed:', error?.message || error);
        }
      }
      return;
    } catch (error) {
      lastError = error;
      if (generations.get(blockId) !== generation) return;
    }
  }
  const fresh = store.getBlock(blockId);
  if (!fresh || fresh.kind !== 'task' || generations.get(blockId) !== generation) return;
  const failed = store.updateBlock(blockId, {
    summaryStatus: 'failed',
    summaryError: String(lastError?.message || lastError || 'summary failed'),
    summaryAgentId: agentId,
    summarySkillId: skill?.id || summarySkillIdFor(agentId),
  });
  if (failed) events.publish({ type: 'block', block: { ...failed, process: [] } });
}

function scheduleSummary(blockId) {
  if (!blockId) return;
  const generation = nextGeneration(blockId);
  setImmediate(() => {
    runSummary(blockId, generation).catch(error => console.error('summary job failed:', error?.message || error));
  });
}

// Deprecated/cancelled Block jobs are invalidated by bumping the generation;
// their late results are discarded and never overwrite newer work.
function invalidateSummary(blockId) {
  if (blockId) nextGeneration(blockId);
}

function recoverPending() {
  let list = [];
  try {
    list = require('../db/connection').getDb()
      .prepare("SELECT id FROM blocks WHERE kind = 'task' AND summary_status = 'pending' AND status IN ('done','error','cancelled') ORDER BY updated_at ASC LIMIT 20")
      .all();
  } catch (_) { return; }
  for (const row of list) scheduleSummary(row.id);
}

module.exports = { scheduleSummary, invalidateSummary, recoverPending };
