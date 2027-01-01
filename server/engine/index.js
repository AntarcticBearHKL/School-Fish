'use strict';

const lifecycle = require('./lifecycle');
const submit = require('./submit');
const events = require('./events');
const groupManager = require('../group-manager');

function init() {
  groupManager.init();
  lifecycle.init();
  setImmediate(() => {
    try { require('../goal-loop').resumeOpenLoops(); } catch (error) {
      console.error('goal loop resume failed:', error?.message || error);
    }
  });
}

module.exports = {
  init,
  createTask: submit.createTask,
  addAgentNode: submit.addAgentNode,
  configureProjectWorkspaces: submit.configureProjectWorkspaces,
  createRequirement: submit.createRequirement,
  submitRawRequirement: submit.submitRawRequirement,
  createCompactBlock: submit.createCompactBlock,
  submitBlock: submit.submitBlock,
  forkTaskFromBlock: submit.forkTaskFromBlock,
  resolveBlock: lifecycle.resolveBlock,
  cancelBlock: lifecycle.cancelBlock,
  terminateBlock: lifecycle.terminateBlock,
  pauseBlock: lifecycle.pauseBlock,
  restartBlock: lifecycle.restartBlock,
  redispatchBlock: lifecycle.redispatchBlock,
  deleteBlock: lifecycle.deleteBlock,
  subscribe: events.subscribe,
  publish: events.publish,
  scheduleProjects: events.scheduleProjects,
};
