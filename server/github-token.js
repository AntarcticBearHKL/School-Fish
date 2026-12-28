'use strict';

const store = require('./store');

/**
 * Resolve the GitHub token from settings first, then process environment.
 * The token is only used for GitHub requests and shell subprocess environment;
 * it is never returned to the model or exposed through settings responses.
 */
function resolveToken(settings) {
  let configured = '';
  try {
    const current = settings && typeof settings === 'object' ? settings : store.loadSettings();
    configured = String(current.githubToken || '').trim();
  } catch (_) { configured = ''; }
  if (configured) return { token: configured, source: 'settings' };
  const env = String(process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '').trim();
  if (env) return { token: env, source: 'env' };
  return { token: '', source: 'none' };
}

module.exports = { resolveToken };
