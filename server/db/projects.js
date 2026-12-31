'use strict';

const { getDb, now, newId, clip, parseArray, parseObject } = require('./connection');
const { normalizeEnv, validateEnv, defaultEnvForProject, mergeDefaultEnv } = require('../env');
const projectLayout = require('../project-layout');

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

function listProjects() {
  const db = getDb();
  const rows = db.prepare('SELECT * FROM projects ORDER BY sort_order ASC, created_at ASC').all();
  const allProjects = rows.map(projectFromRow);
  return allProjects.map(project => {
    const roots = db.prepare(`
      SELECT c.id AS conversation_id, c.title, c.status AS requirement_status, c.requirement_input,
             c.rhsi_scope, c.rhsi_meta,
             c.created_at AS conversation_created_at, c.updated_at AS conversation_updated_at
      FROM conversations c
      WHERE c.project_id = ?
      ORDER BY c.created_at ASC, c.rowid ASC
    `).all(project.id);
    project.roots = roots.map(r => {
      let branch = '';
      try {
        const agentRow = db.prepare("SELECT input_meta FROM blocks WHERE conversation_id = ? AND kind = 'agent' AND parent_block_id IS NULL ORDER BY seq ASC LIMIT 1").get(r.conversation_id);
        const meta = agentRow ? JSON.parse(agentRow.input_meta || '{}') : {};
        branch = String(meta.worktreeBranch || (meta.worktreeId ? `yah/${meta.worktreeId}` : ''));
      } catch (_) {}
      const isWorkspace = project.kind !== 'rhsi';
      const workspaceInfo = isWorkspace
        ? {
            workspaceDir: projectLayout.conversationWorkspaceDir(project, { id: r.conversation_id, title: r.title || '' }, allProjects),
            workspaceBranch: projectLayout.conversationWorkspaceBranch({ id: r.conversation_id }),
          }
        : {};
      return {
        id: r.conversation_id,
        conversationId: r.conversation_id,
        title: r.title || '未命名',
        branch,
        ...workspaceInfo,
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

// RHSI is a fixed, system-managed project whose directory is the YAH install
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
