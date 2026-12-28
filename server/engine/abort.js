'use strict';

// Abort reason used when a node is paused (as opposed to cancelled). It is a
// real AbortError-shaped object so fetch / undici abort paths treat it like a
// normal abort instead of rejecting internal promises with a bare string.
function pauseReason() {
  const error = new Error('paused');
  error.name = 'AbortError';
  error.code = 'YAH_PAUSE';
  return error;
}

function isPauseSignal(signal) {
  return signal?.reason?.code === 'YAH_PAUSE';
}

module.exports = { pauseReason, isPauseSignal };
