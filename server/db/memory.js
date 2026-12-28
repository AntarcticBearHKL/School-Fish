'use strict';

const { getDb, now, parseObject } = require('./connection');

function emptyStructure() {
  return { root: '', path: '', topCount: 0, nodes: [] };
}

function emptyMemoryData() {
  return { goal: '', goalSource: '', items: [], decisions: [], keyInfo: [], structure: emptyStructure() };
}

function normalizeStructure(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    root: String(source.root || ''),
    path: String(source.path || ''),
    topCount: Number(source.topCount) || 0,
    nodes: Array.isArray(source.nodes) ? source.nodes : [],
  };
}

function normalizeMemoryData(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : parseObject(raw, {});
  return {
    goal: String(source.goal || ''),
    goalSource: String(source.goalSource || ''),
    items: Array.isArray(source.items) ? source.items : [],
    decisions: Array.isArray(source.decisions) ? source.decisions : [],
    keyInfo: Array.isArray(source.keyInfo) ? source.keyInfo.map(String) : [],
    structure: normalizeStructure(source.structure),
  };
}

function getProjectMemoryRow(projectId) {
  const row = getDb().prepare('SELECT * FROM project_memory WHERE project_id = ?').get(projectId);
  if (!row) return { projectId, version: 0, data: emptyMemoryData(), updatedAt: 0 };
  return { projectId, version: Number(row.version) || 0, data: normalizeMemoryData(row.data), updatedAt: row.updated_at };
}

function saveProjectMemory(projectId, version, data, updatedAt = now()) {
  getDb().prepare(`
    INSERT INTO project_memory (project_id, version, data, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(project_id) DO UPDATE SET version = excluded.version, data = excluded.data, updated_at = excluded.updated_at
  `).run(projectId, version, JSON.stringify(normalizeMemoryData(data)), updatedAt);
  return getProjectMemoryRow(projectId);
}

module.exports = { emptyStructure, emptyMemoryData, normalizeMemoryData, getProjectMemoryRow, saveProjectMemory };
