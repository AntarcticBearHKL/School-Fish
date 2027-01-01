'use strict';

const { getDb, now, newId } = require('./connection');

const SCHEMA_VERSION = 66;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  directories TEXT NOT NULL DEFAULT '[]',
  env TEXT NOT NULL DEFAULT '[]',
  main_branch TEXT NOT NULL DEFAULT '',
  verify_command TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'normal',
  sort_order INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'done',
  requirement_input TEXT NOT NULL DEFAULT '',
  rhsi_scope TEXT NOT NULL DEFAULT '',
  rhsi_meta TEXT NOT NULL DEFAULT '{}',
  chain_limit INTEGER NOT NULL DEFAULT 3,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS blocks (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  parent_block_id TEXT REFERENCES blocks(id),
  kind TEXT NOT NULL DEFAULT 'task',
  compact_skills TEXT NOT NULL DEFAULT '[]',
  compacted_into TEXT,
  seq INTEGER NOT NULL,
  skills TEXT NOT NULL DEFAULT '[]',
  tools TEXT NOT NULL DEFAULT '[]',
  input TEXT NOT NULL,
  input_meta TEXT NOT NULL DEFAULT '{}',
  sender TEXT NOT NULL DEFAULT '{}',
  process TEXT NOT NULL DEFAULT '[]',
  result TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  summary_status TEXT NOT NULL DEFAULT '',
  summary_tokens INTEGER NOT NULL DEFAULT 0,
  summary_tokens_estimated INTEGER NOT NULL DEFAULT 0,
  summary_model TEXT NOT NULL DEFAULT '',
  summary_agent_id TEXT NOT NULL DEFAULT '',
  summary_skill_id TEXT NOT NULL DEFAULT '',
  summary_skill_version INTEGER,
  summary_generated_at INTEGER,
  summary_error TEXT,
  summary_facts TEXT NOT NULL DEFAULT '[]',
  summary_keywords TEXT NOT NULL DEFAULT '[]',
  reviewed INTEGER NOT NULL DEFAULT 0,
  review_count INTEGER NOT NULL DEFAULT 0,
  archived_at INTEGER,
  archive_group_id TEXT,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','waiting','done','error','cancelled')),
  pending TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  ended_at INTEGER,
  updated_at INTEGER NOT NULL,
  rounds INTEGER NOT NULL DEFAULT 0,
  input_hit INTEGER NOT NULL DEFAULT 0,
  input_miss INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  model_duration_ms INTEGER NOT NULL DEFAULT 0,
  output_duration_ms INTEGER NOT NULL DEFAULT 0,
  tool_duration_ms INTEGER NOT NULL DEFAULT 0,
  first_token_ms_sum INTEGER NOT NULL DEFAULT 0,
  first_token_rounds INTEGER NOT NULL DEFAULT 0,
  tool_calls INTEGER NOT NULL DEFAULT 0,
  tool_failures INTEGER NOT NULL DEFAULT 0,
  context_tokens INTEGER NOT NULL DEFAULT 0,
  UNIQUE(conversation_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_blocks_parent ON blocks(parent_block_id);
CREATE INDEX IF NOT EXISTS idx_blocks_status ON blocks(status);
CREATE INDEX IF NOT EXISTS idx_blocks_conversation_seq ON blocks(conversation_id, seq);
CREATE INDEX IF NOT EXISTS idx_blocks_conversation_kind_seq ON blocks(conversation_id, kind, seq);
CREATE INDEX IF NOT EXISTS idx_blocks_conversation_status ON blocks(conversation_id, status);
CREATE INDEX IF NOT EXISTS idx_blocks_kind_parent ON blocks(kind, parent_block_id, conversation_id);

CREATE TABLE IF NOT EXISTS calls (
  id TEXT PRIMARY KEY,
  block_id TEXT NOT NULL REFERENCES blocks(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  phase TEXT NOT NULL DEFAULT 'work',
  status TEXT NOT NULL DEFAULT 'running',
  model TEXT,
  provider TEXT,
  route TEXT,
  request BLOB,
  response_meta TEXT,
  usage TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  cache_hit_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0,
  first_token_ms INTEGER,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  error TEXT,
  UNIQUE(block_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_calls_block ON calls(block_id, seq);

CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL DEFAULT 'approval',
  project_id TEXT NOT NULL DEFAULT '',
  project_name TEXT NOT NULL DEFAULT '',
  conversation_id TEXT NOT NULL DEFAULT '',
  conversation_title TEXT NOT NULL DEFAULT '',
  block_id TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  tool TEXT NOT NULL DEFAULT '',
  decision TEXT NOT NULL DEFAULT '',
  timeout INTEGER NOT NULL DEFAULT 0,
  command TEXT NOT NULL DEFAULT '',
  args TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notifications_created ON notifications(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notifications_type ON notifications(type, created_at DESC);

CREATE TABLE IF NOT EXISTS skills (
  id TEXT PRIMARY KEY,
  latest_version INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  owner_agent_id TEXT,
  is_required INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS skill_versions (
  skill_id TEXT NOT NULL REFERENCES skills(id) ON DELETE RESTRICT,
  version INTEGER NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  note TEXT,
  PRIMARY KEY (skill_id, version)
);

CREATE TABLE IF NOT EXISTS work_index (
  block_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL DEFAULT '',
  conversation_id TEXT NOT NULL DEFAULT '',
  parent_block_id TEXT,
  agent_id TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  summary_tokens INTEGER NOT NULL DEFAULT 0,
  facts TEXT NOT NULL DEFAULT '[]',
  keywords TEXT NOT NULL DEFAULT '[]',
  reviewed INTEGER NOT NULL DEFAULT 0,
  review_count INTEGER NOT NULL DEFAULT 0,
  knowledge_time INTEGER NOT NULL DEFAULT 0,
  embedding BLOB,
  embedding_model TEXT NOT NULL DEFAULT '',
  embedding_dim INTEGER NOT NULL DEFAULT 0,
  result_excerpt TEXT NOT NULL DEFAULT '',
  worktree_id TEXT NOT NULL DEFAULT '',
  branch TEXT NOT NULL DEFAULT '',
  block_status TEXT NOT NULL DEFAULT '',
  archived_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0,
  ref_count_total INTEGER NOT NULL DEFAULT 0,
  ref_count_recent INTEGER NOT NULL DEFAULT 0,
  last_referenced_at INTEGER,
  payload_bytes INTEGER NOT NULL DEFAULT 0,
  storage_tier TEXT NOT NULL DEFAULT 'hot'
);
CREATE INDEX IF NOT EXISTS idx_work_index_project ON work_index(project_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_work_index_conversation ON work_index(conversation_id);

CREATE TABLE IF NOT EXISTS work_references (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  target_block_id TEXT NOT NULL,
  source_block_id TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT '',
  weight REAL NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_work_refs_target ON work_references(target_block_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_work_refs_source ON work_references(source_block_id);

CREATE TABLE IF NOT EXISTS block_asks (
  id TEXT PRIMARY KEY,
  block_id TEXT NOT NULL REFERENCES blocks(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL DEFAULT '',
  prompt TEXT NOT NULL DEFAULT '',
  questions TEXT NOT NULL DEFAULT '[]',
  output TEXT NOT NULL DEFAULT '',
  error TEXT,
  model TEXT NOT NULL DEFAULT '',
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  custom_prompt INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_block_asks_block ON block_asks(block_id, created_at DESC);

CREATE TABLE IF NOT EXISTS knowledge_relations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL DEFAULT '',
  newer_block_id TEXT NOT NULL,
  older_block_id TEXT NOT NULL,
  relation TEXT NOT NULL DEFAULT 'extends',
  topic TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  UNIQUE(newer_block_id, older_block_id, relation)
);
CREATE INDEX IF NOT EXISTS idx_knowledge_rel_newer ON knowledge_relations(newer_block_id);
CREATE INDEX IF NOT EXISTS idx_knowledge_rel_older ON knowledge_relations(older_block_id);
CREATE INDEX IF NOT EXISTS idx_knowledge_rel_project ON knowledge_relations(project_id, created_at DESC);

CREATE TABLE IF NOT EXISTS agent_memories (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL DEFAULT '',
  agent_id TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'problem_solving',
  title TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL DEFAULT '',
  keywords TEXT NOT NULL DEFAULT '[]',
  source_block_id TEXT NOT NULL DEFAULT '',
  source_conversation_id TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_memories_agent ON agent_memories(agent_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS raw_requirements (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL DEFAULT '',
  source_block_id TEXT NOT NULL DEFAULT '',
  input TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  completion_note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  processed_at INTEGER,
  completed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_raw_requirements_project ON raw_requirements(project_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_raw_requirements_conversation ON raw_requirements(conversation_id, status);

CREATE TABLE IF NOT EXISTS goals (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL DEFAULT '',
  raw_requirement_id TEXT NOT NULL DEFAULT '',
  parent_goal_id TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open',
  priority INTEGER NOT NULL DEFAULT 0,
  progress INTEGER NOT NULL DEFAULT 0,
  progress_note TEXT NOT NULL DEFAULT '',
  depends_on TEXT NOT NULL DEFAULT '[]',
  source_block_id TEXT NOT NULL DEFAULT '',
  test_bundle_id TEXT NOT NULL DEFAULT '',
  test_bundle_workspace_id TEXT NOT NULL DEFAULT '',
  design INTEGER NOT NULL DEFAULT 0,
  claimed_by_chain_id TEXT NOT NULL DEFAULT '',
  claimed_by_conversation_id TEXT NOT NULL DEFAULT '',
  claimed_by_block_id TEXT NOT NULL DEFAULT '',
  claimed_at INTEGER,
  lease_expires_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_goals_project ON goals(project_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_goals_conversation ON goals(conversation_id, status);

CREATE TABLE IF NOT EXISTS goal_tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  goal_id TEXT NOT NULL DEFAULT '',
  block_id TEXT NOT NULL REFERENCES blocks(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL DEFAULT '',
  project_id TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  order_index INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(goal_id, block_id)
);
CREATE INDEX IF NOT EXISTS idx_goal_tasks_goal ON goal_tasks(goal_id);
CREATE INDEX IF NOT EXISTS idx_goal_tasks_block ON goal_tasks(block_id);

CREATE TABLE IF NOT EXISTS main_chain_requests (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL DEFAULT '',
  workspace_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  request_type TEXT NOT NULL DEFAULT 'merge_chain',
  status TEXT NOT NULL DEFAULT 'pending',
  source_id TEXT NOT NULL DEFAULT '',
  source_branch TEXT NOT NULL DEFAULT '',
  source_head TEXT NOT NULL DEFAULT '',
  target_branch TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  payload TEXT NOT NULL DEFAULT '{}',
  task_block_id TEXT NOT NULL DEFAULT '',
  error TEXT NOT NULL DEFAULT '',
  result TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  started_at INTEGER,
  ended_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_main_chain_requests_workspace ON main_chain_requests(workspace_id, status, created_at);

CREATE TABLE IF NOT EXISTS requirement_merges (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  requirement_id TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending',
  stage TEXT NOT NULL DEFAULT 'queued',
  error TEXT NOT NULL DEFAULT '',
  main_request_id TEXT NOT NULL DEFAULT '',
  started_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_requirement_merges_project ON requirement_merges(project_id, created_at DESC);

CREATE TABLE IF NOT EXISTS requirement_merge_workspaces (
  id TEXT PRIMARY KEY,
  merge_id TEXT NOT NULL REFERENCES requirement_merges(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL DEFAULT '',
  requirement_id TEXT NOT NULL DEFAULT '',
  workspace_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending',
  branches TEXT NOT NULL DEFAULT '[]',
  chain_ids TEXT NOT NULL DEFAULT '[]',
  request_id TEXT NOT NULL DEFAULT '',
  task_block_id TEXT NOT NULL DEFAULT '',
  error TEXT NOT NULL DEFAULT '',
  sync_request_id TEXT NOT NULL DEFAULT '',
  sync_task_block_id TEXT NOT NULL DEFAULT '',
  sync_status TEXT NOT NULL DEFAULT '',
  sync_error TEXT NOT NULL DEFAULT '',
  claimed_at INTEGER,
  started_at INTEGER,
  completed_at INTEGER,
  synced_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(merge_id, workspace_id)
);
CREATE INDEX IF NOT EXISTS idx_req_merge_ws_project_status ON requirement_merge_workspaces(project_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_req_merge_ws_workspace_status ON requirement_merge_workspaces(workspace_id, status, created_at);

CREATE TABLE IF NOT EXISTS requirement_reports (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL DEFAULT '',
  conversation_id TEXT NOT NULL DEFAULT '',
  requirement_id TEXT NOT NULL DEFAULT '',
  block_id TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_requirement_reports_project ON requirement_reports(project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_requirement_reports_requirement ON requirement_reports(requirement_id, created_at DESC);

CREATE TABLE IF NOT EXISTS board_items (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL DEFAULT '',
  block_id TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'note',
  data TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_board_items_project ON board_items(project_id, created_at ASC);

CREATE TABLE IF NOT EXISTS designs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL DEFAULT '',
  raw_requirement_id TEXT NOT NULL DEFAULT '',
  goal_id TEXT NOT NULL DEFAULT '',
  chain_id TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  spec TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open',
  latest_version INTEGER NOT NULL DEFAULT 0,
  approved_version INTEGER,
  created_by_block_id TEXT NOT NULL DEFAULT '',
  approved_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_designs_project ON designs(project_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_designs_goal ON designs(goal_id);
CREATE INDEX IF NOT EXISTS idx_designs_requirement ON designs(raw_requirement_id);

CREATE TABLE IF NOT EXISTS design_versions (
  id TEXT PRIMARY KEY,
  design_id TEXT NOT NULL REFERENCES designs(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  html TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  node_id TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  UNIQUE(design_id, version)
);
CREATE INDEX IF NOT EXISTS idx_design_versions_design ON design_versions(design_id, version DESC);

CREATE TABLE IF NOT EXISTS design_comments (
  id TEXT PRIMARY KEY,
  design_id TEXT NOT NULL REFERENCES designs(id) ON DELETE CASCADE,
  version INTEGER NOT NULL DEFAULT 0,
  node_id TEXT NOT NULL DEFAULT '',
  author TEXT NOT NULL DEFAULT 'user',
  kind TEXT NOT NULL DEFAULT 'comment',
  body TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_design_comments_design ON design_comments(design_id, created_at ASC);

CREATE TABLE IF NOT EXISTS design_reviews (
  id TEXT PRIMARY KEY,
  design_id TEXT NOT NULL REFERENCES designs(id) ON DELETE CASCADE,
  version INTEGER NOT NULL DEFAULT 0,
  node_id TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL DEFAULT 'feedback',
  instruction TEXT NOT NULL DEFAULT '',
  annotations TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_design_reviews_design ON design_reviews(design_id, created_at ASC);

CREATE TABLE IF NOT EXISTS design_nodes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  design_id TEXT NOT NULL REFERENCES designs(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  UNIQUE(design_id, node_id, role, version)
);
CREATE INDEX IF NOT EXISTS idx_design_nodes_design ON design_nodes(design_id, created_at ASC);

CREATE TABLE IF NOT EXISTS automations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  scope TEXT NOT NULL DEFAULT 'global',
  metric TEXT NOT NULL DEFAULT 'blocks_error',
  operator TEXT NOT NULL DEFAULT '>=',
  threshold REAL NOT NULL DEFAULT 1,
  prompt TEXT NOT NULL DEFAULT '',
  cooldown_minutes INTEGER NOT NULL DEFAULT 30,
  last_triggered_at INTEGER,
  trigger_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS automation_runs (
  id TEXT PRIMARY KEY,
  automation_id TEXT NOT NULL DEFAULT '',
  automation_name TEXT NOT NULL DEFAULT '',
  scope TEXT NOT NULL DEFAULT 'global',
  metric TEXT NOT NULL DEFAULT '',
  operator TEXT NOT NULL DEFAULT '',
  threshold REAL NOT NULL DEFAULT 0,
  metric_value REAL NOT NULL DEFAULT 0,
  snapshot TEXT NOT NULL DEFAULT '{}',
  conversation_id TEXT NOT NULL DEFAULT '',
  block_id TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'triggered',
  error TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_automation_runs_created ON automation_runs(created_at DESC);

CREATE TABLE IF NOT EXISTS sandbox_chains (
  chain_id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL DEFAULT '',
  project_id TEXT NOT NULL DEFAULT '',
  network_mode TEXT NOT NULL DEFAULT 'internet',
  readonly_paths TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sandbox_events (
  id TEXT PRIMARY KEY,
  ts INTEGER NOT NULL,
  chain_id TEXT NOT NULL DEFAULT '',
  conversation_id TEXT NOT NULL DEFAULT '',
  project_id TEXT NOT NULL DEFAULT '',
  block_id TEXT NOT NULL DEFAULT '',
  type TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'info',
  source TEXT NOT NULL DEFAULT 'host',
  data TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_sandbox_events_chain ON sandbox_events(chain_id, ts DESC);
CREATE INDEX IF NOT EXISTS idx_sandbox_events_ts ON sandbox_events(ts DESC);
`;

function ensureSchema() {
  const db = getDb();
  const version = Number(db.prepare('PRAGMA user_version').get().user_version) || 0;
  if (version > SCHEMA_VERSION) throw new Error(`unsupported database version ${version}`);
  if (version < SCHEMA_VERSION) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(SCHEMA);
      if (version < 2) {
        const columns = db.prepare('PRAGMA table_info(blocks)').all().map(col => col.name);
        if (!columns.includes('kind')) db.exec("ALTER TABLE blocks ADD COLUMN kind TEXT NOT NULL DEFAULT 'task'");
      }
      if (version < 4) {
        // v4: skill content is an ordered string list stored as JSON text.
        // Convert legacy plain-text snapshots in place so old blocks keep
        // resolving their pinned skill versions.
        const { parseSkillContent, serializeSkillItems, hashSkillItems } = require('./skills');
        const rows = db.prepare('SELECT skill_id, version, content FROM skill_versions').all();
        for (const row of rows) {
          const items = parseSkillContent(row.content);
          const serialized = serializeSkillItems(items);
          if (row.content !== serialized) {
            db.prepare('UPDATE skill_versions SET content = ?, content_hash = ? WHERE skill_id = ? AND version = ?').run(
              serialized, hashSkillItems(items), row.skill_id, row.version
            );
          }
        }
      }
      if (version < 5) {
        // v5: requirement lifecycle columns.
        const convCols = db.prepare('PRAGMA table_info(conversations)').all().map(col => col.name);
        if (!convCols.includes('status')) db.exec("ALTER TABLE conversations ADD COLUMN status TEXT NOT NULL DEFAULT 'done'");
        if (!convCols.includes('requirement_input')) db.exec("ALTER TABLE conversations ADD COLUMN requirement_input TEXT NOT NULL DEFAULT ''");
        const convRows = db.prepare('SELECT id FROM conversations').all();
        for (const convRow of convRows) {
          const first = db.prepare("SELECT input FROM blocks WHERE conversation_id = ? AND kind != 'root' AND TRIM(input) != '' ORDER BY seq ASC LIMIT 1").get(convRow.id);
          const active = db.prepare("SELECT 1 AS x FROM blocks WHERE conversation_id = ? AND kind != 'root' AND status IN ('queued','running','waiting') LIMIT 1").get(convRow.id);
          db.prepare('UPDATE conversations SET requirement_input = ?, status = ? WHERE id = ?').run(
            first?.input || '', active?.x ? 'doing' : 'done', convRow.id
          );
        }
      }
      if (version < 6) {
        // v6: project environment variables live on the project itself.
        const { normalizeEnv, mergeDefaultEnv } = require('../env');
        const projectCols = db.prepare('PRAGMA table_info(projects)').all().map(col => col.name);
        if (!projectCols.includes('env')) db.exec("ALTER TABLE projects ADD COLUMN env TEXT NOT NULL DEFAULT '[]'");
        const projectRows = db.prepare('SELECT id, name, directories, env FROM projects').all();
        for (const row of projectRows) {
          let currentEnv = [];
          try { currentEnv = normalizeEnv(JSON.parse(row.env || '[]')); } catch (_) { currentEnv = []; }
          let directories = [];
          try { directories = JSON.parse(row.directories || '[]'); } catch (_) { directories = []; }
          const merged = mergeDefaultEnv(normalizeEnv(currentEnv), { name: row.name, directories });
          db.prepare('UPDATE projects SET env = ? WHERE id = ?').run(JSON.stringify(merged), row.id);
        }
      }
      if (version < 7) {
        // v7: compression nodes stored as normal Block rows with prompt-only
        // compact skill rows; compressed-away source blocks stay in the same
        // table, linked to their compact node via compacted_into and hidden
        // from the active conversation block list.
        const blockCols = db.prepare('PRAGMA table_info(blocks)').all().map(col => col.name);
        if (!blockCols.includes('compact_skills')) db.exec("ALTER TABLE blocks ADD COLUMN compact_skills TEXT NOT NULL DEFAULT '[]'");
        if (!blockCols.includes('compacted_into')) db.exec('ALTER TABLE blocks ADD COLUMN compacted_into TEXT');
      }
      if (version > 0 && version < 8) {
        // v8 was the temporary two-root split (interaction/work chains); kept
        // only so old databases can pass through it before v10 collapses back
        // to one context root per conversation.
        const convCols = db.prepare('PRAGMA table_info(conversations)').all().map(col => col.name);
        if (!convCols.includes('interaction_root_id')) db.exec('ALTER TABLE conversations ADD COLUMN interaction_root_id TEXT');
        if (!convCols.includes('work_root_id')) db.exec('ALTER TABLE conversations ADD COLUMN work_root_id TEXT');
        db.exec('DROP INDEX IF EXISTS idx_one_root_per_conversation');
        const convRows = db.prepare('SELECT id, interaction_root_id, work_root_id FROM conversations').all();
        for (const row of convRows) {
          const roots = db.prepare("SELECT * FROM blocks WHERE conversation_id = ? AND parent_block_id IS NULL AND kind = 'root' ORDER BY seq ASC").all(row.id);
          if (!roots.length) continue;
          const chainOf = block => {
            try {
              const meta = JSON.parse(block.input_meta || '{}');
              return String(meta?.chain || '');
            } catch (_) { return ''; }
          };
          let interaction = roots.find(block => block.id === row.interaction_root_id)
            || roots.find(block => chainOf(block) === 'interaction')
            || roots.find(block => chainOf(block) !== 'work')
            || roots[0];
          let work = roots.find(block => block.id === row.work_root_id)
            || roots.find(block => block.id !== interaction.id && chainOf(block) === 'work')
            || roots.find(block => block.id !== interaction.id);
          try {
            const meta = JSON.parse(interaction.input_meta || '{}');
            if (meta.chain !== 'interaction') {
              meta.chain = 'interaction';
              db.prepare('UPDATE blocks SET input_meta = ? WHERE id = ?').run(JSON.stringify(meta), interaction.id);
            }
          } catch (_) {}
          if (!work) {
            const seq = Number(db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM blocks WHERE conversation_id = ?').get(row.id).n) || 1;
            const wid = newId('blk');
            const ts = now();
            db.prepare(`
              INSERT INTO blocks (id, conversation_id, parent_block_id, kind, seq, skills, tools, input, input_meta, sender, process, result, status, created_at, started_at, ended_at, updated_at)
              VALUES (?, ?, NULL, 'root', ?, ?, '[]', '', ?, '{"kind":"system","name":"系统"}', '[]', '', 'done', ?, ?, ?, ?)
            `).run(wid, row.id, seq, interaction.skills || '[]', JSON.stringify({ chain: 'work' }), ts, ts, ts, ts);
            work = { id: wid };
          }
          db.prepare('UPDATE conversations SET interaction_root_id = ?, work_root_id = ? WHERE id = ?').run(interaction.id, work.id, row.id);
        }
      }
      if (version > 0 && version < 9) {
        // v9 was the work/check era: add the historical check columns and call
        // phases for old databases. Fresh databases use the current schema
        // directly; v14 removes the check columns again.
        const blockCols = db.prepare('PRAGMA table_info(blocks)').all().map(col => col.name);
        const addBlockCol = (name, ddl) => {
          if (!blockCols.includes(name)) db.exec(`ALTER TABLE blocks ADD COLUMN ${ddl}`);
        };
        addBlockCol('check_skills', "check_skills TEXT NOT NULL DEFAULT '[]'");
        addBlockCol('phase', "phase TEXT NOT NULL DEFAULT 'work'");
        addBlockCol('check_status', "check_status TEXT NOT NULL DEFAULT 'none'");
        addBlockCol('check_result', "check_result TEXT NOT NULL DEFAULT ''");
        addBlockCol('check_process', "check_process TEXT NOT NULL DEFAULT '[]'");
        const callCols = db.prepare('PRAGMA table_info(calls)').all().map(col => col.name);
        if (!callCols.includes('phase')) db.exec("ALTER TABLE calls ADD COLUMN phase TEXT NOT NULL DEFAULT 'work'");
      }
      if (version > 0 && version < 10) {
        // v10: one conversation = one chain starting at a single context root.
        // Collapse old interaction/work roots: keep the interaction root (or
        // the first root), reparent its children to it, delete extra roots,
        // clean old chain tags, then store conversations.root_block_id.
        const convCols = db.prepare('PRAGMA table_info(conversations)').all().map(col => col.name);
        const hasInteraction = convCols.includes('interaction_root_id');
        const hasWork = convCols.includes('work_root_id');
        const rootAssignments = [];
        if (hasInteraction || hasWork) {
          const rows = db.prepare('SELECT * FROM conversations').all();
          for (const row of rows) {
            const roots = db.prepare("SELECT * FROM blocks WHERE conversation_id = ? AND parent_block_id IS NULL AND kind = 'root' ORDER BY seq ASC").all(row.id);
            const preferredId = (hasInteraction && row.interaction_root_id) || (hasWork && row.work_root_id) || '';
            const keep = roots.find(block => block.id === preferredId) || roots[0] || null;
            if (keep) {
              for (const other of roots) {
                if (other.id === keep.id) continue;
                db.prepare('UPDATE blocks SET parent_block_id = ? WHERE parent_block_id = ?').run(keep.id, other.id);
                db.prepare('DELETE FROM blocks WHERE id = ?').run(other.id);
              }
              rootAssignments.push([row.id, keep.id]);
            } else {
              rootAssignments.push([row.id, null]);
            }
            const blocks = db.prepare('SELECT id, input_meta FROM blocks WHERE conversation_id = ?').all(row.id);
            for (const item of blocks) {
              let meta;
              try { meta = JSON.parse(item.input_meta || '{}'); } catch (_) { continue; }
              if (!meta || typeof meta !== 'object') continue;
              let changed = false;
              if (Object.prototype.hasOwnProperty.call(meta, 'chain')) { delete meta.chain; changed = true; }
              if (Object.prototype.hasOwnProperty.call(meta, 'workRootId')) { delete meta.workRootId; changed = true; }
              if (changed) db.prepare('UPDATE blocks SET input_meta = ? WHERE id = ?').run(JSON.stringify(meta), item.id);
            }
          }
        }
        if (hasInteraction) {
          db.exec('ALTER TABLE conversations RENAME COLUMN interaction_root_id TO root_block_id');
        } else if (!convCols.includes('root_block_id')) {
          db.exec('ALTER TABLE conversations ADD COLUMN root_block_id TEXT');
        }
        if (hasWork) db.exec('ALTER TABLE conversations DROP COLUMN work_root_id');
        for (const [conversationId, rootId] of rootAssignments) {
          if (rootId) db.prepare('UPDATE conversations SET root_block_id = ? WHERE id = ?').run(rootId, conversationId);
        }
      }
      if (version > 0 && version < 11) {
        // v11: no special context/root node at all. A task (conversation) is an
        // empty data structure until content Blocks are added; top-level task
        // Blocks (parent_block_id IS NULL) start their own chains. Remove old
        // prompt-only root Blocks and the conversation root pointer.
        const rootRows = db.prepare("SELECT id FROM blocks WHERE kind = 'root'").all();
        for (const row of rootRows) {
          db.prepare('UPDATE blocks SET parent_block_id = NULL WHERE parent_block_id = ?').run(row.id);
          db.prepare('DELETE FROM blocks WHERE id = ?').run(row.id);
        }
        const convCols = db.prepare('PRAGMA table_info(conversations)').all().map(col => col.name);
        if (convCols.includes('root_block_id')) db.exec('ALTER TABLE conversations DROP COLUMN root_block_id');
      }
      if (version > 0 && version < 12) {
        // v12: current context length = latest completed work call's full
        // prompt + response tokens (not the cumulative sum of every round).
        const blockCols = db.prepare('PRAGMA table_info(blocks)').all().map(col => col.name);
        if (!blockCols.includes('context_tokens')) {
          db.exec('ALTER TABLE blocks ADD COLUMN context_tokens INTEGER NOT NULL DEFAULT 0');
        }
        db.exec(`
          UPDATE blocks SET context_tokens = COALESCE((
            SELECT input_tokens + output_tokens FROM calls
            WHERE calls.block_id = blocks.id
              AND calls.phase = 'work'
              AND calls.status = 'ok'
              AND (calls.input_tokens > 0 OR calls.output_tokens > 0)
            ORDER BY calls.seq DESC LIMIT 1
          ), 0)
        `);
      }
      if (version > 0 && version < 13) {
        // v13: all task nodes are plain top-level workers. Remove workflow
        // orchestration state and merge source links.
        db.exec('DROP TABLE IF EXISTS workflows');
        const blockCols = db.prepare('PRAGMA table_info(blocks)').all().map(col => col.name);
        if (blockCols.includes('merge_of')) db.exec('ALTER TABLE blocks DROP COLUMN merge_of');
      }
      if (version > 0 && version < 14) {
        // v14: checks are gone; every task Block is a plain worker that ends
        // with its own result. Drop the check/orchestration columns, stale check
        // call rows and orchestration links from legacy Blocks.
        db.exec("DELETE FROM calls WHERE phase = 'check'");
        const blockCols = db.prepare('PRAGMA table_info(blocks)').all().map(col => col.name);
        for (const col of ['check_skills', 'phase', 'check_status', 'check_result', 'check_process']) {
          if (blockCols.includes(col)) db.exec(`ALTER TABLE blocks DROP COLUMN ${col}`);
        }
        const LEGACY_META_KEYS = [
          'role', 'lineageId', 'originGoal', 'goalKind', 'goalParentId',
          'nextGoalBlockId', 'nextGoalKind', 'mergeBlockId', 'mergedFromBlockId',
          'mergeOf', 'orchestrationApplied', 'goal',
        ];
        const metaRows = db.prepare('SELECT id, input_meta FROM blocks').all();
        for (const row of metaRows) {
          let meta;
          try { meta = JSON.parse(row.input_meta || '{}'); } catch (_) { continue; }
          if (!meta || typeof meta !== 'object') continue;
          let changed = false;
          for (const key of LEGACY_META_KEYS) {
            if (Object.prototype.hasOwnProperty.call(meta, key)) {
              delete meta[key];
              changed = true;
            }
          }
          if (changed) db.prepare('UPDATE blocks SET input_meta = ? WHERE id = ?').run(JSON.stringify(meta), row.id);
        }
      }
      if (version > 0 && version < 15) {
        // v15: split work time into first-token latency, model output text time
        // and tool call time; duration is their exact sum.
        const blockCols = db.prepare('PRAGMA table_info(blocks)').all().map(col => col.name);
        if (!blockCols.includes('output_duration_ms')) {
          db.exec('ALTER TABLE blocks ADD COLUMN output_duration_ms INTEGER NOT NULL DEFAULT 0');
        }
        db.exec('UPDATE blocks SET first_token_ms_sum = MAX(0, MIN(first_token_ms_sum, model_duration_ms))');
        db.exec('UPDATE blocks SET output_duration_ms = MAX(0, model_duration_ms - first_token_ms_sum), duration_ms = model_duration_ms + tool_duration_ms');
      }
      if (version > 0 && version < 16) {
        // v16: skills are split into system skills (owner_agent_id NULL) and
        // per-agent skills (owner_agent_id = agent id). Remove every legacy
        // agent role skill except the worker skill, and rename 工作者 -> worker
        // in the worker skill content.
        const { parseSkillContent, hashSkillItems } = require('./skills');
        const skillCols = db.prepare('PRAGMA table_info(skills)').all().map(col => col.name);
        if (!skillCols.includes('owner_agent_id')) db.exec('ALTER TABLE skills ADD COLUMN owner_agent_id TEXT');
        db.prepare("UPDATE skills SET owner_agent_id = 'worker' WHERE id = 'agent.worker'").run();
        const legacySkillRows = db.prepare("SELECT id FROM skills WHERE id LIKE 'agent.%' AND id != 'agent.worker'").all();
        for (const row of legacySkillRows) {
          db.prepare('DELETE FROM skill_versions WHERE skill_id = ?').run(row.id);
          db.prepare('DELETE FROM skills WHERE id = ?').run(row.id);
        }
        const workerVersions = db.prepare("SELECT skill_id, version, name, description, content FROM skill_versions WHERE skill_id = 'agent.worker'").all();
        const updateVersion = db.prepare('UPDATE skill_versions SET name = ?, description = ?, content = ?, content_hash = ? WHERE skill_id = ? AND version = ?');
        for (const row of workerVersions) {
          const name = String(row.name || '').replace(/工作者/g, 'worker');
          const content = String(row.content || '').replace(/的工作者/g, '的 worker').replace(/工作者/g, 'worker');
          if (name !== row.name || content !== row.content) {
            updateVersion.run(name, row.description || '', content, hashSkillItems(parseSkillContent(content)), row.skill_id, row.version);
          }
        }
      }
      if (version > 0 && version < 17) {
        // v17: the worker display name is capitalized to Worker in the agent
        // skill (name + prompt text).
        const { parseSkillContent, hashSkillItems } = require('./skills');
        const workerVersions = db.prepare("SELECT skill_id, version, name, description, content FROM skill_versions WHERE skill_id = 'agent.worker'").all();
        const updateVersion = db.prepare('UPDATE skill_versions SET name = ?, description = ?, content = ?, content_hash = ? WHERE skill_id = ? AND version = ?');
        for (const row of workerVersions) {
          const name = String(row.name || '').replace(/\bworker\b/g, 'Worker');
          const content = String(row.content || '').replace(/\bworker\b/g, 'Worker');
          if (name !== row.name || content !== row.content) {
            updateVersion.run(name, row.description || '', content, hashSkillItems(parseSkillContent(content)), row.skill_id, row.version);
          }
        }
      }
      if (version > 0 && version < 18) {
        // v18: all skills become agent-level; old system skills are deleted and
        // every agent owns three mandatory prompts (system / env / agent).
        // Every conversation gets an Agent root block: existing top-level
        // blocks are reparented under it and updated to carry the mandatory
        // skill rows as individual entries in block.skills.
        const { serializeSkillItems, hashSkillItems } = require('./skills');
        const { WORKER_REQUIRED_SKILLS, WORKER_REQUIRED_SKILL_IDS, WORKER_TOOLS } = require('../agent-defaults');
        const skillCols = db.prepare('PRAGMA table_info(skills)').all().map(col => col.name);
        if (!skillCols.includes('is_required')) db.exec('ALTER TABLE skills ADD COLUMN is_required INTEGER NOT NULL DEFAULT 0');
        for (const id of ['system.base', 'env.context', 'project.baseline']) {
          db.prepare('DELETE FROM skill_versions WHERE skill_id = ?').run(id);
          db.prepare('DELETE FROM skills WHERE id = ?').run(id);
        }
        db.prepare("UPDATE skills SET owner_agent_id = 'worker' WHERE owner_agent_id IS NULL OR owner_agent_id = ''").run();
        db.exec('UPDATE skills SET is_required = 0');
        const ts = now();
        for (const def of WORKER_REQUIRED_SKILLS) {
          const existing = db.prepare('SELECT * FROM skills WHERE id = ?').get(def.id);
          if (!existing) {
            db.prepare("INSERT INTO skills (id, latest_version, status, owner_agent_id, is_required, created_at, updated_at) VALUES (?, 1, 'active', 'worker', 1, ?, ?)").run(def.id, ts, ts);
            db.prepare('INSERT INTO skill_versions (skill_id, version, name, description, content, content_hash, created_at, note) VALUES (?, 1, ?, ?, ?, ?, ?, ?)').run(
              def.id, def.name, def.description || '', serializeSkillItems(def.content), hashSkillItems(def.content), ts, 'built-in seed'
            );
            continue;
          }
          const latest = db.prepare('SELECT * FROM skill_versions WHERE skill_id = ? AND version = ?').get(def.id, existing.latest_version);
          if (!latest) {
            db.prepare('INSERT INTO skill_versions (skill_id, version, name, description, content, content_hash, created_at, note) VALUES (?, 1, ?, ?, ?, ?, ?, ?)').run(
              def.id, def.name, def.description || '', serializeSkillItems(def.content), hashSkillItems(def.content), ts, 'built-in seed'
            );
            db.prepare("UPDATE skills SET latest_version = 1, owner_agent_id = 'worker', is_required = 1, status = 'active', updated_at = ? WHERE id = ?").run(ts, def.id);
            continue;
          }
          if (latest.name !== def.name) {
            db.prepare('UPDATE skill_versions SET name = ?, description = ? WHERE skill_id = ? AND version = ?').run(def.name, latest.description || def.description || '', def.id, latest.version);
          }
          db.prepare("UPDATE skills SET owner_agent_id = 'worker', is_required = 1, status = 'active', updated_at = ? WHERE id = ?").run(ts, def.id);
        }
        const requiredRefs = WORKER_REQUIRED_SKILL_IDS.map(id => {
          const row = db.prepare('SELECT id, latest_version FROM skills WHERE id = ?').get(id);
          return { id: row.id, version: row.latest_version };
        });
        const requiredIds = new Set(WORKER_REQUIRED_SKILL_IDS);
        const extraRows = db.prepare("SELECT id, latest_version FROM skills WHERE owner_agent_id = 'worker' AND status = 'active' AND is_required = 0 ORDER BY id ASC").all();
        const agentSkillRefs = [...requiredRefs, ...extraRows.map(row => ({ id: row.id, version: row.latest_version }))];
        const toolsJson = JSON.stringify(WORKER_TOOLS);
        const convRows = db.prepare('SELECT id, created_at, updated_at FROM conversations ORDER BY created_at ASC').all();
        const selectAgent = db.prepare("SELECT id FROM blocks WHERE conversation_id = ? AND kind = 'agent' ORDER BY seq ASC LIMIT 1");
        const bumpSeq = db.prepare('UPDATE blocks SET seq = seq + 10000 WHERE conversation_id = ?');
        const dropSeq = db.prepare('UPDATE blocks SET seq = seq - 9999 WHERE conversation_id = ? AND id != ?');
        const insertAgent = db.prepare(`INSERT INTO blocks (id, conversation_id, parent_block_id, kind, compact_skills, seq, skills, tools, input, input_meta, sender, process, result, status, pending, error, created_at, started_at, ended_at, updated_at)
          VALUES (?, ?, NULL, 'agent', '[]', 1, ?, ?, '', ?, ?, '[]', '', 'done', NULL, NULL, ?, ?, ?, ?)`);
        const reparentTop = db.prepare('UPDATE blocks SET parent_block_id = ? WHERE conversation_id = ? AND id != ? AND parent_block_id IS NULL');
        const listBlockRows = db.prepare('SELECT id, kind, skills FROM blocks WHERE conversation_id = ? AND id != ?');
        const updateBlockSkills = db.prepare('UPDATE blocks SET skills = ? WHERE id = ?');
        for (const conv of convRows) {
          let agentId = selectAgent.get(conv.id)?.id || null;
          if (!agentId) {
            agentId = newId('blk');
            bumpSeq.run(conv.id);
            const meta = JSON.stringify({ agentId: 'worker', agentName: 'Worker' });
            const sender = JSON.stringify({ kind: 'agent', name: 'Worker' });
            const createdAt = Number(conv.created_at) || ts;
            insertAgent.run(agentId, conv.id, JSON.stringify(agentSkillRefs), toolsJson, meta, sender, createdAt, ts, ts, ts);
            dropSeq.run(conv.id, agentId);
          } else {
            db.prepare("UPDATE blocks SET skills = ?, tools = ?, status = 'done' WHERE id = ?").run(JSON.stringify(agentSkillRefs), toolsJson, agentId);
          }
          reparentTop.run(agentId, conv.id, agentId);
          for (const block of listBlockRows.all(conv.id, agentId)) {
            if (block.kind === 'compact') continue;
            let existing = [];
            try { existing = JSON.parse(block.skills || '[]'); } catch (_) { existing = []; }
            if (!Array.isArray(existing)) existing = [];
            const byId = new Map(existing.filter(ref => ref && ref.id).map(ref => [ref.id, ref]));
            const merged = requiredRefs.map(ref => byId.get(ref.id) || ref);
            const seen = new Set(merged.map(ref => ref.id));
            for (const ref of existing) {
              if (!ref || !ref.id || seen.has(ref.id) || requiredIds.has(ref.id)) continue;
              seen.add(ref.id);
              merged.push(ref);
            }
            updateBlockSkills.run(JSON.stringify(merged), block.id);
          }
        }
      }
      if (version < 19) {
        // v19: project-level fixed main branch + verify command.
        const projectCols = db.prepare('PRAGMA table_info(projects)').all().map(col => col.name);
        if (!projectCols.includes('main_branch')) db.exec("ALTER TABLE projects ADD COLUMN main_branch TEXT NOT NULL DEFAULT ''");
        if (!projectCols.includes('verify_command')) db.exec("ALTER TABLE projects ADD COLUMN verify_command TEXT NOT NULL DEFAULT ''");
      }
      if (version > 0 && version < 20) {
        // v20: parallel summary loop removed. Drop its call rows and block columns.
        db.exec("DELETE FROM calls WHERE phase = 'summary'");
        const blockCols = db.prepare('PRAGMA table_info(blocks)').all().map(col => col.name);
        for (const col of ['summary', 'summary_status', 'summary_process']) {
          if (blockCols.includes(col)) db.exec(`ALTER TABLE blocks DROP COLUMN ${col}`);
        }
      }
      if (version > 0 && version < 21) {
        // v21: the engine no longer injects hidden WORK_RULES / REPORT_FORMAT_RULE
        // text. Append those rules to the Worker Agent prompt as a new visible,
        // editable skill version instead.
        const { serializeSkillItems, parseSkillContent, hashSkillItems } = require('./skills');
        const { WORKER_AGENT_PROMPT_APPEND } = require('../agent-defaults');
        const skillRow = db.prepare('SELECT * FROM skills WHERE id = ?').get('agent.worker');
        const latest = skillRow
          ? db.prepare('SELECT * FROM skill_versions WHERE skill_id = ? AND version = ?').get('agent.worker', skillRow.latest_version)
          : null;
        if (latest) {
          const items = parseSkillContent(latest.content);
          const marker = '每个新节点创建时已自动分配独立的 worktree 与分支；不要重复检查、创建或修复 worktree。';
          if (!items.some(item => String(item).includes(marker))) {
            const nextItems = [...items, ...WORKER_AGENT_PROMPT_APPEND];
            const nextVersion = Number(latest.version) + 1;
            const ts = now();
            db.prepare('INSERT INTO skill_versions (skill_id, version, name, description, content, content_hash, created_at, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
              'agent.worker', nextVersion, latest.name || 'Agent提示词', 'Worker 的职责、执行约定与输出格式',
              serializeSkillItems(nextItems), hashSkillItems(nextItems), ts, 'move hidden work rules into Agent prompt'
            );
            db.prepare('UPDATE skills SET latest_version = ?, updated_at = ? WHERE id = ?').run(nextVersion, ts, 'agent.worker');
          }
        }
      }
      if (version > 0 && version < 22) {
        // v22: per-Block async work summary, work index / references, and
        // canvas archive metadata.
        const blockCols = db.prepare('PRAGMA table_info(blocks)').all().map(col => col.name);
        const addCol = (name, ddl) => {
          if (!blockCols.includes(name)) db.exec(`ALTER TABLE blocks ADD COLUMN ${ddl}`);
          blockCols.push(name);
        };
        addCol('summary', "summary TEXT NOT NULL DEFAULT ''");
        addCol('summary_status', "summary_status TEXT NOT NULL DEFAULT ''");
        addCol('summary_tokens', 'summary_tokens INTEGER NOT NULL DEFAULT 0');
        addCol('summary_tokens_estimated', 'summary_tokens_estimated INTEGER NOT NULL DEFAULT 0');
        addCol('summary_model', "summary_model TEXT NOT NULL DEFAULT ''");
        addCol('summary_agent_id', "summary_agent_id TEXT NOT NULL DEFAULT ''");
        addCol('summary_skill_id', "summary_skill_id TEXT NOT NULL DEFAULT ''");
        addCol('summary_skill_version', 'summary_skill_version INTEGER');
        addCol('summary_generated_at', 'summary_generated_at INTEGER');
        addCol('summary_error', 'summary_error TEXT');
        addCol('archived_at', 'archived_at INTEGER');
        addCol('archive_group_id', 'archive_group_id TEXT');
        db.exec(`CREATE TABLE IF NOT EXISTS work_index (
          block_id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL DEFAULT '',
          conversation_id TEXT NOT NULL DEFAULT '',
          parent_block_id TEXT,
          agent_id TEXT NOT NULL DEFAULT '',
          title TEXT NOT NULL DEFAULT '',
          summary TEXT NOT NULL DEFAULT '',
          summary_tokens INTEGER NOT NULL DEFAULT 0,
          embedding BLOB,
          embedding_model TEXT NOT NULL DEFAULT '',
          embedding_dim INTEGER NOT NULL DEFAULT 0,
          result_excerpt TEXT NOT NULL DEFAULT '',
          worktree_id TEXT NOT NULL DEFAULT '',
          branch TEXT NOT NULL DEFAULT '',
          block_status TEXT NOT NULL DEFAULT '',
          archived_at INTEGER,
          created_at INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL DEFAULT 0,
          ref_count_total INTEGER NOT NULL DEFAULT 0,
          ref_count_recent INTEGER NOT NULL DEFAULT 0,
          last_referenced_at INTEGER,
          payload_bytes INTEGER NOT NULL DEFAULT 0,
          storage_tier TEXT NOT NULL DEFAULT 'hot'
        )`);
        db.exec('CREATE INDEX IF NOT EXISTS idx_work_index_project ON work_index(project_id, updated_at DESC)');
        db.exec('CREATE INDEX IF NOT EXISTS idx_work_index_conversation ON work_index(conversation_id)');
        db.exec(`CREATE TABLE IF NOT EXISTS work_references (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          target_block_id TEXT NOT NULL,
          source_block_id TEXT NOT NULL DEFAULT '',
          kind TEXT NOT NULL DEFAULT '',
          weight REAL NOT NULL DEFAULT 1,
          created_at INTEGER NOT NULL
        )`);
        db.exec('CREATE INDEX IF NOT EXISTS idx_work_refs_target ON work_references(target_block_id, created_at DESC)');
        db.exec('CREATE INDEX IF NOT EXISTS idx_work_refs_source ON work_references(source_block_id)');
      }
      if (version > 0 && version < 23) {
        // v23: remove the redundant path-placeholder sentence from the
        // built-in env prompt, only when it is still the unmodified default.
        const { serializeSkillItems, hashSkillItems, parseSkillContent } = require('./skills');
        const envDef = require('../agent-defaults').WORKER_REQUIRED_SKILLS.find(skill => skill.id === 'agent.worker.env');
        const oldLine = '说明：所有相对路径均相对于当前工作目录解析；需要绝对路径时直接使用上述项目目录/工作目录，不要猜测。其他 {{KEY}} 占位符由项目环境变量填充。';
        const oldSeed = [...(envDef?.content || []), oldLine];
        const skillRow = db.prepare("SELECT latest_version FROM skills WHERE id = 'agent.worker.env'").get();
        if (envDef && skillRow) {
          const versionRow = db.prepare("SELECT * FROM skill_versions WHERE skill_id = 'agent.worker.env' AND version = ?").get(skillRow.latest_version);
          const current = versionRow ? parseSkillContent(versionRow.content) : null;
          if (Array.isArray(current) && JSON.stringify(current) === JSON.stringify(oldSeed)) {
            const serialized = serializeSkillItems(envDef.content);
            db.prepare("UPDATE skill_versions SET content = ?, content_hash = ? WHERE skill_id = 'agent.worker.env' AND version = ?")
              .run(serialized, hashSkillItems(envDef.content), skillRow.latest_version);
          }
        }
      }
      if (version > 0 && version < 24) {
        // v24: simplify the built-in system prompt (only the unmodified default
        // is upgraded; custom user edits stay untouched).
        const { serializeSkillItems, hashSkillItems, parseSkillContent } = require('./skills');
        const sysDef = require('../agent-defaults').WORKER_REQUIRED_SKILLS.find(skill => skill.id === 'agent.worker.system');
        const oldSeed = [
          '你是好多鱼（Too Many Fish）中的执行 Agent。',
          '只处理当前 Block 的任务；回答简洁、基于证据；不要编造未读取到的信息。',
          '需要时使用提供的工具，不要假装工具已经执行。',
        ];
        const skillRow = db.prepare("SELECT latest_version FROM skills WHERE id = 'agent.worker.system'").get();
        if (sysDef && skillRow) {
          const versionRow = db.prepare("SELECT * FROM skill_versions WHERE skill_id = 'agent.worker.system' AND version = ?").get(skillRow.latest_version);
          const current = versionRow ? parseSkillContent(versionRow.content) : null;
          if (Array.isArray(current) && JSON.stringify(current) === JSON.stringify(oldSeed)) {
            const serialized = serializeSkillItems(sysDef.content);
            db.prepare("UPDATE skill_versions SET content = ?, content_hash = ? WHERE skill_id = 'agent.worker.system' AND version = ?")
              .run(serialized, hashSkillItems(sysDef.content), skillRow.latest_version);
          }
        }
      }
      if (version > 0 && version < 25) {
        // v25: slim the built-in Agent prompt (only upgrade the untouched
        // previous default; custom user edits are preserved).
        const { serializeSkillItems, hashSkillItems, parseSkillContent } = require('./skills');
        const agentDef = require('../agent-defaults').WORKER_REQUIRED_SKILLS.find(skill => skill.id === 'agent.worker');
        const oldSeed = [
          '你是好多鱼（Too Many Fish）的 Worker。',
          '独立完成当前 Block 的任务：先读目录结构、README 与相关文件，再动手；需要时使用提供的工具，不要编造未读取到的信息。',
          '完成后用简洁、基于证据的 Markdown 报告说明结论、改动内容、验证结果与剩余风险。',
          '## 执行约定',
          '- 每个新节点创建时已自动分配独立的 worktree 与分支；不要重复检查、创建或修复 worktree。',
          '- 需要并行分派时直接调用 `dispatch_tasks`；调用成功后本节点立即完成。分发节点不要先修改文件、不要启动 Chrome/浏览器、不要跑测试或基准，分发前不要自行实现共享 hooks、script 槽位等脚手架。',
          '- 共享前置改动必须由更早的普通节点完成并提交；若当前节点既要准备共享代码又要分派，应只完成其中一件事，把另一半留给后续节点或子任务。',
          '- `shell` 可以执行任意命令；命令留下的整棵子进程树会在当前节点完成、失败、取消、暂停或删除时自动全部终止。`background_start` / `background_adopt` 是唯一允许在节点结束后继续存活的进程；每个项目最多同时运行 8 个后台服务，不再需要时用 `background_stop` 停止。',
          '- 工具执行超过超时时间时不会直接失败或终止进程，而是暂停并询问用户是否继续等待；继续后会一直等到工具结束，终止才会取消工具。不要依赖超时自动杀掉命令。',
          '- `chrome` 每个项目只由好多鱼（Too Many Fish）管理一个共享浏览器，`port` / `profile` 不可配置；每个节点最多同时保留 3 个标签页，节点结束时其标签页会自动关闭，没有任何活跃节点持有标签页时浏览器进程自动关闭。',
          '## 输出格式',
          '- 完成后的最终回复必须是一份结构清晰的 Markdown 报告：使用 Markdown 标题、列表、加粗以及必要的表格 / 代码块，结论先行、内容具体。',
          '- 不要输出纯文本流水账或空泛客套。',
        ];
        const skillRow = db.prepare("SELECT latest_version FROM skills WHERE id = 'agent.worker'").get();
        if (agentDef && skillRow) {
          const versionRow = db.prepare("SELECT * FROM skill_versions WHERE skill_id = 'agent.worker' AND version = ?").get(skillRow.latest_version);
          const current = versionRow ? parseSkillContent(versionRow.content) : null;
          if (Array.isArray(current) && JSON.stringify(current) === JSON.stringify(oldSeed)) {
            const serialized = serializeSkillItems(agentDef.content);
            db.prepare("UPDATE skill_versions SET content = ?, content_hash = ? WHERE skill_id = 'agent.worker' AND version = ?")
              .run(serialized, hashSkillItems(agentDef.content), skillRow.latest_version);
          }
        }
      }
      if (version > 0 && version < 26) {
        // v26: prompts live once on the Agent root block; task/group nodes no
        // longer carry copied prompt skill refs.
        db.exec("UPDATE blocks SET skills = '[]' WHERE kind IN ('task', 'group') AND skills IS NOT NULL AND skills != '[]'");
      }
      if (version > 0 && version < 27) {
        // v27: add the 编排者 (orch) Agent + its required Skills/summary Skill;
        // simplify Worker prompt; remove dispatch_tasks from non-orch tools.
        seedBuiltinSkills(db, now());
        const { serializeSkillItems, hashSkillItems, parseSkillContent } = require('./skills');
        const workerDef = require('../agent-defaults').WORKER_REQUIRED_SKILLS.find(skill => skill.id === 'agent.worker');
        const oldWorkerSeed = [
          '你是叫作Worker的Agent',
          '## 执行约定',
          '- 每个新节点创建时已自动分配独立的 worktree 与分支；不要重复检查、创建或修复 worktree。',
          '- 任何任务都需要优先考虑能不能尽可能细分任务成为彼此不影响的不同工作；思考到任何时候在任何可能下都应该把想要做的任务并行的分发下去工作，确保这样能够更加节省时间。',
          '- 共享前置改动必须由更早的普通节点完成并提交；若当前节点既要准备共享代码又要分派，应只完成其中一件事，把另一半留给后续节点或子任务。',
          '## 输出格式',
          '- 完成后的最终回复必须是一份结构清晰的 Markdown 报告：使用 Markdown 标题、列表、加粗以及必要的表格 / 代码块，结论先行、内容具体。',
          '- 不要输出纯文本流水账或空泛客套。',
        ];
        const skillRow = db.prepare("SELECT latest_version FROM skills WHERE id = 'agent.worker'").get();
        if (workerDef && skillRow) {
          const versionRow = db.prepare("SELECT * FROM skill_versions WHERE skill_id = 'agent.worker' AND version = ?").get(skillRow.latest_version);
          const current = versionRow ? parseSkillContent(versionRow.content) : null;
          if (Array.isArray(current) && JSON.stringify(current) === JSON.stringify(oldWorkerSeed)) {
            const serialized = serializeSkillItems(workerDef.content);
            db.prepare("UPDATE skill_versions SET content = ?, content_hash = ? WHERE skill_id = 'agent.worker' AND version = ?")
              .run(serialized, hashSkillItems(workerDef.content), skillRow.latest_version);
          }
        }
        const rows = db.prepare("SELECT id, kind, tools, input_meta FROM blocks WHERE kind IN ('task', 'group', 'agent')").all();
        for (const row of rows) {
          let tools = [];
          try { tools = JSON.parse(row.tools || '[]'); } catch (_) { tools = []; }
          if (!Array.isArray(tools) || !tools.includes('dispatch_tasks')) continue;
          let meta = {};
          try { meta = JSON.parse(row.input_meta || '{}'); } catch (_) {}
          if (String(meta.agentId || '') === 'orch') continue;
          const next = tools.filter(name => name !== 'dispatch_tasks');
          db.prepare('UPDATE blocks SET tools = ? WHERE id = ?').run(JSON.stringify(next), row.id);
        }
      }
      if (version > 0 && version < 28) {
        // v28: work summaries are generated in English; upgrade the untouched
        // built-in summary Skill prompt for every Agent.
        const { serializeSkillItems, hashSkillItems, parseSkillContent } = require('./skills');
        const { SUMMARY_CONTENT } = require('../agent-defaults');
        const oldSummarySeed = [
          '你是好多鱼（Too Many Fish）的 Block 工作摘要器。根据这个 Block 的任务输入、完整工作过程和最终结果，写一段供后续节点检索和继续工作使用的摘要。',
          '只输出一段高信息密度的话，不要标题、列表、代码块围栏或额外解释。长度由你根据任务复杂度自行决定，但不要堆砌过程细节。',
          '必须保留仍然有用的信息：这个 Block 的目标；实际完成了什么（改动、提交、分支与合回状态、验证结果）；关键决策及原因；相关文件路径、符号名、命令、错误原文、URL、ID 等精确标识；未解决的问题、风险和下一步。',
          '不要写与后续无关的客套话和重复背景，不要复述系统/Agent 提示词、环境说明或工具定义，不要猜测对话中没有依据的内容。',
        ];
        for (const agentId of ['worker', 'orch']) {
          const skillId = `agent.${agentId}.work-summary`;
          const skillRow = db.prepare('SELECT latest_version FROM skills WHERE id = ?').get(skillId);
          if (!skillRow) continue;
          const versionRow = db.prepare('SELECT * FROM skill_versions WHERE skill_id = ? AND version = ?').get(skillId, skillRow.latest_version);
          const current = versionRow ? parseSkillContent(versionRow.content) : null;
          if (!Array.isArray(current) || JSON.stringify(current) !== JSON.stringify(oldSummarySeed)) continue;
          db.prepare('UPDATE skill_versions SET name = ?, description = ?, content = ?, content_hash = ? WHERE skill_id = ? AND version = ?')
            .run(
              'Work Summary',
              'Asynchronously generates an English work summary after the Block finishes, for chain context and Block search',
              serializeSkillItems(SUMMARY_CONTENT),
              hashSkillItems(SUMMARY_CONTENT),
              skillId,
              skillRow.latest_version
            );
        }
      }
      if (version > 0 && version < 29) {
        // v29: Orchestrator agent uses the English name Orchestrator; its
        // prompt starts with dispatch_tasks as the first action. Existing
        // canvas roots that host Orchestrator tasks become Orchestrator too.
        const { serializeSkillItems, hashSkillItems, parseSkillContent } = require('./skills');
        const { ORCH_REQUIRED_SKILLS, ORCH_TOOLS } = require('../agent-defaults');
        const orchDef = ORCH_REQUIRED_SKILLS.find(skill => skill.id === 'agent.orch');
        const oldOrchSeed = [
          '你是叫作编排者的Agent',
          '## 执行约定',
          '- 所有新需求先由你处理。你不允许解决任何问题，只负责分析需求、拆分任务、发布并行任务和汇报结果。',
          '- 每次必须调用 `dispatch_tasks` 发布至少一个执行任务；即使是简单任务也要发布一个执行节点，不能由你自己完成。',
          '- 拆分任务时尽可能最大化并行。',
          '- 收到并行结果后负责汇总并向用户汇报；发现缺失或失败可以继续调用 `dispatch_tasks` 分派后续任务。',
          '## 输出格式',
          '- 完成后的最终回复必须是一份结构清晰的 Markdown 报告：使用 Markdown 标题、列表、加粗以及必要的表格 / 代码块，结论先行、内容具体。',
          '- 不要输出纯文本流水账或空泛客套。',
        ];
        const skillRow = db.prepare("SELECT latest_version FROM skills WHERE id = 'agent.orch'").get();
        if (orchDef && skillRow) {
          const versionRow = db.prepare("SELECT * FROM skill_versions WHERE skill_id = 'agent.orch' AND version = ?").get(skillRow.latest_version);
          const current = versionRow ? parseSkillContent(versionRow.content) : null;
          if (Array.isArray(current) && JSON.stringify(current) === JSON.stringify(oldOrchSeed)) {
            db.prepare('UPDATE skill_versions SET description = ?, content = ?, content_hash = ? WHERE skill_id = ? AND version = ?')
              .run(orchDef.description || '', serializeSkillItems(orchDef.content), hashSkillItems(orchDef.content), 'agent.orch', skillRow.latest_version);
          }
        }
        const orchSkillRefs = [];
        for (const def of ORCH_REQUIRED_SKILLS) {
          const row = db.prepare('SELECT latest_version FROM skills WHERE id = ?').get(def.id);
          if (row) orchSkillRefs.push({ id: def.id, version: row.latest_version });
        }
        const blockRows = db.prepare('SELECT id, conversation_id, kind, parent_block_id, input_meta FROM blocks').all();
        const convHasOrchTask = new Set();
        const parsedRows = blockRows.map(row => {
          let meta = {};
          try { meta = JSON.parse(row.input_meta || '{}') || {}; } catch (_) { meta = {}; }
          if (row.kind === 'task' && meta.agentId === 'orch') convHasOrchTask.add(row.conversation_id);
          return { ...row, meta };
        });
        for (const row of parsedRows) {
          const meta = { ...row.meta };
          let changed = false;
          if (meta.agentId === 'orch' && meta.agentName !== 'Orchestrator') {
            meta.agentName = 'Orchestrator';
            changed = true;
          }
          const isCanvasRoot = row.kind === 'agent' && !row.parent_block_id;
          if (isCanvasRoot && convHasOrchTask.has(row.conversation_id) && (meta.agentId === 'worker' || !meta.agentId)) {
            meta.agentId = 'orch';
            meta.agentName = 'Orchestrator';
            changed = true;
            db.prepare('UPDATE blocks SET skills = ?, tools = ? WHERE id = ?').run(
              JSON.stringify(orchSkillRefs),
              JSON.stringify(ORCH_TOOLS),
              row.id
            );
          }
          if (changed) {
            db.prepare('UPDATE blocks SET input_meta = ? WHERE id = ?').run(JSON.stringify(meta), row.id);
          }
        }
      }
      if (version > 0 && version < 30) {
        // v30: Orchestrator is not forbidden from calling any tools; remove
        // the "first action must be dispatch_tasks" prompt restriction that
        // was briefly added, keeping only the original guidance.
        const { serializeSkillItems, hashSkillItems, parseSkillContent } = require('./skills');
        const { ORCH_REQUIRED_SKILLS } = require('../agent-defaults');
        const orchDef = ORCH_REQUIRED_SKILLS.find(skill => skill.id === 'agent.orch');
        const oldRestrictedSeed = [
          '你是叫作Orchestrator的Agent',
          '## 执行约定',
          '- 你是 Orchestrator：所有新需求都先由你处理。你不允许亲自解决任何问题，只负责分析需求、拆分任务、发布并行任务和汇报结果。',
          '- 你的第一个动作必须是调用 `dispatch_tasks` 发布至少一个执行任务；在调用 `dispatch_tasks` 之前，不得调用任何其他工具，也不要自己读文件、搜索或运行命令来调查，需要了解现状时全部交给子任务。',
          '- 即使是简单任务也要发布一个执行节点，不能由你自己完成。',
          '- 拆分任务时尽可能最大化并行。',
          '- 收到并行结果后负责汇总并向用户汇报；发现缺失或失败可以继续调用 `dispatch_tasks` 分派后续任务。',
          '## 输出格式',
          '- 完成后的最终回复必须是一份结构清晰的 Markdown 报告：使用 Markdown 标题、列表、加粗以及必要的表格 / 代码块，结论先行、内容具体。',
          '- 不要输出纯文本流水账或空泛客套。',
        ];
        const skillRow = db.prepare("SELECT latest_version FROM skills WHERE id = 'agent.orch'").get();
        if (orchDef && skillRow) {
          const versionRow = db.prepare("SELECT * FROM skill_versions WHERE skill_id = 'agent.orch' AND version = ?").get(skillRow.latest_version);
          const current = versionRow ? parseSkillContent(versionRow.content) : null;
          if (Array.isArray(current) && JSON.stringify(current) === JSON.stringify(oldRestrictedSeed)) {
            db.prepare('UPDATE skill_versions SET description = ?, content = ?, content_hash = ? WHERE skill_id = ? AND version = ?')
              .run(orchDef.description || '', serializeSkillItems(orchDef.content), hashSkillItems(orchDef.content), 'agent.orch', skillRow.latest_version);
          }
        }
      }
      if (version > 0 && version < 32) {
        // v32: add workspace-confined delete_paths tool and the rule that
        // shell deletions are avoided in favor of delete_paths.
        const { serializeSkillItems, hashSkillItems, parseSkillContent } = require('./skills');
        const { WORKER_TOOLS, SYSTEM_SKILL_CONTENT } = require('../agent-defaults');
        const oldSystemSeed = [
          '你是好多鱼（Too Many Fish）的通用 Harness。',
          '只处理当前 Block 的任务；回答简洁、基于证据；不要编造未读取到的信息。',
        ];
        for (const skillId of ['agent.worker.system', 'agent.orch.system']) {
          const skillRow = db.prepare('SELECT latest_version FROM skills WHERE id = ?').get(skillId);
          if (!skillRow) continue;
          const versionRow = db.prepare('SELECT * FROM skill_versions WHERE skill_id = ? AND version = ?').get(skillId, skillRow.latest_version);
          const current = versionRow ? parseSkillContent(versionRow.content) : null;
          if (Array.isArray(current) && JSON.stringify(current) === JSON.stringify(oldSystemSeed)) {
            db.prepare('UPDATE skill_versions SET content = ?, content_hash = ? WHERE skill_id = ? AND version = ?')
              .run(serializeSkillItems(SYSTEM_SKILL_CONTENT), hashSkillItems(SYSTEM_SKILL_CONTENT), skillId, skillRow.latest_version);
          }
        }
        const rows = db.prepare("SELECT id, tools FROM blocks WHERE kind IN ('agent', 'task', 'group')").all();
        for (const row of rows) {
          let tools = [];
          try { tools = JSON.parse(row.tools || '[]'); } catch (_) { tools = []; }
          if (!Array.isArray(tools)) tools = [];
          const current = new Set(tools.map(String));
          let changed = false;
          for (const toolName of WORKER_TOOLS) {
            if (current.has(toolName)) continue;
            tools.push(toolName);
            current.add(toolName);
            changed = true;
          }
          if (changed) db.prepare('UPDATE blocks SET tools = ? WHERE id = ?').run(JSON.stringify(tools), row.id);
        }
      }
      if (version > 0 && version < 33) {
        // v33: repair the built-in system prompt if v32 wrote an empty list
        // (the exported constant was missing during that migration).
        const { serializeSkillItems, hashSkillItems, parseSkillContent } = require('./skills');
        const { SYSTEM_SKILL_CONTENT } = require('../agent-defaults');
        for (const skillId of ['agent.worker.system', 'agent.orch.system']) {
          const skillRow = db.prepare('SELECT latest_version FROM skills WHERE id = ?').get(skillId);
          if (!skillRow) continue;
          const versionRow = db.prepare('SELECT * FROM skill_versions WHERE skill_id = ? AND version = ?').get(skillId, skillRow.latest_version);
          const current = versionRow ? parseSkillContent(versionRow.content) : [];
          const oldSeed = [
            '你是好多鱼（Too Many Fish）的通用 Harness。',
            '只处理当前 Block 的任务；回答简洁、基于证据；不要编造未读取到的信息。',
          ];
          const untouchedOld = Array.isArray(current) && JSON.stringify(current) === JSON.stringify(oldSeed);
          if (!current.length || untouchedOld) {
            db.prepare('UPDATE skill_versions SET content = ?, content_hash = ? WHERE skill_id = ? AND version = ?')
              .run(serializeSkillItems(SYSTEM_SKILL_CONTENT), hashSkillItems(SYSTEM_SKILL_CONTENT), skillId, skillRow.latest_version);
          }
        }
      }
      if (version > 0 && version < 34) {
        // v34: all tools support parallel calls; add the same tool-batching
        // guidance to both Worker and Orchestrator Agent prompts.
        const { serializeSkillItems, hashSkillItems, parseSkillContent } = require('./skills');
        const { WORKER_REQUIRED_SKILLS, ORCH_REQUIRED_SKILLS } = require('../agent-defaults');
        const workerDef = WORKER_REQUIRED_SKILLS.find(skill => skill.id === 'agent.worker');
        const orchDef = ORCH_REQUIRED_SKILLS.find(skill => skill.id === 'agent.orch');
        const oldWorkerSeed = [
          '你是叫作Worker的Agent',
          '## 执行约定',
          '- 每个新节点创建时已自动分配独立的 worktree 与分支；不要重复检查、创建或修复 worktree。',
          '## 输出格式',
          '- 完成后的最终回复必须是一份结构清晰的 Markdown 报告：使用 Markdown 标题、列表、加粗以及必要的表格 / 代码块，结论先行、内容具体。',
          '- 不要输出纯文本流水账或空泛客套。',
        ];
        const oldOrchSeed = [
          '你是叫作Orchestrator的Agent',
          '## 执行约定',
          '- 你是 Orchestrator：所有新需求都先由你处理。你不允许亲自解决任何问题，只负责分析需求、拆分任务、发布并行任务和汇报结果。',
          '- 每次必须调用 `dispatch_tasks` 发布至少一个执行任务；即使是简单任务也要发布一个执行节点，不能由你自己完成。',
          '- 拆分任务时尽可能最大化并行。',
          '- 收到并行结果后负责汇总并向用户汇报；发现缺失或失败可以继续调用 `dispatch_tasks` 分派后续任务。',
          '## 输出格式',
          '- 完成后的最终回复必须是一份结构清晰的 Markdown 报告：使用 Markdown 标题、列表、加粗以及必要的表格 / 代码块，结论先行、内容具体。',
          '- 不要输出纯文本流水账或空泛客套。',
        ];
        for (const [skillId, def, oldSeed] of [['agent.worker', workerDef, oldWorkerSeed], ['agent.orch', orchDef, oldOrchSeed]]) {
          if (!def) continue;
          const skillRow = db.prepare('SELECT latest_version FROM skills WHERE id = ?').get(skillId);
          if (!skillRow) continue;
          const versionRow = db.prepare('SELECT * FROM skill_versions WHERE skill_id = ? AND version = ?').get(skillId, skillRow.latest_version);
          const current = versionRow ? parseSkillContent(versionRow.content) : null;
          if (Array.isArray(current) && JSON.stringify(current) === JSON.stringify(oldSeed)) {
            db.prepare('UPDATE skill_versions SET content = ?, content_hash = ? WHERE skill_id = ? AND version = ?')
              .run(serializeSkillItems(def.content), hashSkillItems(def.content), skillId, skillRow.latest_version);
          }
        }
      }
      if (version > 0 && version < 35) {
        // v35: add Pi-style read/edit/write tools and update both Agent prompts
        // with file-operation guidance.
        const { serializeSkillItems, hashSkillItems, parseSkillContent } = require('./skills');
        const { WORKER_TOOLS, WORKER_REQUIRED_SKILLS, ORCH_REQUIRED_SKILLS } = require('../agent-defaults');
        const workerDef = WORKER_REQUIRED_SKILLS.find(skill => skill.id === 'agent.worker');
        const orchDef = ORCH_REQUIRED_SKILLS.find(skill => skill.id === 'agent.orch');
        const oldWorkerSeed = [
          '你是叫作Worker的Agent',
          '## 执行约定',
          '- 每个新节点创建时已自动分配独立的 worktree 与分支；不要重复检查、创建或修复 worktree。',
          '## 工具调用',
          '- 所有工具都支持并行调用；请自行判断调用之间的依赖关系与冲突风险。',
          '- 彼此独立的只读、搜索、抓取或分析类调用，应尽量放在同一次回复中批量发起；有先后依赖或可能互相影响的操作保持顺序。',
          '## 输出格式',
          '- 完成后的最终回复必须是一份结构清晰的 Markdown 报告：使用 Markdown 标题、列表、加粗以及必要的表格 / 代码块，结论先行、内容具体。',
          '- 不要输出纯文本流水账或空泛客套。',
        ];
        const oldOrchSeed = [
          '你是叫作Orchestrator的Agent',
          '## 执行约定',
          '- 你是 Orchestrator：所有新需求都先由你处理。你不允许亲自解决任何问题，只负责分析需求、拆分任务、发布并行任务和汇报结果。',
          '- 每次必须调用 `dispatch_tasks` 发布至少一个执行任务；即使是简单任务也要发布一个执行节点，不能由你自己完成。',
          '- 拆分任务时尽可能最大化并行。',
          '- 收到并行结果后负责汇总并向用户汇报；发现缺失或失败可以继续调用 `dispatch_tasks` 分派后续任务。',
          '## 工具调用',
          '- 所有工具都支持并行调用；请自行判断调用之间的依赖关系与冲突风险。',
          '- 彼此独立的只读、搜索、抓取或分析类调用，应尽量放在同一次回复中批量发起；有先后依赖或可能互相影响的操作保持顺序。',
          '## 输出格式',
          '- 完成后的最终回复必须是一份结构清晰的 Markdown 报告：使用 Markdown 标题、列表、加粗以及必要的表格 / 代码块，结论先行、内容具体。',
          '- 不要输出纯文本流水账或空泛客套。',
        ];
        for (const [skillId, def, oldSeed] of [['agent.worker', workerDef, oldWorkerSeed], ['agent.orch', orchDef, oldOrchSeed]]) {
          if (!def) continue;
          const skillRow = db.prepare('SELECT latest_version FROM skills WHERE id = ?').get(skillId);
          if (!skillRow) continue;
          const versionRow = db.prepare('SELECT * FROM skill_versions WHERE skill_id = ? AND version = ?').get(skillId, skillRow.latest_version);
          const current = versionRow ? parseSkillContent(versionRow.content) : null;
          if (Array.isArray(current) && JSON.stringify(current) === JSON.stringify(oldSeed)) {
            db.prepare('UPDATE skill_versions SET content = ?, content_hash = ? WHERE skill_id = ? AND version = ?')
              .run(serializeSkillItems(def.content), hashSkillItems(def.content), skillId, skillRow.latest_version);
          }
        }
        const rows = db.prepare("SELECT id, tools FROM blocks WHERE kind IN ('agent', 'task', 'group')").all();
        for (const row of rows) {
          let tools = [];
          try { tools = JSON.parse(row.tools || '[]'); } catch (_) { tools = []; }
          if (!Array.isArray(tools)) tools = [];
          const current = new Set(tools.map(String));
          let changed = false;
          for (const toolName of WORKER_TOOLS) {
            if (current.has(toolName)) continue;
            tools.push(toolName);
            current.add(toolName);
            changed = true;
          }
          if (changed) db.prepare('UPDATE blocks SET tools = ? WHERE id = ?').run(JSON.stringify(tools), row.id);
        }
      }
      if (version > 0 && version < 36) {
        // v36: stronger parallel tool-call instructions and shell commands
        // array guidance in both Agent prompts.
        const { serializeSkillItems, hashSkillItems, parseSkillContent } = require('./skills');
        const { WORKER_REQUIRED_SKILLS, ORCH_REQUIRED_SKILLS } = require('../agent-defaults');
        const workerDef = WORKER_REQUIRED_SKILLS.find(skill => skill.id === 'agent.worker');
        const orchDef = ORCH_REQUIRED_SKILLS.find(skill => skill.id === 'agent.orch');
        const oldWorkerSeed = [
          '你是叫作Worker的Agent',
          '## 执行约定',
          '- 每个新节点创建时已自动分配独立的 worktree 与分支；不要重复检查、创建或修复 worktree。',
          '## 工具调用',
          '- 所有工具都支持并行调用；请自行判断调用之间的依赖关系与冲突风险。',
          '- 彼此独立的只读、搜索、抓取或分析类调用，应尽量放在同一次回复中批量发起；有先后依赖或可能互相影响的操作保持顺序。',
          '## 文件操作',
          '- 使用 `read` 查看文件内容，不要用 cat 或 sed 代替。',
          '- 修改现有文件优先使用 `edit` 做精确文本替换，同一文件的多个修改尽量合并在一次 `edit` 调用中；每个 `oldText` 必须唯一且互不重叠。',
          '- 只有新建文件或明确整文件重写时才使用 `write`。',
          '## 输出格式',
          '- 完成后的最终回复必须是一份结构清晰的 Markdown 报告：使用 Markdown 标题、列表、加粗以及必要的表格 / 代码块，结论先行、内容具体。',
          '- 不要输出纯文本流水账或空泛客套。',
        ];
        const oldOrchSeed = [
          '你是叫作Orchestrator的Agent',
          '## 执行约定',
          '- 你是 Orchestrator：所有新需求都先由你处理。你不允许亲自解决任何问题，只负责分析需求、拆分任务、发布并行任务和汇报结果。',
          '- 每次必须调用 `dispatch_tasks` 发布至少一个执行任务；即使是简单任务也要发布一个执行节点，不能由你自己完成。',
          '- 拆分任务时尽可能最大化并行。',
          '- 收到并行结果后负责汇总并向用户汇报；发现缺失或失败可以继续调用 `dispatch_tasks` 分派后续任务。',
          '## 工具调用',
          '- 所有工具都支持并行调用；请自行判断调用之间的依赖关系与冲突风险。',
          '- 彼此独立的只读、搜索、抓取或分析类调用，应尽量放在同一次回复中批量发起；有先后依赖或可能互相影响的操作保持顺序。',
          '## 文件操作',
          '- 使用 `read` 查看文件内容，不要用 cat 或 sed 代替。',
          '- 修改现有文件优先使用 `edit` 做精确文本替换，同一文件的多个修改尽量合并在一次 `edit` 调用中；每个 `oldText` 必须唯一且互不重叠。',
          '- 只有新建文件或明确整文件重写时才使用 `write`。',
          '## 输出格式',
          '- 完成后的最终回复必须是一份结构清晰的 Markdown 报告：使用 Markdown 标题、列表、加粗以及必要的表格 / 代码块，结论先行、内容具体。',
          '- 不要输出纯文本流水账或空泛客套。',
        ];
        for (const [skillId, def, oldSeed] of [['agent.worker', workerDef, oldWorkerSeed], ['agent.orch', orchDef, oldOrchSeed]]) {
          if (!def) continue;
          const skillRow = db.prepare('SELECT latest_version FROM skills WHERE id = ?').get(skillId);
          if (!skillRow) continue;
          const versionRow = db.prepare('SELECT * FROM skill_versions WHERE skill_id = ? AND version = ?').get(skillId, skillRow.latest_version);
          const current = versionRow ? parseSkillContent(versionRow.content) : null;
          if (Array.isArray(current) && JSON.stringify(current) === JSON.stringify(oldSeed)) {
            db.prepare('UPDATE skill_versions SET content = ?, content_hash = ? WHERE skill_id = ? AND version = ?')
              .run(serializeSkillItems(def.content), hashSkillItems(def.content), skillId, skillRow.latest_version);
          }
        }
      }
      if (version > 0 && version < 37) {
        // v37: parallel child branches are merged by the fusion Orchestrator
        // itself via LLM tool calls instead of a fixed merge command. Add the
        // merge/conflict rule to Orchestrator prompt and the branch-ownership
        // rule to Worker prompt (only when still at the untouched seed text).
        const { serializeSkillItems, hashSkillItems, parseSkillContent } = require('./skills');
        const { WORKER_REQUIRED_SKILLS, ORCH_REQUIRED_SKILLS } = require('../agent-defaults');
        const workerDef = WORKER_REQUIRED_SKILLS.find(skill => skill.id === 'agent.worker');
        const orchDef = ORCH_REQUIRED_SKILLS.find(skill => skill.id === 'agent.orch');
        const oldWorkerSeed = [
          '你是叫作Worker的Agent',
          '## 执行约定',
          '- 每个新节点创建时已自动分配独立的 worktree 与分支；不要重复检查、创建或修复 worktree。',
          '## 工具调用',
          '- 所有工具都支持并行调用；请自行判断调用之间的依赖关系与冲突风险。',
          '- 调用任何工具前，先列出本轮所有独立的信息获取、搜索、抓取、读取或验证动作。',
          '- 同一轮需要多个互不依赖的 read / shell / 搜索等操作时，必须在同一个 assistant 消息中一次性发出全部对应的 tool_calls，禁止把互不依赖的读取或检查拆成多轮。',
          '- `shell` 的 `commands` 是字符串数组：一次调用可同时传入多条互不依赖的 shell 命令并并行执行，等价于多条独立 shell 调用；有先后依赖的命令分轮或分开调用。',
          '- 只有存在先后依赖或可能互相影响的操作，才分轮或按顺序执行；修改同一文件或互相冲突的操作保持顺序。',
          '## 文件操作',
          '- 使用 `read` 查看文件内容，不要用 cat 或 sed 代替。',
          '- 修改现有文件优先使用 `edit` 做精确文本替换，同一文件的多个修改尽量合并在一次 `edit` 调用中；每个 `oldText` 必须唯一且互不重叠。',
          '- 只有新建文件或明确整文件重写时才使用 `write`。',
          '## 输出格式',
          '- 完成后的最终回复必须是一份结构清晰的 Markdown 报告：使用 Markdown 标题、列表、加粗以及必要的表格 / 代码块，结论先行、内容具体。',
          '- 不要输出纯文本流水账或空泛客套。',
        ];
        const oldOrchSeed = [
          '你是叫作Orchestrator的Agent',
          '## 执行约定',
          '- 你是 Orchestrator：所有新需求都先由你处理。你不允许亲自解决任何问题，只负责分析需求、拆分任务、发布并行任务和汇报结果。',
          '- 每次必须调用 `dispatch_tasks` 发布至少一个执行任务；即使是简单任务也要发布一个执行节点，不能由你自己完成。',
          '- 拆分任务时尽可能最大化并行。',
          '- 收到并行结果后负责汇总并向用户汇报；发现缺失或失败可以继续调用 `dispatch_tasks` 分派后续任务。',
          '## 工具调用',
          '- 所有工具都支持并行调用；请自行判断调用之间的依赖关系与冲突风险。',
          '- 调用任何工具前，先列出本轮所有独立的信息获取、搜索、抓取、读取或验证动作。',
          '- 同一轮需要多个互不依赖的 read / shell / 搜索等操作时，必须在同一个 assistant 消息中一次性发出全部对应的 tool_calls，禁止把互不依赖的读取或检查拆成多轮。',
          '- `shell` 的 `commands` 是字符串数组：一次调用可同时传入多条互不依赖的 shell 命令并并行执行，等价于多条独立 shell 调用；有先后依赖的命令分轮或分开调用。',
          '- 只有存在先后依赖或可能互相影响的操作，才分轮或按顺序执行；修改同一文件或互相冲突的操作保持顺序。',
          '## 文件操作',
          '- 使用 `read` 查看文件内容，不要用 cat 或 sed 代替。',
          '- 修改现有文件优先使用 `edit` 做精确文本替换，同一文件的多个修改尽量合并在一次 `edit` 调用中；每个 `oldText` 必须唯一且互不重叠。',
          '- 只有新建文件或明确整文件重写时才使用 `write`。',
          '## 输出格式',
          '- 完成后的最终回复必须是一份结构清晰的 Markdown 报告：使用 Markdown 标题、列表、加粗以及必要的表格 / 代码块，结论先行、内容具体。',
          '- 不要输出纯文本流水账或空泛客套。',
        ];
        for (const [skillId, def, oldSeed] of [['agent.worker', workerDef, oldWorkerSeed], ['agent.orch', orchDef, oldOrchSeed]]) {
          if (!def) continue;
          const skillRow = db.prepare('SELECT latest_version FROM skills WHERE id = ?').get(skillId);
          if (!skillRow) continue;
          const versionRow = db.prepare('SELECT * FROM skill_versions WHERE skill_id = ? AND version = ?').get(skillId, skillRow.latest_version);
          const current = versionRow ? parseSkillContent(versionRow.content) : null;
          if (Array.isArray(current) && JSON.stringify(current) === JSON.stringify(oldSeed)) {
            db.prepare('UPDATE skill_versions SET content = ?, content_hash = ? WHERE skill_id = ? AND version = ?')
              .run(serializeSkillItems(def.content), hashSkillItems(def.content), skillId, skillRow.latest_version);
          }
        }
      }
      if (version > 0 && version < 38) {
        // v38: MergeManager and the fixed merge pipeline are removed. Delete
        // old merge lips and auto-spawned conflict-resolver tasks, plus their
        // search/call/notification rows, and drop the merge job queue.
        const targetIds = db.prepare(`
          SELECT id FROM blocks
          WHERE kind = 'merge'
             OR (kind = 'task' AND json_extract(input_meta, '$.worktreeAction') = 'resolve-conflict')
        `).all().map(row => row.id);
        for (let i = 0; i < targetIds.length; i += 200) {
          const chunk = targetIds.slice(i, i + 200);
          const marks = chunk.map(() => '?').join(',');
          db.prepare(`DELETE FROM calls WHERE block_id IN (${marks})`).run(...chunk);
          db.prepare(`DELETE FROM notifications WHERE block_id IN (${marks})`).run(...chunk);
          db.prepare(`DELETE FROM work_index WHERE block_id IN (${marks})`).run(...chunk);
          db.prepare(`DELETE FROM work_references WHERE target_block_id IN (${marks}) OR source_block_id IN (${marks})`).run(...chunk, ...chunk);
          db.prepare(`DELETE FROM blocks WHERE id IN (${marks})`).run(...chunk);
        }
        db.exec('DROP TABLE IF EXISTS merge_jobs');
      }
      if (version > 0 && version < 39) {
        // v39: project-level collaboration board (report cards, notes, strokes).
        db.exec(`CREATE TABLE IF NOT EXISTS board_items (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          conversation_id TEXT NOT NULL DEFAULT '',
          block_id TEXT NOT NULL DEFAULT '',
          kind TEXT NOT NULL DEFAULT 'note',
          data TEXT NOT NULL DEFAULT '{}',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )`);
        db.exec('CREATE INDEX IF NOT EXISTS idx_board_items_project ON board_items(project_id, created_at ASC)');
      }
      if (version > 0 && version < 40) {
        // v40: RHSI project + automation definitions and runs.
        const projectCols = db.prepare('PRAGMA table_info(projects)').all().map(col => col.name);
        if (!projectCols.includes('kind')) db.exec("ALTER TABLE projects ADD COLUMN kind TEXT NOT NULL DEFAULT 'normal'");
        const convCols = db.prepare('PRAGMA table_info(conversations)').all().map(col => col.name);
        if (!convCols.includes('rhsi_scope')) db.exec("ALTER TABLE conversations ADD COLUMN rhsi_scope TEXT NOT NULL DEFAULT ''");
        if (!convCols.includes('rhsi_meta')) db.exec("ALTER TABLE conversations ADD COLUMN rhsi_meta TEXT NOT NULL DEFAULT '{}'");
        db.exec(`CREATE TABLE IF NOT EXISTS automations (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          enabled INTEGER NOT NULL DEFAULT 1,
          scope TEXT NOT NULL DEFAULT 'global',
          metric TEXT NOT NULL DEFAULT 'blocks_error',
          operator TEXT NOT NULL DEFAULT '>=',
          threshold REAL NOT NULL DEFAULT 1,
          prompt TEXT NOT NULL DEFAULT '',
          cooldown_minutes INTEGER NOT NULL DEFAULT 30,
          last_triggered_at INTEGER,
          trigger_count INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )`);
        db.exec(`CREATE TABLE IF NOT EXISTS automation_runs (
          id TEXT PRIMARY KEY,
          automation_id TEXT NOT NULL DEFAULT '',
          automation_name TEXT NOT NULL DEFAULT '',
          scope TEXT NOT NULL DEFAULT 'global',
          metric TEXT NOT NULL DEFAULT '',
          operator TEXT NOT NULL DEFAULT '',
          threshold REAL NOT NULL DEFAULT 0,
          metric_value REAL NOT NULL DEFAULT 0,
          snapshot TEXT NOT NULL DEFAULT '{}',
          conversation_id TEXT NOT NULL DEFAULT '',
          block_id TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'triggered',
          error TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL
        )`);
        db.exec('CREATE INDEX IF NOT EXISTS idx_automation_runs_created ON automation_runs(created_at DESC)');
      }
      if (version > 0 && version < 41) {
        // v41: per-chain sandbox policy (network mode + extra read-only paths)
        // and background sandbox audit events.
        db.exec(`CREATE TABLE IF NOT EXISTS sandbox_chains (
          chain_id TEXT PRIMARY KEY,
          conversation_id TEXT NOT NULL DEFAULT '',
          project_id TEXT NOT NULL DEFAULT '',
          network_mode TEXT NOT NULL DEFAULT 'internet',
          readonly_paths TEXT NOT NULL DEFAULT '[]',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )`);
        db.exec(`CREATE TABLE IF NOT EXISTS sandbox_events (
          id TEXT PRIMARY KEY,
          ts INTEGER NOT NULL,
          chain_id TEXT NOT NULL DEFAULT '',
          conversation_id TEXT NOT NULL DEFAULT '',
          project_id TEXT NOT NULL DEFAULT '',
          block_id TEXT NOT NULL DEFAULT '',
          type TEXT NOT NULL,
          severity TEXT NOT NULL DEFAULT 'info',
          source TEXT NOT NULL DEFAULT 'host',
          data TEXT NOT NULL DEFAULT '{}'
        )`);
        db.exec('CREATE INDEX IF NOT EXISTS idx_sandbox_events_chain ON sandbox_events(chain_id, ts DESC)');
        db.exec('CREATE INDEX IF NOT EXISTS idx_sandbox_events_ts ON sandbox_events(ts DESC)');
      }
      if (version > 0 && version < 42) {
        // v42: remove the delete_paths tool and all shell command approval
        // restrictions; write isolation is enforced by the sandbox itself.
        const { serializeSkillItems, hashSkillItems, parseSkillContent } = require('./skills');
        const { SYSTEM_SKILL_CONTENT } = require('../agent-defaults');
        for (const skillId of ['agent.worker.system', 'agent.orch.system']) {
          const skillRow = db.prepare('SELECT latest_version FROM skills WHERE id = ?').get(skillId);
          if (!skillRow) continue;
          const versionRow = db.prepare('SELECT * FROM skill_versions WHERE skill_id = ? AND version = ?').get(skillId, skillRow.latest_version);
          const current = versionRow ? parseSkillContent(versionRow.content) : [];
          if (Array.isArray(current) && current.some(line => String(line).includes('delete_paths'))) {
            db.prepare('UPDATE skill_versions SET content = ?, content_hash = ? WHERE skill_id = ? AND version = ?')
              .run(serializeSkillItems(SYSTEM_SKILL_CONTENT), hashSkillItems(SYSTEM_SKILL_CONTENT), skillId, skillRow.latest_version);
          }
        }
        const rows = db.prepare("SELECT id, tools FROM blocks WHERE tools LIKE '%delete_paths%'").all();
        for (const row of rows) {
          let tools = [];
          try { tools = JSON.parse(row.tools || '[]'); } catch (_) { tools = []; }
          if (!Array.isArray(tools)) tools = [];
          const nextTools = tools.filter(name => String(name) !== 'delete_paths');
          if (nextTools.length !== tools.length) {
            db.prepare('UPDATE blocks SET tools = ? WHERE id = ?').run(JSON.stringify(nextTools), row.id);
          }
        }
      }
      if (version > 0 && version < 43) {
        // v43: the short-term project memory feature was removed; drop its
        // storage table. Long-term memory lives in work_index.
        db.exec('DROP TABLE IF EXISTS project_memory');
      }
      if (version > 0 && version < 44) {
        // v44: structured Block review — summary (what was done), factual
        // items, keywords, reviewed flag + review count, and persisted Ask
        // Q&A records. work_index carries the same review fields.
        const colsOf = table => db.prepare(`PRAGMA table_info(${table})`).all().map(col => col.name);
        const addCol = (table, col, ddl) => { if (!colsOf(table).includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`); };
        addCol('blocks', 'summary_facts', "summary_facts TEXT NOT NULL DEFAULT '[]'");
        addCol('blocks', 'summary_keywords', "summary_keywords TEXT NOT NULL DEFAULT '[]'");
        addCol('blocks', 'reviewed', 'reviewed INTEGER NOT NULL DEFAULT 0');
        addCol('blocks', 'review_count', 'review_count INTEGER NOT NULL DEFAULT 0');
        addCol('work_index', 'facts', "facts TEXT NOT NULL DEFAULT '[]'");
        addCol('work_index', 'keywords', "keywords TEXT NOT NULL DEFAULT '[]'");
        addCol('work_index', 'reviewed', 'reviewed INTEGER NOT NULL DEFAULT 0');
        addCol('work_index', 'review_count', 'review_count INTEGER NOT NULL DEFAULT 0');
        db.exec(`CREATE TABLE IF NOT EXISTS block_asks (
          id TEXT PRIMARY KEY,
          block_id TEXT NOT NULL REFERENCES blocks(id) ON DELETE CASCADE,
          project_id TEXT NOT NULL DEFAULT '',
          prompt TEXT NOT NULL DEFAULT '',
          questions TEXT NOT NULL DEFAULT '[]',
          output TEXT NOT NULL DEFAULT '',
          error TEXT,
          model TEXT NOT NULL DEFAULT '',
          input_tokens INTEGER NOT NULL DEFAULT 0,
          output_tokens INTEGER NOT NULL DEFAULT 0,
          duration_ms INTEGER NOT NULL DEFAULT 0,
          custom_prompt INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL
        )`);
        db.exec('CREATE INDEX IF NOT EXISTS idx_block_asks_block ON block_asks(block_id, created_at DESC)');
        // Existing ready summaries count as the first review pass.
        db.exec("UPDATE blocks SET reviewed = 1, review_count = 1 WHERE summary_status = 'ready' AND TRIM(COALESCE(summary, '')) != '' AND review_count = 0");
        db.exec(`UPDATE work_index SET
          facts = COALESCE((SELECT summary_facts FROM blocks WHERE blocks.id = work_index.block_id), '[]'),
          keywords = COALESCE((SELECT summary_keywords FROM blocks WHERE blocks.id = work_index.block_id), '[]'),
          reviewed = COALESCE((SELECT reviewed FROM blocks WHERE blocks.id = work_index.block_id), 0),
          review_count = COALESCE((SELECT review_count FROM blocks WHERE blocks.id = work_index.block_id), 0)`);
        // Every Agent's Work Summary prompt (system templates + project
        // agents) switches to the structured review output.
        const { serializeSkillItems, hashSkillItems, parseSkillContent } = require('./skills');
        const { SUMMARY_CONTENT, SUMMARY_SKILLS } = require('../agent-defaults');
        const description = SUMMARY_SKILLS[0]?.description || '';
        const skillRows = db.prepare("SELECT id, latest_version FROM skills WHERE id LIKE '%.work-summary'").all();
        for (const row of skillRows) {
          const latest = db.prepare('SELECT * FROM skill_versions WHERE skill_id = ? AND version = ?').get(row.id, row.latest_version);
          const current = latest ? parseSkillContent(latest.content) : [];
          if (Array.isArray(current) && JSON.stringify(current) === JSON.stringify(SUMMARY_CONTENT)) continue;
          const version = Number(row.latest_version) + 1;
          const ts = now();
          db.prepare('INSERT INTO skill_versions (skill_id, version, name, description, content, content_hash, created_at, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
            row.id, version, latest?.name || 'Work Summary', description, serializeSkillItems(SUMMARY_CONTENT), hashSkillItems(SUMMARY_CONTENT), ts, 'structured review prompt: summary + facts + keywords'
          );
          db.prepare('UPDATE skills SET latest_version = ?, updated_at = ? WHERE id = ?').run(version, ts, row.id);
        }
      }
      if (version > 0 && version < 45) {
        // v45: three-tier memory architecture — temporal knowledge relations
        // and knowledge_time on work_index, durable RSI Agent memories, and
        // raw requirements + goal board + goal-task links for the goal loop.
        const colsOf = table => db.prepare(`PRAGMA table_info(${table})`).all().map(col => col.name);
        const addCol = (table, col, ddl) => { if (!colsOf(table).includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`); };
        addCol('work_index', 'knowledge_time', 'knowledge_time INTEGER NOT NULL DEFAULT 0');
        db.exec(`UPDATE work_index SET knowledge_time = COALESCE((
          SELECT CASE WHEN COALESCE(ended_at, 0) > 0 THEN ended_at ELSE created_at END
          FROM blocks WHERE blocks.id = work_index.block_id
        ), updated_at, 0) WHERE knowledge_time = 0`);
        // Every Agent's Work Summary prompt gains knowledge relations and
        // RSI Agent memory extraction.
        const { serializeSkillItems, hashSkillItems, parseSkillContent } = require('./skills');
        const defaults = require('../agent-defaults');
        const summaryContent = defaults.SUMMARY_CONTENT;
        const summaryDescription = defaults.SUMMARY_SKILLS[0]?.description || '';
        const summaryRows = db.prepare("SELECT id, latest_version FROM skills WHERE id LIKE '%.work-summary'").all();
        for (const row of summaryRows) {
          const latest = db.prepare('SELECT * FROM skill_versions WHERE skill_id = ? AND version = ?').get(row.id, row.latest_version);
          const current = latest ? parseSkillContent(latest.content) : [];
          if (Array.isArray(current) && JSON.stringify(current) === JSON.stringify(summaryContent)) continue;
          const version = Number(row.latest_version) + 1;
          const ts = now();
          db.prepare('INSERT INTO skill_versions (skill_id, version, name, description, content, content_hash, created_at, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
            row.id, version, latest?.name || 'Work Summary', summaryDescription, serializeSkillItems(summaryContent), hashSkillItems(summaryContent), ts, 'memory tiers: relations + agentMemory'
          );
          db.prepare('UPDATE skills SET latest_version = ?, updated_at = ? WHERE id = ?').run(version, ts, row.id);
        }
        // Agent prompts: append the visible knowledge/memory tier and goal-loop
        // workflow sections to every Worker / Orchestrator prompt that does not
        // already contain them (system templates + every project Agent).
        const promptRows = db.prepare(`SELECT id, latest_version FROM skills
          WHERE id = 'agent.worker' OR id = 'agent.orch'
             OR id LIKE 'agent.%.worker' OR id LIKE 'agent.%.orch'`).all();
        for (const row of promptRows) {
          const latest = db.prepare('SELECT * FROM skill_versions WHERE skill_id = ? AND version = ?').get(row.id, row.latest_version);
          const current = latest ? parseSkillContent(latest.content) : [];
          const isOrch = row.id === 'agent.orch' || /\.orch$/.test(row.id);
          const additions = [];
          if (!current.some(line => String(line).includes('work_search') && String(line).includes('项目知识'))) {
            additions.push(...defaults.KNOWLEDGE_MEMORY_PROMPT_LINES);
          }
          if (isOrch && !current.some(line => String(line).includes('goal_board'))) {
            additions.push(...defaults.GOAL_LOOP_PROMPT_LINES);
          }
          if (!additions.length) continue;
          const nextItems = [...current, ...additions];
          const version = Number(row.latest_version) + 1;
          const ts = now();
          db.prepare('INSERT INTO skill_versions (skill_id, version, name, description, content, content_hash, created_at, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
            row.id, version, latest?.name || 'Agent', latest?.description || '', serializeSkillItems(nextItems), hashSkillItems(nextItems), ts, 'memory tiers + goal loop workflow'
          );
          db.prepare('UPDATE skills SET latest_version = ?, updated_at = ? WHERE id = ?').run(version, ts, row.id);
        }
      }
      if (version > 0 && version < 46) {
        // v46: explicit goal progress + requirement completion assessment +
        // user reports, and the refined Orchestrator goal-loop workflow.
        const colsOf = table => db.prepare(`PRAGMA table_info(${table})`).all().map(col => col.name);
        const addCol = (table, col, ddl) => { if (!colsOf(table).includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`); };
        addCol('goals', 'progress', 'progress INTEGER NOT NULL DEFAULT 0');
        addCol('goals', 'progress_note', "progress_note TEXT NOT NULL DEFAULT ''");
        addCol('raw_requirements', 'completion_note', "completion_note TEXT NOT NULL DEFAULT ''");
        const { serializeSkillItems, hashSkillItems, parseSkillContent } = require('./skills');
        const defaults = require('../agent-defaults');
        const promptRows = db.prepare(`SELECT id, latest_version FROM skills
          WHERE id = 'agent.orch' OR id LIKE 'agent.%.orch'`).all();
        for (const row of promptRows) {
          const latest = db.prepare('SELECT * FROM skill_versions WHERE skill_id = ? AND version = ?').get(row.id, row.latest_version);
          const current = latest ? parseSkillContent(latest.content) : [];
          if (current.some(line => String(line).includes('send_report') && String(line).includes('update_goals'))) continue;
          // Replace the previous "## 目标循环" section (if any) with the refined workflow.
          const nextItems = [];
          let skipping = false;
          for (const line of current) {
            const text = String(line);
            if (text.trim() === '## ??????') { skipping = true; continue; }
            if (skipping && /^##\s+/.test(text.trim())) skipping = false;
            if (!skipping) nextItems.push(line);
          }
          nextItems.push(...defaults.GOAL_LOOP_PROMPT_LINES);
          const version = Number(row.latest_version) + 1;
          const ts = now();
          db.prepare('INSERT INTO skill_versions (skill_id, version, name, description, content, content_hash, created_at, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
            row.id, version, latest?.name || 'Orchestrator', latest?.description || '', serializeSkillItems(nextItems), hashSkillItems(nextItems), ts, 'goal loop workflow v2: progress + requirement report'
          );
          db.prepare('UPDATE skills SET latest_version = ?, updated_at = ? WHERE id = ?').run(version, ts, row.id);
        }
      }
      if (version > 0 && version < 47) {
        // v47: goal-loop prompt now requires every unfinished goal to be
        // covered by at least one dispatched task (matching dispatch_tasks
        // coverage enforcement).
        const { serializeSkillItems, hashSkillItems, parseSkillContent } = require('./skills');
        const defaults = require('../agent-defaults');
        const promptRows = db.prepare(`SELECT id, latest_version FROM skills
          WHERE id = 'agent.orch' OR id LIKE 'agent.%.orch'`).all();
        for (const row of promptRows) {
          const latest = db.prepare('SELECT * FROM skill_versions WHERE skill_id = ? AND version = ?').get(row.id, row.latest_version);
          const current = latest ? parseSkillContent(latest.content) : [];
          const nextItems = [];
          let skipping = false;
          for (const line of current) {
            const text = String(line);
            if (text.trim() === '## 目标循环') { skipping = true; continue; }
            if (skipping && /^##\s+/.test(text.trim())) skipping = false;
            if (!skipping) nextItems.push(line);
          }
          nextItems.push(...defaults.GOAL_LOOP_PROMPT_LINES);
          if (latest && JSON.stringify(current) === JSON.stringify(nextItems)) continue;
          const version = Number(row.latest_version) + 1;
          const ts = now();
          db.prepare('INSERT INTO skill_versions (skill_id, version, name, description, content, content_hash, created_at, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
            row.id, version, latest?.name || 'Orchestrator', latest?.description || '', serializeSkillItems(nextItems), hashSkillItems(nextItems), ts, 'goal loop: require full goal coverage'
          );
          db.prepare('UPDATE skills SET latest_version = ?, updated_at = ? WHERE id = ?').run(version, ts, row.id);
        }
      }
      if (version > 0 && version < 48) {
        // v48: Worker prompts explicitly state that goal_board and send_report
        // belong only to Orchestrator (Worker tasks must never touch the board).
        const { serializeSkillItems, hashSkillItems, parseSkillContent } = require('./skills');
        const marker = '目标板（goal_board）和完成报告（send_report）只属于 Orchestrator';
        const workerLine = '- 目标板（goal_board）和完成报告（send_report）只属于 Orchestrator；Worker 只执行分配到的任务，不要操作目标板或发送报告。';
        const workerRows = db.prepare(`SELECT id, latest_version FROM skills
          WHERE id = 'agent.worker' OR id LIKE 'agent.%.worker'`).all();
        for (const row of workerRows) {
          const latest = db.prepare('SELECT * FROM skill_versions WHERE skill_id = ? AND version = ?').get(row.id, row.latest_version);
          const current = latest ? parseSkillContent(latest.content) : [];
          if (current.some(line => String(line).includes(marker))) continue;
          const nextItems = [...current, workerLine];
          const version = Number(row.latest_version) + 1;
          const ts = now();
          db.prepare('INSERT INTO skill_versions (skill_id, version, name, description, content, content_hash, created_at, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
            row.id, version, latest?.name || 'Worker', latest?.description || '', serializeSkillItems(nextItems), hashSkillItems(nextItems), ts, 'worker: goal_board/send_report belong to Orchestrator'
          );
          db.prepare('UPDATE skills SET latest_version = ?, updated_at = ? WHERE id = ?').run(version, ts, row.id);
        }
      }
      if (version > 0 && version < 49) {
        // v49: project conversations are workspaces, auto-named workspace 1..n
        // in creation order for every normal project (RHSI keeps its own
        // system-managed conversation titles).
        const projectRows = db.prepare("SELECT id FROM projects WHERE kind != 'rhsi'").all();
        for (const projectRow of projectRows) {
          const conversations = db.prepare('SELECT id FROM conversations WHERE project_id = ? ORDER BY created_at ASC, rowid ASC').all(projectRow.id);
          for (let i = 0; i < conversations.length; i += 1) {
            db.prepare('UPDATE conversations SET title = ? WHERE id = ?').run(`workspace ${i + 1}`, conversations[i].id);
          }
        }
      }
      if (version > 0 && version < 50) {
        // v50: project-shared goal board with self-claimed goals, automatic
        // "分析需求" goal per requirement, and visible Orchestrator workflow
        // update from per-conversation goal loop to shared goal claiming.
        const colsOf = table => db.prepare(`PRAGMA table_info(${table})`).all().map(col => col.name);
        const addCol = (table, col, ddl) => { if (!colsOf(table).includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`); };
        addCol('goals', 'claimed_by_chain_id', "claimed_by_chain_id TEXT NOT NULL DEFAULT ''");
        addCol('goals', 'claimed_by_conversation_id', "claimed_by_conversation_id TEXT NOT NULL DEFAULT ''");
        addCol('goals', 'claimed_by_block_id', "claimed_by_block_id TEXT NOT NULL DEFAULT ''");
        addCol('goals', 'claimed_at', 'claimed_at INTEGER');
        addCol('goals', 'lease_expires_at', 'lease_expires_at INTEGER');
        // Existing raw requirements that have no goals yet get the same
        // initial analysis goal as newly created requirements.
        const rawsWithoutGoals = db.prepare(`SELECT r.* FROM raw_requirements r
          WHERE NOT EXISTS (SELECT 1 FROM goals g WHERE g.raw_requirement_id = r.id AND g.status != 'cancelled')`).all();
        for (const raw of rawsWithoutGoals) {
          const ts = now();
          db.prepare(`INSERT INTO goals
              (id, project_id, conversation_id, raw_requirement_id, parent_goal_id, title, description, status, priority, progress, progress_note, depends_on, source_block_id, created_at, updated_at, completed_at)
              VALUES (?, ?, ?, ?, '', '分析需求', ?, 'open', 0, 0, '', '[]', ?, ?, ?, NULL)`).run(
            newId('goal'), raw.project_id, raw.conversation_id || '', raw.id,
            '阅读这条原始需求，把它拆解为清晰的解耦目标并用 add_goals 写回目标板；完成后用 complete_goal 完成本目标。',
            raw.source_block_id || '', ts, ts
          );
        }
        // Keep requirement status consistent with existing goals.
        const rawRows = db.prepare('SELECT id FROM raw_requirements').all();
        for (const raw of rawRows) {
          const goals = db.prepare('SELECT status FROM goals WHERE raw_requirement_id = ?').all(raw.id);
          if (!goals.length) continue;
          if (goals.every(goal => goal.status === 'done')) {
            db.prepare("UPDATE raw_requirements SET status = 'done', updated_at = ? WHERE id = ? AND status != 'done'").run(now(), raw.id);
          } else {
            db.prepare("UPDATE raw_requirements SET status = 'doing', updated_at = ? WHERE id = ? AND status IN ('pending', 'planned')").run(now(), raw.id);
          }
        }
        // Update Orchestrator prompts to the shared-goal-board workflow while
        // keeping the migration versioned and visible in the Agent window.
        const { serializeSkillItems, hashSkillItems, parseSkillContent } = require('./skills');
        const defaults = require('../agent-defaults');
        const promptRows = db.prepare(`SELECT id, latest_version FROM skills
          WHERE id = 'agent.orch' OR id LIKE 'agent.%.orch'`).all();
        for (const row of promptRows) {
          const latest = db.prepare('SELECT * FROM skill_versions WHERE skill_id = ? AND version = ?').get(row.id, row.latest_version);
          const current = latest ? parseSkillContent(latest.content) : [];
          const nextItems = [];
          let skipping = false;
          for (const line of current) {
            const text = String(line);
            if (text.trim() === '## 目标循环' || text.trim() === '## 共享目标板') { skipping = true; continue; }
            if (skipping && /^##\s+/.test(text.trim())) skipping = false;
            if (!skipping) nextItems.push(line);
          }
          // Replace the old "all requirements belong to this Orchestrator" lines.
          const patched = nextItems.map(line => {
            const text = String(line);
            if (text.includes('所有新需求都先由你处理')) {
              return '- 你是 Orchestrator：负责协调当前链的工作：查看项目共享目标板、自行认领目标、拆分并分派执行任务、整合上下文与结果、合并子分支并同步目标状态。';
            }
            if (text.includes('新需求首次处理时必须调用 `dispatch_tasks`')) {
              return '- 认领需要实现的目标后，通过 dispatch_tasks 分派执行节点，不要自己直接实现；纯规划类目标（例如分析需求、拆分目标）可以直接用 goal_board 完成。';
            }
            return line;
          });
          patched.push(...defaults.GOAL_LOOP_PROMPT_LINES);
          const version = Number(row.latest_version) + 1;
          const ts = now();
          db.prepare('INSERT INTO skill_versions (skill_id, version, name, description, content, content_hash, created_at, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
            row.id, version, latest?.name || 'Orchestrator', latest?.description || '', serializeSkillItems(patched), hashSkillItems(patched), ts, 'shared goal board self-claim workflow'
          );
          db.prepare('UPDATE skills SET latest_version = ?, updated_at = ? WHERE id = ?').run(version, ts, row.id);
        }
      }
      if (version > 0 && version < 51) {
        // v51: switch every built-in Agent prompt (system / env / agent / summary)
        // to the English defaults and point existing Agent root Blocks at the
        // updated skill versions.
        const { serializeSkillItems, hashSkillItems, parseSkillContent } = require('./skills');
        const defaults = require('../agent-defaults');
        const templates = new Map();
        for (const def of [...defaults.WORKER_REQUIRED_SKILLS, ...defaults.ORCH_REQUIRED_SKILLS]) templates.set(def.id, def);
        function templateFor(skillId) {
          const id = String(skillId || '');
          if (id === 'agent.worker.system' || id.endsWith('.worker.system')) return templates.get('agent.worker.system');
          if (id === 'agent.worker.env' || id.endsWith('.worker.env')) return templates.get('agent.worker.env');
          if (id === 'agent.worker' || /\.worker$/.test(id)) return templates.get('agent.worker');
          if (id === 'agent.orch.system' || id.endsWith('.orch.system')) return templates.get('agent.orch.system');
          if (id === 'agent.orch.env' || id.endsWith('.orch.env')) return templates.get('agent.orch.env');
          if (id === 'agent.orch' || /\.orch$/.test(id)) return templates.get('agent.orch');
          return null;
        }
        const rows = db.prepare('SELECT id, latest_version FROM skills').all();
        for (const row of rows) {
          let target = null;
          if (/\.work-summary$/.test(row.id)) {
            const role = /(?:^|\.)orch\.work-summary$/.test(row.id) ? 'orch' : 'worker';
            const def = defaults.summarySkillFor(role);
            target = { name: def.name, description: def.description, content: defaults.SUMMARY_CONTENT };
          } else {
            const def = templateFor(row.id);
            if (def) target = { name: def.name, description: def.description || '', content: def.content };
          }
          if (!target) continue;
          const latest = db.prepare('SELECT * FROM skill_versions WHERE skill_id = ? AND version = ?').get(row.id, row.latest_version);
          const current = latest ? parseSkillContent(latest.content) : [];
          const nextContent = Array.isArray(target.content) ? target.content : String(target.content || '').split(/\r?\n/);
          if (latest && JSON.stringify(current) === JSON.stringify(nextContent) && latest.name === target.name && latest.description === target.description) continue;
          const version = Number(row.latest_version) + 1;
          const ts = now();
          db.prepare('INSERT INTO skill_versions (skill_id, version, name, description, content, content_hash, created_at, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
            row.id, version, target.name, target.description, serializeSkillItems(nextContent), hashSkillItems(nextContent), ts, 'English default prompts'
          );
          db.prepare('UPDATE skills SET latest_version = ?, updated_at = ? WHERE id = ?').run(version, ts, row.id);
        }
        // Translate the auto-created initial analysis goal for existing requirements.
        const oldAnalysisTitle = '\u5206\u6790\u9700\u6c42';
        db.prepare("UPDATE goals SET title = 'Analyze Requirement', description = 'Read this requirement and break it into clear decoupled goals with add_goals, then complete this goal with complete_goal.' WHERE title = ?").run(oldAnalysisTitle);
        // Refresh frozen skill refs on existing Agent root blocks to the new versions.
        const latestVersionOf = db.prepare('SELECT latest_version FROM skills WHERE id = ?');
        const agentBlocks = db.prepare("SELECT id, skills FROM blocks WHERE kind = 'agent' AND skills IS NOT NULL AND skills != '[]' AND skills != ''").all();
        for (const block of agentBlocks) {
          let refs = [];
          try { refs = JSON.parse(block.skills || '[]'); } catch (_) { refs = []; }
          if (!Array.isArray(refs) || !refs.length) continue;
          let changed = false;
          const nextRefs = refs.map(ref => {
            if (!ref || typeof ref !== 'object') return ref;
            const row = latestVersionOf.get(ref.id);
            if (!row) return ref;
            if (Number(ref.version) === Number(row.latest_version)) return ref;
            changed = true;
            return { ...ref, version: row.latest_version };
          });
          if (changed) db.prepare('UPDATE blocks SET skills = ? WHERE id = ?').run(JSON.stringify(nextRefs), block.id);
        }
      }
      if (version > 0 && version < 53) {
        // v53: explicit requirement completion timestamp for accurate elapsed
        // and finished-time statistics on the Goal Board.
        const rawCols = db.prepare('PRAGMA table_info(raw_requirements)').all().map(col => col.name);
        if (!rawCols.includes('completed_at')) db.exec('ALTER TABLE raw_requirements ADD COLUMN completed_at INTEGER');
        db.exec("UPDATE raw_requirements SET completed_at = COALESCE(updated_at, created_at) WHERE status IN ('done','cancelled') AND (completed_at IS NULL OR completed_at = 0)");
      }
      if (version > 0 && version < 55) {
        // v55: test bundles on goals. Goals that must be tested together share
        // a testBundle; the first claimed goal locks the bundle to that
        // workspace so heartbeat only routes the bundle to chains there.
        const goalCols = db.prepare('PRAGMA table_info(goals)').all().map(col => col.name);
        if (!goalCols.includes('test_bundle_id')) db.exec("ALTER TABLE goals ADD COLUMN test_bundle_id TEXT NOT NULL DEFAULT ''");
        if (!goalCols.includes('test_bundle_workspace_id')) db.exec("ALTER TABLE goals ADD COLUMN test_bundle_workspace_id TEXT NOT NULL DEFAULT ''");
        db.exec('CREATE INDEX IF NOT EXISTS idx_goals_test_bundle ON goals(project_id, raw_requirement_id, test_bundle_id)');
        const analyzeDescription = 'Read this raw requirement, split it into the smallest independently testable functional goals, mark which goals must be tested together with testBundle, and add them with add_goals; then complete this goal with complete_goal.';
        db.prepare("UPDATE goals SET description = ? WHERE title = 'Analyze Requirement' AND status != 'done' AND status != 'cancelled'").run(analyzeDescription);
        // Update the Orchestrator shared-goal-board prompt section to describe
        // test bundle marking and workspace affinity, preserving other edits.
        const { serializeSkillItems, hashSkillItems, parseSkillContent } = require('./skills');
        const defaults = require('../agent-defaults');
        const promptRows = db.prepare(`SELECT id, latest_version FROM skills
          WHERE id = 'agent.orch' OR id LIKE 'agent.%.orch'`).all();
        const changedSkillVersions = new Map();
        for (const row of promptRows) {
          const latest = db.prepare('SELECT * FROM skill_versions WHERE skill_id = ? AND version = ?').get(row.id, row.latest_version);
          const current = latest ? parseSkillContent(latest.content) : [];
          const nextItems = [];
          let skipping = false;
          for (const line of current) {
            const text = String(line);
            if (text.trim() === '## Shared Goal Board') { skipping = true; continue; }
            if (skipping && /^##\s+/.test(text.trim())) skipping = false;
            if (!skipping) nextItems.push(line);
          }
          nextItems.push(...defaults.GOAL_LOOP_PROMPT_LINES);
          if (latest && JSON.stringify(current) === JSON.stringify(nextItems)) continue;
          const nextVersion = Number(row.latest_version) + 1;
          const ts = now();
          db.prepare('INSERT INTO skill_versions (skill_id, version, name, description, content, content_hash, created_at, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
            row.id, nextVersion, latest?.name || 'Orchestrator', latest?.description || '',
            serializeSkillItems(nextItems), hashSkillItems(nextItems), ts, 'test bundles: mark goals that must be tested together and lock them to one workspace'
          );
          db.prepare('UPDATE skills SET latest_version = ?, updated_at = ? WHERE id = ?').run(nextVersion, ts, row.id);
          changedSkillVersions.set(row.id, nextVersion);
        }
        if (changedSkillVersions.size) {
          const agentBlocks = db.prepare("SELECT id, skills FROM blocks WHERE kind = 'agent' AND skills IS NOT NULL AND skills != '[]' AND skills != ''").all();
          for (const block of agentBlocks) {
            let refs = [];
            try { refs = JSON.parse(block.skills || '[]'); } catch (_) { refs = []; }
            if (!Array.isArray(refs) || !refs.length) continue;
            let changed = false;
            const nextRefs = refs.map(ref => {
              if (!ref || typeof ref !== 'object') return ref;
              const nextVersion = changedSkillVersions.get(ref.id);
              if (!nextVersion || Number(ref.version) === Number(nextVersion)) return ref;
              changed = true;
              return { ...ref, version: nextVersion };
            });
            if (changed) db.prepare('UPDATE blocks SET skills = ? WHERE id = ?').run(JSON.stringify(nextRefs), block.id);
          }
        }
      }
      if (version > 0 && version < 57) {
        // v57: remove the temporary project_knowledge table; project knowledge
        // is represented by Block work-index summaries and Agent memories.
        db.exec('DROP TABLE IF EXISTS project_knowledge');
        const { serializeSkillItems, hashSkillItems, parseSkillContent } = require('./skills');
        const defaults = require('../agent-defaults');
        const promptRows = db.prepare(`SELECT id, latest_version FROM skills
          WHERE id = 'agent.worker' OR id = 'agent.orch'
             OR id LIKE 'agent.%.worker' OR id LIKE 'agent.%.orch'`).all();
        const changedSkillVersions = new Map();
        for (const row of promptRows) {
          const latest = db.prepare('SELECT * FROM skill_versions WHERE skill_id = ? AND version = ?').get(row.id, row.latest_version);
          const current = latest ? parseSkillContent(latest.content) : [];
          const nextItems = [];
          let skipping = false;
          for (const line of current) {
            const text = String(line);
            if (text.trim() === '## Memory & Knowledge') { skipping = true; continue; }
            if (skipping && /^##\s+/.test(text.trim())) skipping = false;
            if (!skipping) nextItems.push(line);
          }
          nextItems.push(...defaults.KNOWLEDGE_MEMORY_PROMPT_LINES);
          if (latest && JSON.stringify(current) === JSON.stringify(nextItems)) continue;
          const nextVersion = Number(row.latest_version) + 1;
          const ts = now();
          db.prepare('INSERT INTO skill_versions (skill_id, version, name, description, content, content_hash, created_at, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
            row.id, nextVersion, latest?.name || 'Agent', latest?.description || '',
            serializeSkillItems(nextItems), hashSkillItems(nextItems), ts, 'knowledge uses node summaries and agent memory only'
          );
          db.prepare('UPDATE skills SET latest_version = ?, updated_at = ? WHERE id = ?').run(nextVersion, ts, row.id);
          changedSkillVersions.set(row.id, nextVersion);
        }
        if (changedSkillVersions.size) {
          const agentBlocks = db.prepare("SELECT id, skills FROM blocks WHERE kind = 'agent' AND skills IS NOT NULL AND skills != '[]' AND skills != ''").all();
          for (const block of agentBlocks) {
            let refs = [];
            try { refs = JSON.parse(block.skills || '[]'); } catch (_) { refs = []; }
            if (!Array.isArray(refs) || !refs.length) continue;
            let changed = false;
            const nextRefs = refs.map(ref => {
              if (!ref || typeof ref !== 'object') return ref;
              const nextVersion = changedSkillVersions.get(ref.id);
              if (!nextVersion || Number(ref.version) === Number(nextVersion)) return ref;
              changed = true;
              return { ...ref, version: nextVersion };
            });
            if (changed) db.prepare('UPDATE blocks SET skills = ? WHERE id = ?').run(JSON.stringify(nextRefs), block.id);
          }
        }
      }
      if (version > 0 && version < 58) {
        // v58: frontend design workflow. Goals may be marked as design goals
        // (blocked until the user approves the HTML design on the canvas), and
        // designs keep versioned HTML artifacts, review comments and the IDs
        // of every participating design node.
        const goalCols = db.prepare('PRAGMA table_info(goals)').all().map(col => col.name);
        if (!goalCols.includes('design')) db.exec('ALTER TABLE goals ADD COLUMN design INTEGER NOT NULL DEFAULT 0');
        db.prepare("UPDATE goals SET description = ? WHERE title = 'Analyze Requirement' AND status NOT IN ('done','cancelled')").run(
          'Read this raw requirement, split it into the smallest independently testable functional goals, mark which goals must be tested together with testBundle, and add them with add_goals. If the UI or frontend needs design, first create a design goal with design: true and make its implementation goals depend on it; then complete this goal with complete_goal.'
        );
        const { serializeSkillItems, hashSkillItems, parseSkillContent } = require('./skills');
        const defaults = require('../agent-defaults');
        const promptRows = db.prepare(`SELECT id, latest_version FROM skills
          WHERE id = 'agent.worker' OR id = 'agent.orch'
             OR id LIKE 'agent.%.worker' OR id LIKE 'agent.%.orch'`).all();
        const changedSkillVersions = new Map();
        const stripSection = (items, title) => {
          const next = [];
          let skipping = false;
          for (const line of items) {
            const text = String(line);
            if (text.trim() === title) { skipping = true; continue; }
            if (skipping && /^##\s+/.test(text.trim())) skipping = false;
            if (!skipping) next.push(line);
          }
          return next;
        };
        for (const row of promptRows) {
          const latest = db.prepare('SELECT * FROM skill_versions WHERE skill_id = ? AND version = ?').get(row.id, row.latest_version);
          const current = latest ? parseSkillContent(latest.content) : [];
          const isOrch = row.id === 'agent.orch' || /\.orch$/.test(row.id);
          let nextItems = stripSection(current, '## Frontend Design');
          nextItems = stripSection(nextItems, '## Shared Goal Board');
          nextItems.push(...defaults.DESIGN_PROMPT_LINES);
          if (isOrch) nextItems.push(...defaults.GOAL_LOOP_PROMPT_LINES);
          if (latest && JSON.stringify(current) === JSON.stringify(nextItems)) continue;
          const nextVersion = Number(row.latest_version) + 1;
          const ts = now();
          db.prepare('INSERT INTO skill_versions (skill_id, version, name, description, content, content_hash, created_at, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
            row.id, nextVersion, latest?.name || (isOrch ? 'Orchestrator' : 'Worker'), latest?.description || '',
            serializeSkillItems(nextItems), hashSkillItems(nextItems), ts, 'frontend design workflow: design first, user approval gate'
          );
          db.prepare('UPDATE skills SET latest_version = ?, updated_at = ? WHERE id = ?').run(nextVersion, ts, row.id);
          changedSkillVersions.set(row.id, nextVersion);
        }
        if (changedSkillVersions.size) {
          const agentBlocks = db.prepare("SELECT id, skills FROM blocks WHERE kind = 'agent' AND skills IS NOT NULL AND skills != '[]' AND skills != ''").all();
          for (const block of agentBlocks) {
            let refs = [];
            try { refs = JSON.parse(block.skills || '[]'); } catch (_) { refs = []; }
            if (!Array.isArray(refs) || !refs.length) continue;
            let changed = false;
            const nextRefs = refs.map(ref => {
              if (!ref || typeof ref !== 'object') return ref;
              const nextVersion = changedSkillVersions.get(ref.id);
              if (!nextVersion || Number(ref.version) === Number(nextVersion)) return ref;
              changed = true;
              return { ...ref, version: nextVersion };
            });
            if (changed) db.prepare('UPDATE blocks SET skills = ? WHERE id = ?').run(JSON.stringify(nextRefs), block.id);
          }
        }
      }
      if (version > 0 && version < 59) {
        // v59: refresh the Frontend Design prompt section so existing Agents
        // use the question tool naturally while thinking through designs and
        // read chunked design_get output.
        const { serializeSkillItems, hashSkillItems, parseSkillContent } = require('./skills');
        const defaults = require('../agent-defaults');
        const promptRows = db.prepare(`SELECT id, latest_version FROM skills
          WHERE id = 'agent.worker' OR id = 'agent.orch'
             OR id LIKE 'agent.%.worker' OR id LIKE 'agent.%.orch'`).all();
        const changedSkillVersions = new Map();
        for (const row of promptRows) {
          const latest = db.prepare('SELECT * FROM skill_versions WHERE skill_id = ? AND version = ?').get(row.id, row.latest_version);
          const current = latest ? parseSkillContent(latest.content) : [];
          const nextItems = [];
          let skipping = false;
          for (const line of current) {
            const text = String(line);
            if (text.trim() === '## Frontend Design') { skipping = true; continue; }
            if (skipping && /^##\s+/.test(text.trim())) skipping = false;
            if (!skipping) nextItems.push(line);
          }
          nextItems.push(...defaults.DESIGN_PROMPT_LINES);
          if (latest && JSON.stringify(current) === JSON.stringify(nextItems)) continue;
          const nextVersion = Number(row.latest_version) + 1;
          const ts = now();
          const isOrch = row.id === 'agent.orch' || /\.orch$/.test(row.id);
          db.prepare('INSERT INTO skill_versions (skill_id, version, name, description, content, content_hash, created_at, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
            row.id, nextVersion, latest?.name || (isOrch ? 'Orchestrator' : 'Worker'), latest?.description || '',
            serializeSkillItems(nextItems), hashSkillItems(nextItems), ts, 'frontend design prompt: ask with question tool, natural tool calls'
          );
          db.prepare('UPDATE skills SET latest_version = ?, updated_at = ? WHERE id = ?').run(nextVersion, ts, row.id);
          changedSkillVersions.set(row.id, nextVersion);
        }
        if (changedSkillVersions.size) {
          const agentBlocks = db.prepare("SELECT id, skills FROM blocks WHERE kind = 'agent' AND skills IS NOT NULL AND skills != '[]' AND skills != ''").all();
          for (const block of agentBlocks) {
            let refs = [];
            try { refs = JSON.parse(block.skills || '[]'); } catch (_) { refs = []; }
            if (!Array.isArray(refs) || !refs.length) continue;
            let changed = false;
            const nextRefs = refs.map(ref => {
              if (!ref || typeof ref !== 'object') return ref;
              const nextVersion = changedSkillVersions.get(ref.id);
              if (!nextVersion || Number(ref.version) === Number(nextVersion)) return ref;
              changed = true;
              return { ...ref, version: nextVersion };
            });
            if (changed) db.prepare('UPDATE blocks SET skills = ? WHERE id = ?').run(JSON.stringify(nextRefs), block.id);
          }
        }
      }
      if (version > 0 && version < 60) {
        // v60: make branch ownership explicit: work chains merge only their
        // child task branches and never switch to the requirement/test-bundle
        // or main branch; the workspace Main Chain owns those merges.
        const { serializeSkillItems, hashSkillItems, parseSkillContent } = require('./skills');
        const defaults = require('../agent-defaults');
        const promptRows = db.prepare(`SELECT id, latest_version FROM skills
          WHERE id = 'agent.worker' OR id = 'agent.orch'
             OR id LIKE 'agent.%.worker' OR id LIKE 'agent.%.orch'`).all();
        const changedSkillVersions = new Map();
        for (const row of promptRows) {
          const latest = db.prepare('SELECT * FROM skill_versions WHERE skill_id = ? AND version = ?').get(row.id, row.latest_version);
          const current = latest ? parseSkillContent(latest.content) : [];
          const marker = 'workspace Main Chain owns chain-to-bundle merges';
          if (current.some(line => String(line).includes(marker))) continue;
          const nextItems = [...current, ...defaults.BRANCH_OWNERSHIP_PROMPT_LINES];
          const nextVersion = Number(row.latest_version) + 1;
          const ts = now();
          const isOrch = row.id === 'agent.orch' || /\.orch$/.test(row.id);
          db.prepare('INSERT INTO skill_versions (skill_id, version, name, description, content, content_hash, created_at, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
            row.id, nextVersion, latest?.name || (isOrch ? 'Orchestrator' : 'Worker'), latest?.description || '',
            serializeSkillItems(nextItems), hashSkillItems(nextItems), ts, 'branch ownership: work chains never merge bundle/main branches'
          );
          db.prepare('UPDATE skills SET latest_version = ?, updated_at = ? WHERE id = ?').run(nextVersion, ts, row.id);
          changedSkillVersions.set(row.id, nextVersion);
        }
        if (changedSkillVersions.size) {
          const agentBlocks = db.prepare("SELECT id, skills FROM blocks WHERE kind = 'agent' AND skills IS NOT NULL AND skills != '[]' AND skills != ''").all();
          for (const block of agentBlocks) {
            let refs = [];
            try { refs = JSON.parse(block.skills || '[]'); } catch (_) { refs = []; }
            if (!Array.isArray(refs) || !refs.length) continue;
            let changed = false;
            const nextRefs = refs.map(ref => {
              if (!ref || typeof ref !== 'object') return ref;
              const nextVersion = changedSkillVersions.get(ref.id);
              if (!nextVersion || Number(ref.version) === Number(nextVersion)) return ref;
              changed = true;
              return { ...ref, version: nextVersion };
            });
            if (changed) db.prepare('UPDATE blocks SET skills = ? WHERE id = ?').run(JSON.stringify(nextRefs), block.id);
          }
        }
      }
      if (version > 0 && version < 61) {
        // v61: replace design goals/approval with a blocking design review
        // window. Design status becomes open/in_review/closed, reviews are
        // stored with their annotations, and old design flags are cleared so
        // goals never wait for design approval again.
        const { serializeSkillItems, hashSkillItems, parseSkillContent } = require('./skills');
        const defaults = require('../agent-defaults');
        db.prepare("UPDATE goals SET design = 0 WHERE design != 0").run();
        db.prepare("UPDATE designs SET status = 'closed' WHERE status = 'approved'").run();
        db.prepare("UPDATE designs SET status = 'open' WHERE status IN ('in_review', 'changes_requested')").run();
        db.prepare("UPDATE goals SET description = ? WHERE title = 'Analyze Requirement' AND status NOT IN ('done','cancelled')").run(
          'Read this raw requirement, split it into the smallest independently testable functional goals, mark which goals must be tested together with testBundle, and add them with add_goals. If the requirement needs UI or frontend design, call design_create with a self-contained HTML design and then call design_review to let the user review it in the blocking design window; apply the returned feedback with design_update and call design_review again until the user closes the window. Then add the implementation goals and complete this goal with complete_goal.'
        );
        const promptRows = db.prepare(`SELECT id, latest_version FROM skills
          WHERE id = 'agent.worker' OR id = 'agent.orch'
             OR id LIKE 'agent.%.worker' OR id LIKE 'agent.%.orch'`).all();
        const changedSkillVersions = new Map();
        const stripSection = (items, title) => {
          const next = [];
          let skipping = false;
          for (const line of items) {
            const text = String(line);
            if (text.trim() === title) { skipping = true; continue; }
            if (skipping && /^##\s+/.test(text.trim())) skipping = false;
            if (!skipping) next.push(line);
          }
          return next;
        };
        for (const row of promptRows) {
          const latest = db.prepare('SELECT * FROM skill_versions WHERE skill_id = ? AND version = ?').get(row.id, row.latest_version);
          const current = latest ? parseSkillContent(latest.content) : [];
          const isOrch = row.id === 'agent.orch' || /\.orch$/.test(row.id);
          let nextItems = stripSection(current, '## Frontend Design');
          nextItems = stripSection(nextItems, '## Shared Goal Board');
          nextItems.push(...defaults.DESIGN_PROMPT_LINES);
          if (isOrch) nextItems.push(...defaults.GOAL_LOOP_PROMPT_LINES);
          if (latest && JSON.stringify(current) === JSON.stringify(nextItems)) continue;
          const nextVersion = Number(row.latest_version) + 1;
          const ts = now();
          db.prepare('INSERT INTO skill_versions (skill_id, version, name, description, content, content_hash, created_at, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
            row.id, nextVersion, latest?.name || (isOrch ? 'Orchestrator' : 'Worker'), latest?.description || '',
            serializeSkillItems(nextItems), hashSkillItems(nextItems), ts, 'blocking design review window: no design goals or approval'
          );
          db.prepare('UPDATE skills SET latest_version = ?, updated_at = ? WHERE id = ?').run(nextVersion, ts, row.id);
          changedSkillVersions.set(row.id, nextVersion);
        }
        if (changedSkillVersions.size) {
          const agentBlocks = db.prepare("SELECT id, skills FROM blocks WHERE kind = 'agent' AND skills IS NOT NULL AND skills != '[]' AND skills != ''").all();
          for (const block of agentBlocks) {
            let refs = [];
            try { refs = JSON.parse(block.skills || '[]'); } catch (_) { refs = []; }
            if (!Array.isArray(refs) || !refs.length) continue;
            let changed = false;
            const nextRefs = refs.map(ref => {
              if (!ref || typeof ref !== 'object') return ref;
              const nextVersion = changedSkillVersions.get(ref.id);
              if (!nextVersion || Number(ref.version) === Number(nextVersion)) return ref;
              changed = true;
              return { ...ref, version: nextVersion };
            });
            if (changed) db.prepare('UPDATE blocks SET skills = ? WHERE id = ?').run(JSON.stringify(nextRefs), block.id);
          }
        }
        const toolRows = db.prepare("SELECT id, tools FROM blocks WHERE kind IN ('agent', 'task', 'group')").all();
        for (const row of toolRows) {
          let tools = [];
          try { tools = JSON.parse(row.tools || '[]'); } catch (_) { tools = []; }
          if (!Array.isArray(tools)) tools = [];
          const current = new Set(tools.map(String));
          let changed = false;
          for (const toolName of defaults.WORKER_TOOLS) {
            if (current.has(toolName)) continue;
            tools.push(toolName);
            current.add(toolName);
            changed = true;
          }
          if (changed) db.prepare('UPDATE blocks SET tools = ? WHERE id = ?').run(JSON.stringify(tools), row.id);
        }
      }
      if (version > 0 && version < 62) {
        // v62: random entity names and flat name-only branches. Workspaces,
        // requirements, goals and work chains each get one noun+6-digits name
        // used directly as the branch leaf tmf/<name>.
        const addColumnIfMissing = (table, column, ddl) => {
          const cols = db.prepare(`PRAGMA table_info(${table})`).all().map(col => col.name);
          if (!cols.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
        };
        addColumnIfMissing('conversations', 'name', "name TEXT NOT NULL DEFAULT ''");
        addColumnIfMissing('raw_requirements', 'name', "name TEXT NOT NULL DEFAULT ''");
        addColumnIfMissing('goals', 'name', "name TEXT NOT NULL DEFAULT ''");
        const names = require('../names');
        const convRows = db.prepare("SELECT id, project_id FROM conversations WHERE name = '' OR name IS NULL ORDER BY created_at ASC, rowid ASC").all();
        for (const row of convRows) {
          db.prepare('UPDATE conversations SET name = ? WHERE id = ?').run(names.uniqueWorkspaceName(row.project_id), row.id);
        }
        const rawRows = db.prepare("SELECT id, project_id FROM raw_requirements WHERE name = '' OR name IS NULL ORDER BY created_at ASC, rowid ASC").all();
        for (const row of rawRows) {
          db.prepare('UPDATE raw_requirements SET name = ? WHERE id = ?').run(names.uniqueRequirementName(row.project_id), row.id);
        }
        const goalRows = db.prepare("SELECT id, project_id FROM goals WHERE name = '' OR name IS NULL ORDER BY created_at ASC, rowid ASC").all();
        for (const row of goalRows) {
          db.prepare('UPDATE goals SET name = ? WHERE id = ?').run(names.uniqueGoalName(row.project_id), row.id);
        }
        const agentRows = db.prepare(`SELECT b.id, b.input_meta, c.project_id FROM blocks b
          JOIN conversations c ON c.id = b.conversation_id
          WHERE b.kind = 'agent' AND (b.parent_block_id IS NULL OR b.parent_block_id = '')`).all();
        for (const row of agentRows) {
          let meta = {};
          try { meta = JSON.parse(row.input_meta || '{}'); } catch (_) { meta = {}; }
          if (!meta || typeof meta !== 'object') continue;
          if (meta.mainChain === true || meta.workspaceMain === true) continue;
          if (String(meta.chainName || '').trim()) continue;
          meta.chainName = names.uniqueChainName(row.project_id);
          db.prepare('UPDATE blocks SET input_meta = ? WHERE id = ?').run(JSON.stringify(meta), row.id);
        }
      }
      if (version > 0 && version < 63) {
        // v63: rebrand SchoolFish/SFH (and older YAH wording) to Too Many Fish / TMF
        // in stored skill prompt versions so existing databases pick up the new name.
        const { serializeSkillItems, hashSkillItems, parseSkillContent } = require('./skills');
        const rebrand = value => String(value)
          .replace(/Harness([\\/]+)SchoolFish/g, (m, sep) => `Harness${sep}TooManyFish`)
          .replace(/schoolfish/g, 'toomanyfish')
          .replace(/SchoolFish/g, 'Too Many Fish')
          .replace(/School Fish/g, 'Too Many Fish')
          .replace(/School-Fish/g, 'Too Many Fish')
          .replace(/SFH/g, 'TMF')
          .replace(/Sfh/g, 'Tmf')
          .replace(/sfh/g, 'tmf')
          .replace(/YAH/g, 'TMF')
          .replace(/Yah/g, 'Tmf')
          .replace(/yah/g, 'tmf');
        const promptRows = db.prepare('SELECT skill_id, version, content FROM skill_versions').all();
        for (const row of promptRows) {
          const current = parseSkillContent(row.content);
          const nextItems = current.map(item => (typeof item === 'string' ? rebrand(item) : item));
          if (JSON.stringify(current) === JSON.stringify(nextItems)) continue;
          db.prepare('UPDATE skill_versions SET content = ?, content_hash = ? WHERE skill_id = ? AND version = ?').run(
            serializeSkillItems(nextItems), hashSkillItems(nextItems), row.skill_id, row.version
          );
        }
      }
      if (version > 0 && version < 64) {
        // v64: switch every built-in Agent Skill (system / env / agent prompt
        // and work summary) to Chinese defaults, explicitly requiring all
        // thinking and user-facing output to be generated in Chinese. Point
        // existing Agent root Blocks at the updated Chinese skill versions.
        const { serializeSkillItems, hashSkillItems, parseSkillContent } = require('./skills');
        const defaults = require('../agent-defaults');
        const templates = new Map();
        for (const def of [...defaults.WORKER_REQUIRED_SKILLS, ...defaults.ORCH_REQUIRED_SKILLS]) templates.set(def.id, def);
        function templateFor(skillId) {
          const id = String(skillId || '');
          if (id === 'agent.worker.system' || id.endsWith('.worker.system')) return templates.get('agent.worker.system');
          if (id === 'agent.worker.env' || id.endsWith('.worker.env')) return templates.get('agent.worker.env');
          if (id === 'agent.worker' || /\.worker$/.test(id)) return templates.get('agent.worker');
          if (id === 'agent.orch.system' || id.endsWith('.orch.system')) return templates.get('agent.orch.system');
          if (id === 'agent.orch.env' || id.endsWith('.orch.env')) return templates.get('agent.orch.env');
          if (id === 'agent.orch' || /\.orch$/.test(id)) return templates.get('agent.orch');
          return null;
        }
        const rows = db.prepare('SELECT id, latest_version FROM skills').all();
        for (const row of rows) {
          let target = null;
          if (/\.work-summary$/.test(row.id)) {
            const role = /(?:^|\.)orch\.work-summary$/.test(row.id) ? 'orch' : 'worker';
            const def = defaults.summarySkillFor(role);
            target = { name: def.name, description: def.description, content: def.content };
          } else {
            const def = templateFor(row.id);
            if (def) target = { name: def.name, description: def.description || '', content: def.content };
          }
          if (!target) continue;
          const latest = db.prepare('SELECT * FROM skill_versions WHERE skill_id = ? AND version = ?').get(row.id, row.latest_version);
          const current = latest ? parseSkillContent(latest.content) : [];
          const nextContent = Array.isArray(target.content) ? target.content : String(target.content || '').split(/\r?\n/);
          if (latest
            && JSON.stringify(current) === JSON.stringify(nextContent)
            && latest.name === target.name
            && latest.description === target.description) continue;
          const version = Number(row.latest_version) + 1;
          const ts = now();
          db.prepare('INSERT INTO skill_versions (skill_id, version, name, description, content, content_hash, created_at, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
            row.id, version, target.name, target.description, serializeSkillItems(nextContent), hashSkillItems(nextContent), ts,
            'Chinese default prompts: all thinking and output in Chinese'
          );
          db.prepare('UPDATE skills SET latest_version = ?, updated_at = ? WHERE id = ?').run(version, ts, row.id);
        }
        const latestVersionOf = db.prepare('SELECT latest_version FROM skills WHERE id = ?');
        const agentBlocks = db.prepare("SELECT id, skills FROM blocks WHERE kind = 'agent' AND skills IS NOT NULL AND skills != '[]' AND skills != ''").all();
        for (const block of agentBlocks) {
          let refs = [];
          try { refs = JSON.parse(block.skills || '[]'); } catch (_) { refs = []; }
          if (!Array.isArray(refs) || !refs.length) continue;
          let changed = false;
          const nextRefs = refs.map(ref => {
            if (!ref || typeof ref !== 'object') return ref;
            const row = latestVersionOf.get(ref.id);
            if (!row) return ref;
            if (Number(ref.version) === Number(row.latest_version)) return ref;
            changed = true;
            return { ...ref, version: row.latest_version };
          });
          if (changed) db.prepare('UPDATE blocks SET skills = ? WHERE id = ?').run(JSON.stringify(nextRefs), block.id);
        }
      }
      if (version > 0 && version < 65) {
        // v65: workspace chain limit + pull-request style requirement merge
        // pipeline (workspace chain merges, exclusive main merge, main sync).
        const addCol = (table, col, ddl) => {
          const cols = db.prepare(`PRAGMA table_info(${table})`).all().map(item => item.name);
          if (!cols.includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
        };
        addCol('conversations', 'chain_limit', 'chain_limit INTEGER NOT NULL DEFAULT 3');
        addCol('requirement_merges', 'stage', "stage TEXT NOT NULL DEFAULT 'queued'");
        addCol('requirement_merges', 'main_request_id', "main_request_id TEXT NOT NULL DEFAULT ''");
        addCol('requirement_merges', 'started_at', 'started_at INTEGER');
        addCol('requirement_merge_workspaces', 'chain_ids', "chain_ids TEXT NOT NULL DEFAULT '[]'");
        addCol('requirement_merge_workspaces', 'sync_request_id', "sync_request_id TEXT NOT NULL DEFAULT ''");
        addCol('requirement_merge_workspaces', 'sync_task_block_id', "sync_task_block_id TEXT NOT NULL DEFAULT ''");
        addCol('requirement_merge_workspaces', 'sync_status', "sync_status TEXT NOT NULL DEFAULT ''");
        addCol('requirement_merge_workspaces', 'sync_error', "sync_error TEXT NOT NULL DEFAULT ''");
        addCol('requirement_merge_workspaces', 'synced_at', 'synced_at INTEGER');
        db.exec(`UPDATE requirement_merges SET stage = CASE
          WHEN status = 'done' THEN 'done'
          WHEN status = 'error' THEN 'error'
          WHEN status = 'in_progress' THEN 'main_merge'
          ELSE 'queued' END
          WHERE stage = '' OR stage = 'queued' AND status != 'pending'`);
        // Refresh the Orchestrator Shared Goal Board prompt section for the
        // dispatcher + Pull Request merge workflow.
        const { serializeSkillItems, hashSkillItems, parseSkillContent } = require('./skills');
        const defaults = require('../agent-defaults');
        const promptRows = db.prepare(`SELECT id, latest_version FROM skills
          WHERE id = 'agent.orch' OR id LIKE 'agent.%.orch'`).all();
        const changedVersions = new Map();
        for (const row of promptRows) {
          const latest = db.prepare('SELECT * FROM skill_versions WHERE skill_id = ? AND version = ?').get(row.id, row.latest_version);
          const current = latest ? parseSkillContent(latest.content) : [];
          const next = [];
          let skipping = false;
          for (const line of current) {
            const text = String(line);
            if (text.trim() === '## 共享目标看板') { skipping = true; continue; }
            if (skipping && /^##\s+/.test(text.trim())) skipping = false;
            if (!skipping) next.push(line);
          }
          next.push(...defaults.GOAL_LOOP_PROMPT_LINES);
          if (latest && JSON.stringify(current) === JSON.stringify(next)) continue;
          const version = Number(row.latest_version) + 1;
          const ts = now();
          db.prepare('INSERT INTO skill_versions (skill_id, version, name, description, content, content_hash, created_at, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
            row.id, version, latest?.name || 'Orchestrator 提示词', latest?.description || '',
            serializeSkillItems(next), hashSkillItems(next), ts, 'goal dispatcher + pull request merge workflow'
          );
          db.prepare('UPDATE skills SET latest_version = ?, updated_at = ? WHERE id = ?').run(version, ts, row.id);
          changedVersions.set(row.id, version);
        }
        if (changedVersions.size) {
          const agentBlocks = db.prepare("SELECT id, skills FROM blocks WHERE kind = 'agent' AND skills IS NOT NULL AND skills != '[]' AND skills != ''").all();
          for (const block of agentBlocks) {
            let refs = [];
            try { refs = JSON.parse(block.skills || '[]'); } catch (_) { refs = []; }
            if (!Array.isArray(refs) || !refs.length) continue;
            let changed = false;
            const nextRefs = refs.map(ref => {
              if (!ref || typeof ref !== 'object') return ref;
              const version = changedVersions.get(ref.id);
              if (!version || Number(ref.version) === Number(version)) return ref;
              changed = true;
              return { ...ref, version };
            });
            if (changed) db.prepare('UPDATE blocks SET skills = ? WHERE id = ?').run(JSON.stringify(nextRefs), block.id);
          }
        }
      }
      if (version > 0 && version < 66) {
        // v66: make sure the Orchestrator Shared Goal Board section is unique
        // and reflects the final dispatcher-owned single-assignment workflow.
        // Older prompts used either heading; strip every copy before appending once.
        const { serializeSkillItems, hashSkillItems, parseSkillContent } = require('./skills');
        const defaults = require('../agent-defaults');
        const promptRows = db.prepare(`SELECT id, latest_version FROM skills
          WHERE id = 'agent.orch' OR id LIKE 'agent.%.orch'`).all();
        const changedVersions = new Map();
        const goalHeadings = new Set(['## 共享目标看板', '## 目标循环', '## 共享目标板', '## Shared Goal Board']);
        for (const row of promptRows) {
          const latest = db.prepare('SELECT * FROM skill_versions WHERE skill_id = ? AND version = ?').get(row.id, row.latest_version);
          const current = latest ? parseSkillContent(latest.content) : [];
          const next = [];
          let skipping = false;
          for (const line of current) {
            const text = String(line).trim();
            if (goalHeadings.has(text)) { skipping = true; continue; }
            if (skipping && /^##\s+/.test(text)) skipping = false;
            if (!skipping) next.push(line);
          }
          next.push(...defaults.GOAL_LOOP_PROMPT_LINES);
          if (latest && JSON.stringify(current) === JSON.stringify(next)) continue;
          const version = Number(row.latest_version) + 1;
          const ts = now();
          db.prepare('INSERT INTO skill_versions (skill_id, version, name, description, content, content_hash, created_at, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
            row.id, version, latest?.name || 'Orchestrator 提示词', latest?.description || '',
            serializeSkillItems(next), hashSkillItems(next), ts, 'single-assignment goal workflow prompt refresh'
          );
          db.prepare('UPDATE skills SET latest_version = ?, updated_at = ? WHERE id = ?').run(version, ts, row.id);
          changedVersions.set(row.id, version);
        }
        if (changedVersions.size) {
          const agentBlocks = db.prepare("SELECT id, skills FROM blocks WHERE kind = 'agent' AND skills IS NOT NULL AND skills != '[]' AND skills != ''").all();
          for (const block of agentBlocks) {
            let refs = [];
            try { refs = JSON.parse(block.skills || '[]'); } catch (_) { refs = []; }
            if (!Array.isArray(refs) || !refs.length) continue;
            let changed = false;
            const nextRefs = refs.map(ref => {
              if (!ref || typeof ref !== 'object') return ref;
              const version = changedVersions.get(ref.id);
              if (!version || Number(ref.version) === Number(version)) return ref;
              changed = true;
              return { ...ref, version };
            });
            if (changed) db.prepare('UPDATE blocks SET skills = ? WHERE id = ?').run(JSON.stringify(nextRefs), block.id);
          }
        }
      }
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch (_) {}
      throw error;
    }
  }
}

function seedBuiltinSkills(db, ts) {
  const { serializeSkillItems, hashSkillItems } = require('./skills');
  const { WORKER_REQUIRED_SKILLS, ORCH_REQUIRED_SKILLS, SUMMARY_SKILLS } = require('../agent-defaults');
  const entries = [
    ...WORKER_REQUIRED_SKILLS.map(skill => ({ skill, owner: 'worker' })),
    ...ORCH_REQUIRED_SKILLS.map(skill => ({ skill, owner: 'orch' })),
    ...SUMMARY_SKILLS.map(skill => ({ skill, owner: skill.agentId || 'worker' })),
  ];
  for (const { skill, owner } of entries) {
    const exists = db.prepare('SELECT id FROM skills WHERE id = ?').get(skill.id);
    if (exists) continue;
    const items = Array.isArray(skill.content) ? skill.content : [String(skill.content || '')];
    db.prepare('INSERT INTO skills (id, latest_version, status, owner_agent_id, is_required, created_at, updated_at) VALUES (?, 1, \'active\', ?, 1, ?, ?)').run(skill.id, owner, ts, ts);
    db.prepare('INSERT INTO skill_versions (skill_id, version, name, description, content, content_hash, created_at, note) VALUES (?, 1, ?, ?, ?, ?, ?, ?)').run(
      skill.id, skill.name, skill.description || '', serializeSkillItems(items), hashSkillItems(items), ts, 'built-in seed'
    );
  }
}

function seedDefaults() {
  const db = getDb();
  const ts = now();
  seedBuiltinSkills(db, ts);
  // A brand-new database starts with no normal projects. RHSI is ensured
  // separately by server/rhsi.js.
}

module.exports = { ensureSchema, seedDefaults, SCHEMA_VERSION };
