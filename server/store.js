'use strict';

// Store facade: opens SQLite, applies the schema and re-exports the small
// domain repositories under server/db/*. Each repository owns one concern.
const connection = require('./db/connection');
const schema = require('./db/schema');
const projects = require('./db/projects');
const conversations = require('./db/conversations');
const blocks = require('./db/blocks');
const asks = require('./db/asks');
const knowledge = require('./db/knowledge');
const memories = require('./db/memories');
const goals = require('./db/goals');
const requirementMerges = require('./db/requirement-merges');
const designs = require('./db/designs');
const calls = require('./db/calls');
const notifications = require('./db/notifications');
const skills = require('./db/skills');
const automations = require('./db/automations');
const sandbox = require('./db/sandbox');
const mainChainRequests = require('./db/main-chain-requests');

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
  ...asks,
  ...knowledge,
  ...memories,
  ...goals,
  ...requirementMerges,
  ...designs,
  ...calls,
  ...notifications,
  ...skills,
  ...automations,
  ...sandbox,
  ...mainChainRequests,
};

module.exports = api;
