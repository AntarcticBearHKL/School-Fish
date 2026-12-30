'use strict';

const { getDb, now, clip, str, hashContent } = require('./connection');

/**
 * Skills are ordered lists of strings (one rule per item). Keeping the list
 * structured lets every add / update / delete be a small atomic operation that
 * still produces an immutable whole-skill version snapshot.
 */
function toSkillItems(value) {
  if (Array.isArray(value)) {
    return value
      .map(item => str(item).trim())
      .filter(Boolean);
  }
  if (typeof value === 'string') {
    return value
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean);
  }
  return [];
}

function serializeSkillItems(items) {
  return JSON.stringify(Array.isArray(items) ? items : []);
}

function parseSkillContent(raw) {
  if (Array.isArray(raw)) return toSkillItems(raw);
  const text = str(raw);
  if (!text.trim()) return [];
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) return toSkillItems(parsed);
  } catch (_) { /* legacy plain-text skill content */ }
  return toSkillItems(text);
}

function hashSkillItems(items) {
  return hashContent(serializeSkillItems(items));
}

function sameItems(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, index) => item === b[index]);
}

function skillFromRows(skillRow, versionRow) {
  if (!skillRow || !versionRow) return null;
  return {
    id: skillRow.id,
    latestVersion: skillRow.latest_version,
    status: skillRow.status,
    ownerAgentId: skillRow.owner_agent_id || null,
    required: !!skillRow.is_required,
    version: versionRow.version,
    name: versionRow.name,
    description: versionRow.description,
    content: parseSkillContent(versionRow.content),
    contentHash: versionRow.content_hash,
    note: versionRow.note || '',
    createdAt: versionRow.created_at,
    updatedAt: skillRow.updated_at,
  };
}

function getSkill(id, version) {
  const db = getDb();
  const skillRow = db.prepare('SELECT * FROM skills WHERE id = ?').get(id);
  if (!skillRow) return null;
  const ver = version != null ? Number(version) : skillRow.latest_version;
  const versionRow = db.prepare('SELECT * FROM skill_versions WHERE skill_id = ? AND version = ?').get(id, ver);
  return skillFromRows(skillRow, versionRow);
}

function listSkillVersions(id) {
  const rows = getDb().prepare(`
    SELECT v.*, s.status, s.latest_version, s.updated_at AS skill_updated_at
    FROM skill_versions v JOIN skills s ON s.id = v.skill_id
    WHERE v.skill_id = ? ORDER BY v.version ASC
  `).all(id);
  return rows.map(r => ({
    id: r.skill_id, version: r.version, name: r.name, description: r.description, content: parseSkillContent(r.content),
    contentHash: r.content_hash, note: r.note || '', createdAt: r.created_at,
    latestVersion: r.latest_version, status: r.status,
  }));
}

// Every skill belongs to an agent. No option lists every skill (used for
// bootstrap/skill-version resolution); { agentId } lists that agent's skills.
function listSkills(includeDeprecated = false, options = {}) {
  const where = [];
  const params = [];
  if (!includeDeprecated) where.push("status = 'active'");
  if (options.agentId) {
    where.push('owner_agent_id = ?');
    params.push(String(options.agentId));
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const rows = getDb().prepare(`SELECT id FROM skills ${clause} ORDER BY id ASC`).all(...params);
  return rows.map(r => getSkill(r.id)).filter(Boolean);
}

function insertSkillVersion(id, current, next) {
  const db = getDb();
  const version = current.latestVersion + 1;
  const ts = now();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('INSERT INTO skill_versions (skill_id, version, name, description, content, content_hash, created_at, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      id, version, next.name, next.description, serializeSkillItems(next.content), hashSkillItems(next.content), ts, clip(next.note, 500)
    );
    db.prepare('UPDATE skills SET latest_version = ?, updated_at = ? WHERE id = ?').run(version, ts, id);
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch (_) {}
    throw error;
  }
  return { ...getSkill(id), changed: true };
}

function createSkill({ id: requestedId, name, description = '', content, note = '', agentId = null, required = false } = {}) {
  if (!agentId) throw Object.assign(new Error('agentId is required'), { status: 400 });
  const db = getDb();
  const sid = clip(requestedId || '').trim() || `skill.${require('node:crypto').randomUUID().slice(0, 8)}`;
  if (!/^[A-Za-z0-9._-]+$/.test(sid)) throw Object.assign(new Error('invalid skill id'), { status: 400 });
  if (db.prepare('SELECT id FROM skills WHERE id = ?').get(sid)) throw Object.assign(new Error('skill id already exists'), { status: 409 });
  const cleanName = clip(name, 120).trim() || sid;
  const items = toSkillItems(content);
  if (!items.length) throw Object.assign(new Error('content is required'), { status: 400 });
  const ts = now();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare("INSERT INTO skills (id, latest_version, status, owner_agent_id, is_required, created_at, updated_at) VALUES (?, 1, 'active', ?, ?, ?, ?)").run(sid, agentId || null, required ? 1 : 0, ts, ts);
    db.prepare('INSERT INTO skill_versions (skill_id, version, name, description, content, content_hash, created_at, note) VALUES (?, 1, ?, ?, ?, ?, ?, ?)').run(
      sid, cleanName, clip(description, 500), serializeSkillItems(items), hashSkillItems(items), ts, clip(note, 500)
    );
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch (_) {}
    throw error;
  }
  return getSkill(sid);
}

