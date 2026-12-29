'use strict';

const lifecycle = require('./lifecycle');
const memory = require('../memory');
const submit = require('./submit');
const events = require('./events');
const pipeline = require('../worktree-pipeline');
const mergeManager = require('../merge-manager');
const groupManager = require('../group-manager');

function init() {
  memory.init();
  pipeline.init();
  groupManager.init();
  lifecycle.init();
  mergeManager.init();
}

module.exports = {
  init,
  createTask: submit.createTask,
  addAgentNode: submit.addAgentNode,
  createRequirement: submit.createRequirement,
  createCompactBlock: submit.createCompactBlock,
  submitBlock: submit.submitBlock,
  resolveBlock: lifecycle.resolveBlock,
  cancelBlock: lifecycle.cancelBlock,
  terminateBlock: lifecycle.terminateBlock,
  pauseBlock: lifecycle.pauseBlock,
  restartBlock: lifecycle.restartBlock,
  redispatchBlock: lifecycle.redispatchBlock,
  deleteBlock: lifecycle.deleteBlock,
  subscribe: events.subscribe,
  publish: events.publish,
};
