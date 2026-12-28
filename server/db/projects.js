'use strict';

const { getDb, now, newId, clip, parseArray } = require('./connection');
const { normalizeEnv, validateEnv, defaultEnvForProject, mergeDefaultEnv } = require('../env');

function projectFromRow(row) {
  if (!row) return null;
  const directories = parseArray(row.directories, []);
  return {
    id: row.id,
    name: row.name,
    directories,
    env: mergeDefaultEnv(normalizeEnv(parseArray(row.env, [])), { name: row.name, directories }),
    mainBranch: row.main_branch || '',
    verifyCommand: row.verify_command || '',
    sortOrder: row.sort_order,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function activeMergeCount(projectId) {
  try {
    const row = getDb().prepare("SELECT COUNT(*) AS n FROM merge_jobs WHERE project_id = ? AND status IN ('queued','running','conflict')").get(projectId);
    return Number(row?.n) || 0;
  } catch (_) {
    return 0;
  }
}

function listProjects() {
  const db = getDb();
  const rows = db.prepare('SELECT * FROM projects ORDER BY sort_order ASC, created_at ASC').all();
  return rows.map(row => {
    const project = projectFromRow(row);
    const roots = db.prepare(`
      SELECT c.id AS conversation_id, c.title, c.status AS requirement_status, c.requirement_input,
             c.created_at AS conversation_created_at, c.updated_at AS conversation_updated_at
      FROM conversations c
      WHERE c.project_id = ?
      ORDER BY c.created_at ASC
    `).all(row.id);
    project.roots = roots.map(r => {
      let branch = '';
      try {
        const agentRow = db.prepare("SELECT input_meta FROM blocks WHERE conversation_id = ? AND kind = 'agent' AND parent_block_id IS NULL ORDER BY seq ASC LIMIT 1").get(r.conversation_id);
        const meta = agentRow ? JSON.parse(agentRow.input_meta || '{}') : {};
        branch = String(meta.worktreeBranch || (meta.worktreeId ? `yah/${meta.worktreeId}` : ''));
      } catch (_) {}
      return {
        id: r.conversation_id,
        conversationId: r.conversation_id,
        title: r.title || '未命名',
        branch,
        status: r.requirement_status || 'done',
        requirementStatus: r.requirement_status || 'done',
        requirementInput: r.requirement_input || '',
        createdAt: r.conversation_created_at,
        updatedAt: r.conversation_updated_at,
      };
    });
    project.mergeActive = activeMergeCount(row.id);
    return project;
  });
}

function getProject(id) {
  return projectFromRow(getDb().prepare('SELECT * FROM projects WHERE id = ?').get(id));
}

function createProject({ name, directories } = {}) {
  const db = getDb();
  const cleanName = clip(name, 120).trim() || 'Untitled';
  const dirs = [...new Set((Array.isArray(directories) ? directories : []).map(d => String(d || '').trim()).filter(Boolean))].slice(0, 20);
  const env = defaultEnvForProject({ name: cleanName, directories: dirs });
  const ts = now();
  const sort = Number(db.prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM projects').get().n) || 0;
  const pid = newId('prj');
  db.prepare('INSERT INTO projects (id, name, directories, env, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    pid, cleanName, JSON.stringify(dirs), JSON.stringify(env), sort, ts, ts
  );
  return getProject(pid);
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
  try { db.prepare('DELETE FROM merge_jobs WHERE project_id = ?').run(id); } catch (_) {}
  return db.prepare('DELETE FROM projects WHERE id = ?').run(id).changes > 0;
}

module.exports = { listProjects, getProject, createProject, updateProject, updateProjectMainBranch, updateProjectEnv, deleteProject };
