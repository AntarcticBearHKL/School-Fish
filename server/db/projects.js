'use strict';

const { getDb, now, newId, clip, parseArray, parseObject } = require('./connection');
const { normalizeEnv, validateEnv, defaultEnvForProject, mergeDefaultEnv } = require('../env');
const projectLayout = require('../project-layout');
const branchNames = require('../branch-names');

function projectFromRow(row) {
  if (!row) return null;
  const directories = parseArray(row.directories, []);
  return {
    id: row.id,
    name: row.name,
    kind: row.kind || 'normal',
    directories,
    env: mergeDefaultEnv(normalizeEnv(parseArray(row.env, [])), { name: row.name, directories }),
    mainBranch: row.main_branch || '',
    verifyCommand: row.verify_command || '',
    sortOrder: row.sort_order,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// One recursive SQL pass computes chain/working counts for every conversation.
// Earlier versions scanned all blocks in JS once per project and then queried
// each root's Agent branch separately (N+1) on every projects refresh.
function chainStatsForConversations(db) {
  const rows = db.prepare(`
    WITH RECURSIVE
      active_blocks(id, conversation_id, parent_id) AS (
        SELECT id, conversation_id, parent_block_id
        FROM blocks
        WHERE kind NOT IN ('agent', 'background', 'compact')
          AND status IN ('queued', 'running', 'waiting')
      ),
      walk(block_id, conversation_id, node_id, parent_id, depth) AS (
        SELECT id, conversation_id, id, parent_id, 0 FROM active_blocks
        UNION ALL
        SELECT w.block_id, w.conversation_id, p.id, p.parent_block_id, w.depth + 1
        FROM walk w JOIN blocks p ON p.id = w.parent_id
        WHERE w.depth < 64
      ),
      working AS (
        SELECT DISTINCT w.conversation_id, r.id AS root_id
        FROM walk w JOIN blocks r ON r.id = w.node_id
        WHERE r.kind = 'agent' AND (r.parent_block_id IS NULL OR r.parent_block_id = '')
          AND COALESCE(json_extract(r.input_meta, '$.mainChain'), 0) != 1
          AND COALESCE(json_extract(r.input_meta, '$.workspaceMain'), 0) != 1
      ),
      root_counts AS (
        SELECT conversation_id, COUNT(*) AS chain_count
        FROM blocks
        WHERE kind = 'agent' AND (parent_block_id IS NULL OR parent_block_id = '')
          AND COALESCE(json_extract(input_meta, '$.mainChain'), 0) != 1
          AND COALESCE(json_extract(input_meta, '$.workspaceMain'), 0) != 1
        GROUP BY conversation_id
      ),
      active_chain_counts AS (
        SELECT conversation_id, COUNT(*) AS active_chain_count
        FROM blocks
        WHERE kind = 'agent' AND (parent_block_id IS NULL OR parent_block_id = '')
          AND COALESCE(json_extract(input_meta, '$.mainChain'), 0) != 1
          AND COALESCE(json_extract(input_meta, '$.workspaceMain'), 0) != 1
          AND COALESCE(json_extract(input_meta, '$.chainStatus'), 'active') NOT IN ('finished', 'merged', 'abandoned')
        GROUP BY conversation_id
      ),
      working_counts AS (
        SELECT conversation_id, COUNT(*) AS working_count
        FROM working
        GROUP BY conversation_id
      )
    SELECT rc.conversation_id, rc.chain_count, COALESCE(wc.working_count, 0) AS working_count,
           COALESCE(ac.active_chain_count, 0) AS active_chain_count
    FROM root_counts rc
    LEFT JOIN working_counts wc ON wc.conversation_id = rc.conversation_id
    LEFT JOIN active_chain_counts ac ON ac.conversation_id = rc.conversation_id
  `).all();
  const stats = new Map();
  for (const row of rows) {
    stats.set(row.conversation_id, {
      chainCount: Math.max(0, Number(row.chain_count) || 0),
      workingChainCount: Math.max(0, Number(row.working_count) || 0),
      activeChainCount: Math.max(0, Number(row.active_chain_count) || 0),
    });
  }
  return stats;
}

function listProjects() {
  const db = getDb();
  const rows = db.prepare('SELECT * FROM projects ORDER BY sort_order ASC, created_at ASC').all();
  const allProjects = rows.map(projectFromRow);
  const conversationRows = db.prepare(`
    SELECT c.id AS conversation_id, c.project_id, c.title, c.name AS conversation_name, c.status AS requirement_status,
           c.requirement_input, c.rhsi_scope, c.rhsi_meta, c.chain_limit,
           c.created_at AS conversation_created_at, c.updated_at AS conversation_updated_at,
           (
             SELECT b.input_meta FROM blocks b
             WHERE b.conversation_id = c.id AND b.kind = 'agent'
               AND (b.parent_block_id IS NULL OR b.parent_block_id = '')
             ORDER BY b.seq ASC LIMIT 1
           ) AS agent_meta
    FROM conversations c
    ORDER BY c.created_at ASC, c.rowid ASC
  `).all();
  const rootsByProject = new Map();
  for (const row of conversationRows) {
    if (!rootsByProject.has(row.project_id)) rootsByProject.set(row.project_id, []);
    rootsByProject.get(row.project_id).push(row);
  }
  const chainStats = chainStatsForConversations(db);
  return allProjects.map(project => {
    const roots = rootsByProject.get(project.id) || [];
    project.roots = roots.map(r => {
      let branch = '';
      try {
        const meta = r.agent_meta ? JSON.parse(r.agent_meta || '{}') : {};
        branch = String(meta.worktreeBranch || (meta.chainName ? branchNames.chainBranch(meta.chainName) : ''));
      } catch (_) {}
      const isWorkspace = project.kind !== 'rhsi';
      const workspaceInfo = isWorkspace
        ? {
            workspaceDir: projectLayout.conversationWorkspaceDir(project, { id: r.conversation_id, title: r.title || '', name: r.conversation_name || '' }, allProjects),
            workspaceBranch: projectLayout.conversationWorkspaceBranch({ id: r.conversation_id, name: r.conversation_name || '' }),
          }
        : {};
      const counts = chainStats.get(r.conversation_id) || { chainCount: 0, workingChainCount: 0, activeChainCount: 0 };
      return {
        id: r.conversation_id,
        conversationId: r.conversation_id,
        title: r.title || 'Untitled',
        name: r.conversation_name || '',
        branch: isWorkspace ? (workspaceInfo.workspaceBranch || branch) : branch,
        chainBranch: branch,
        mainChain: chainStats.get(r.conversation_id)?.mainChain || null,
        ...workspaceInfo,
        chainCount: counts.chainCount,
        workingChainCount: Math.min(counts.chainCount, counts.workingChainCount),
        activeChainCount: Math.min(counts.chainCount, Math.max(0, Number(counts.activeChainCount) || 0)),
        chainLimit: Math.max(1, Number(r.chain_limit) || 3),
        status: r.requirement_status || 'done',
        requirementStatus: r.requirement_status || 'done',
        requirementInput: r.requirement_input || '',
        rhsiScope: r.rhsi_scope || '',
        rhsiMeta: parseObject(r.rhsi_meta, {}),
        createdAt: r.conversation_created_at,
        updatedAt: r.conversation_updated_at,
      };
    });
    return project;
  });
}

function getProject(id) {
  return projectFromRow(getDb().prepare('SELECT * FROM projects WHERE id = ?').get(id));
}

// Lightweight project list (no conversations / blocks) for folder-name
// resolution on hot paths such as per-round tool discovery.
function listProjectIdentities() {
  const rows = getDb().prepare('SELECT id, name, kind, sort_order, created_at FROM projects ORDER BY sort_order ASC, created_at ASC').all();
  return rows.map(row => ({
    id: row.id,
    name: row.name,
    kind: row.kind || 'normal',
    sortOrder: row.sort_order,
    createdAt: row.created_at,
  }));
}

function createProject({ name, directories } = {}) {
  const db = getDb();
  const cleanName = clip(name, 120).trim() || 'Untitled';
  const dirs = [...new Set((Array.isArray(directories) ? directories : []).map(d => String(d || '').trim()).filter(Boolean))].slice(0, 20);
  const env = defaultEnvForProject({ name: cleanName, directories: dirs });
  const ts = now();
  const sort = Number(db.prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM projects').get().n) || 0;
  const pid = newId('prj');
  db.prepare('INSERT INTO projects (id, name, directories, env, kind, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    pid, cleanName, JSON.stringify(dirs), JSON.stringify(env), 'normal', sort, ts, ts
  );
  return getProject(pid);
}

// RHSI is a fixed, system-managed project whose directory is the TMF install
// root so it can inspect and modify the harness itself.
function createRhsiProject({ name = 'RHSI', directories = [] } = {}) {
  const db = getDb();
  const existing = db.prepare("SELECT id FROM projects WHERE kind = 'rhsi' LIMIT 1").get();
  if (existing) return getProject(existing.id);
  const dirs = [...new Set((Array.isArray(directories) ? directories : []).map(d => String(d || '').trim()).filter(Boolean))].slice(0, 20);
  const env = defaultEnvForProject({ name, directories: dirs });
  const ts = now();
  db.prepare('INSERT INTO projects (id, name, directories, env, kind, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    'prj_rhsi', name, JSON.stringify(dirs), JSON.stringify(env), 'rhsi', -1, ts, ts
  );
  return getProject('prj_rhsi');
}

function updateProject(id, patch = {}) {
  const db = getDb();
  const current = getProject(id);
  if (!current) return null;
  const name = patch.name !== undefined ? (clip(patch.name, 120).trim() || current.name) : current.name;
  const directories = patch.directories !== undefined
    ? [...new Set((Array.isArray(patch.directories) ? patch.directories : []).map(d => String(d || '').trim()).filter(Boolean))].slice(0, 20)
    : current.directories;
  const oldDefaults = new Map(defaultEnvForProject(current).map(item => [item.key, item.value]));
  const nextDefaults = new Map(defaultEnvForProject({ name, directories }).map(item => [item.key, item.value]));
  const env = (current.env || []).map(item => {
    if (oldDefaults.has(item.key) && item.value === oldDefaults.get(item.key) && nextDefaults.has(item.key)) {
      return { ...item, value: nextDefaults.get(item.key) };
    }
    return item;
  });
  const verifyCommand = patch.verifyCommand !== undefined
    ? clip(String(patch.verifyCommand ?? ''), 500).trim()
    : current.verifyCommand;
  db.prepare('UPDATE projects SET name = ?, directories = ?, env = ?, verify_command = ?, updated_at = ? WHERE id = ?').run(
    name, JSON.stringify(directories), JSON.stringify(normalizeEnv(env)), verifyCommand, now(), id
  );
  return getProject(id);
}

function updateProjectMainBranch(id, branch) {
  const value = clip(String(branch || ''), 120).trim();
  const db = getDb();
  const current = db.prepare('SELECT main_branch FROM projects WHERE id = ?').get(id);
  if (!current) return null;
  if (current.main_branch !== value) {
    db.prepare('UPDATE projects SET main_branch = ?, updated_at = ? WHERE id = ?').run(value, now(), id);
  }
  return getProject(id);
}

function updateProjectEnv(id, input) {
  const db = getDb();
  const current = getProject(id);
  if (!current) return null;
  const env = validateEnv(input);
  db.prepare('UPDATE projects SET env = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(env), now(), id);
  return getProject(id);
}

function deleteProject(id) {
  const db = getDb();
  return db.prepare("DELETE FROM projects WHERE id = ? AND kind != 'rhsi'").run(id).changes > 0;
}

module.exports = { listProjects, listProjectIdentities, getProject, createProject, createRhsiProject, updateProject, updateProjectMainBranch, updateProjectEnv, deleteProject };