function updateSkill(id, patch = {}) {
  const current = getSkill(id);
  if (!current) return null;
  const next = {
    name: patch.name !== undefined ? (clip(patch.name, 120).trim() || current.name) : current.name,
    description: patch.description !== undefined ? clip(patch.description, 500) : current.description,
    content: patch.content !== undefined ? toSkillItems(patch.content) : current.content,
    note: patch.note !== undefined ? clip(patch.note, 500) : '',
  };
  if (patch.content !== undefined && !next.content.length) throw Object.assign(new Error('content is required'), { status: 400 });
  if (next.name === current.name && next.description === current.description && sameItems(next.content, current.content)) {
    return { ...current, changed: false };
  }
  return insertSkillVersion(id, current, { ...next, content: next.content });
}

function normalizeItemText(text) {
  const item = str(text).trim();
  if (!item) throw Object.assign(new Error('item text is required'), { status: 400 });
  return item;
}

function parseItemIndex(raw) {
  const text = String(raw ?? '').trim();
  if (!/^\d+$/.test(text)) throw Object.assign(new Error('invalid item index'), { status: 400 });
  return Number(text);
}

function addSkillItem(id, { text, index, note = '' } = {}) {
  const current = getSkill(id);
  if (!current) return null;
  const item = normalizeItemText(text);
  const items = [...current.content];
  let at = items.length;
  if (index !== undefined && index !== null && index !== '') {
    const parsed = Number(index);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > items.length) {
      throw Object.assign(new Error('invalid item index'), { status: 400 });
    }
    at = parsed;
  }
  items.splice(at, 0, item);
  return insertSkillVersion(id, current, {
    name: current.name, description: current.description, content: items, note,
  });
}

function updateSkillItem(id, rawIndex, { text, note = '' } = {}) {
  const current = getSkill(id);
  if (!current) return null;
  const index = parseItemIndex(rawIndex);
  if (index >= current.content.length) throw Object.assign(new Error('skill item not found'), { status: 404 });
  const item = normalizeItemText(text);
  if (current.content[index] === item) return { ...current, changed: false };
  const items = [...current.content];
  items[index] = item;
  return insertSkillVersion(id, current, {
    name: current.name, description: current.description, content: items, note,
  });
}

function deleteSkillItem(id, rawIndex, { note = '' } = {}) {
  const current = getSkill(id);
  if (!current) return null;
  const index = parseItemIndex(rawIndex);
  if (index >= current.content.length) throw Object.assign(new Error('skill item not found'), { status: 404 });
  const items = [...current.content];
  items.splice(index, 1);
  return insertSkillVersion(id, current, {
    name: current.name, description: current.description, content: items, note,
  });
}

function deprecateSkill(id) {
  const current = getSkill(id);
  if (!current) return null;
  if (current.required) throw Object.assign(new Error('required skill cannot be deprecated'), { status: 400 });
  const changed = getDb().prepare("UPDATE skills SET status = 'deprecated', updated_at = ? WHERE id = ?").run(now(), id).changes > 0;
  return changed ? getSkill(id) : null;
}

// Remove every skill (and its immutable versions) owned by the given agents.
// Used when a project is deleted so its two project agents leave no orphans.
function deleteSkillsByOwner(ownerAgentIds) {
  const ids = (Array.isArray(ownerAgentIds) ? ownerAgentIds : [ownerAgentIds]).map(String).filter(Boolean);
  if (!ids.length) return 0;
  const db = getDb();
  const placeholders = ids.map(() => '?').join(',');
  const rows = db.prepare(`SELECT id FROM skills WHERE owner_agent_id IN (${placeholders})`).all(...ids);
  if (!rows.length) return 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    const deleteVersions = db.prepare('DELETE FROM skill_versions WHERE skill_id = ?');
    const deleteSkill = db.prepare('DELETE FROM skills WHERE id = ?');
    for (const row of rows) {
      deleteVersions.run(row.id);
      deleteSkill.run(row.id);
    }
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch (_) {}
    throw error;
  }
  return rows.length;
}

function resolveSkills(refs) {
  const out = [];
  for (const ref of Array.isArray(refs) ? refs : []) {
    const skill = getSkill(ref.id, ref.version);
    if (!skill) continue;
    out.push({ id: skill.id, version: skill.version, name: skill.name, description: skill.description, content: skill.content });
  }
  return out;
}

function validateSkillRefs(refs) {
  if (!Array.isArray(refs)) return [];
  const db = getDb();
  const seen = new Set();
  const resolved = [];
  for (const raw of refs) {
    if (!raw || typeof raw !== 'object') throw Object.assign(new Error('invalid skill reference'), { status: 400 });
    const sid = String(raw.id || '').trim();
    if (!sid) throw Object.assign(new Error('skill id is required'), { status: 400 });
    if (seen.has(sid)) throw Object.assign(new Error(`duplicate skill reference: ${sid}`), { status: 400 });
    seen.add(sid);
    const skillRow = db.prepare('SELECT id, latest_version, status FROM skills WHERE id = ?').get(sid);
    if (!skillRow) throw Object.assign(new Error(`skill not found: ${sid}`), { status: 404 });
    if (skillRow.status === 'deprecated') throw Object.assign(new Error(`skill is deprecated: ${sid}`), { status: 400 });
    const version = raw.version != null ? Number(raw.version) : skillRow.latest_version;
    const versionRow = db.prepare('SELECT version FROM skill_versions WHERE skill_id = ? AND version = ?').get(sid, version);
    if (!versionRow) throw Object.assign(new Error(`skill version not found: ${sid}@${version}`), { status: 404 });
    resolved.push({ id: sid, version });
  }
  return resolved;
}

module.exports = {
  getSkill, listSkills, listSkillVersions, createSkill, updateSkill, deprecateSkill,
  addSkillItem, updateSkillItem, deleteSkillItem, deleteSkillsByOwner,
  resolveSkills, validateSkillRefs,
  toSkillItems, serializeSkillItems, parseSkillContent, hashSkillItems,
};
