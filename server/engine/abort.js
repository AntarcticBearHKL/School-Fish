'use strict';

// Abort reason used when a node is paused (as opposed to cancelled). It is a
// real AbortError-shaped object so fetch / undici abort paths treat it like a
// normal abort instead of rejecting internal promises with a bare string.
function pauseReason() {
  const error = new Error('paused');
  error.name = 'AbortError';
  error.code = 'SFH_PAUSE';
  return error;
}

function isPauseSignal(signal) {
  return signal?.reason?.code === 'SFH_PAUSE';
}

// Abort reason used when the user terminates a node from its toolbar. Unlike
// pause/cancel, termination cuts the output and records a completed Block.
function terminateReason() {
  const error = new Error('terminated');
  error.name = 'AbortError';
  error.code = 'SFH_TERMINATE';
  return error;
}

function isTerminateSignal(signal) {
  return signal?.reason?.code === 'SFH_TERMINATE';
}

module.exports = { pauseReason, isPauseSignal, terminateReason, isTerminateSignal };
