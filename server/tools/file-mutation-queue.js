'use strict';

// Serialize file mutations targeting the same file while allowing different
// files to be edited in parallel (ported from Pi's file-mutation-queue).
const fs = require('node:fs/promises');
const path = require('node:path');

const queues = new Map();

function keyFor(filePath) {
  const resolved = path.resolve(String(filePath || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

async function queueKey(filePath) {
  const resolved = path.resolve(String(filePath || ''));
  try {
    return keyFor(await fs.realpath(resolved));
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return keyFor(resolved);
    throw error;
  }
}

async function withFileMutationQueue(filePath, fn) {
  const key = await queueKey(filePath);
  const previous = queues.get(key) || Promise.resolve();
  let release;
  const current = new Promise(resolve => { release = resolve; });
  const tail = previous.then(() => current);
  queues.set(key, tail);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (queues.get(key) === tail) queues.delete(key);
  }
}

async function withFileMutationQueues(filePaths, fn) {
  const list = Array.isArray(filePaths) ? filePaths : [filePaths];
  const unique = [...new Set(list.map(item => String(item || '')).filter(Boolean))];
  if (unique.length <= 1) return withFileMutationQueue(unique[0] || '', fn);
  // Multi-path edits are rare; lock all keys in sorted order to avoid deadlocks.
  const entries = [];
  for (const filePath of unique) entries.push({ filePath, key: await queueKey(filePath) });
  entries.sort((a, b) => a.key.localeCompare(b.key));
  const run = async (index) => {
    if (index >= entries.length) return fn();
    return withFileMutationQueue(entries[index].filePath, () => run(index + 1));
  };
  return run(0);
}

module.exports = { withFileMutationQueue, withFileMutationQueues };
