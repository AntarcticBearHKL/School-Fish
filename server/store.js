'use strict';

// Store facade: opens SQLite, applies the schema and re-exports the small
// domain repositories under server/db/*. Each repository owns one concern.
const connection = require('./db/connection');
const schema = require('./db/schema');
const projects = require('./db/projects');
const conversations = require('./db/conversations');
const blocks = require('./db/blocks');
const calls = require('./db/calls');
const notifications = require('./db/notifications');
const skills = require('./db/skills');
const memory = require('./db/memory');
const automations = require('./db/automations');
const sandbox = require('./db/sandbox');

function init(dir) {
  connection.open(dir);
  schema.ensureSchema();
  schema.seedDefaults();
  return api;
}

function close() {
  connection.close();
}

const api = {
  init,
  close,
  dataPath: connection.dataPath,
  loadSettings: connection.loadSettings,
  saveSettings: connection.saveSettings,
  hashContent: connection.hashContent,
  ...projects,
  ...conversations,
  ...blocks,
  ...calls,
  ...notifications,
  ...skills,
  ...memory,
  ...automations,
  ...sandbox,
};

module.exports = api;
