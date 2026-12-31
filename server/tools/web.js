'use strict';

const { MAX_OUTPUT, truncate } = require('./common');
const githubAuth = require('../github-token');

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36';
const GITHUB_HOSTS = new Set(['api.github.com', 'raw.githubusercontent.com']);

function cleanHtml(s) {
  return s
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

function requestHeaders(url) {
  const headers = { 'user-agent': USER_AGENT };
  let host = '';
  try { host = new URL(String(url)).hostname.toLowerCase(); } catch (_) { host = ''; }
  if (!GITHUB_HOSTS.has(host)) return { headers, github: false, authenticated: false };
  if (host === 'api.github.com') {
    headers.accept = 'application/vnd.github+json';
    headers['x-github-api-version'] = '2022-11-28';
  }
  const { token } = githubAuth.resolveToken();
  if (token) headers.authorization = `Bearer ${token}`;
  return { headers, github: true, authenticated: !!token };
}

function githubRateLimitMessage(res, authenticated, detail) {
  const remaining = res.headers.get('x-ratelimit-remaining');
  const reset = Number(res.headers.get('x-ratelimit-reset'));
  const retryAfter = res.headers.get('retry-after');
  const limited = res.status === 429
    || (res.status === 403 && (retryAfter != null || remaining === '0' || /rate limit|secondary rate|abuse/i.test(detail)));
  if (!limited) return '';
  const parts = [`GitHub API rate limit (HTTP ${res.status}${remaining != null ? `, remaining ${remaining}` : ''}`];
  if (retryAfter) parts.push(`Retry-After ${retryAfter}s`);
  else if (Number.isFinite(reset) && reset > 0) parts.push(`resets at ${new Date(reset * 1000).toLocaleString()}`);
  const hint = authenticated
    ? 'The current token quota is exhausted; try again later.'
    : 'Unauthenticated requests are limited per IP (REST 60/hour, search 10/minute); configure a GitHub Token in Settings (5,000/hour).';
  return `${parts.join(', ')}). ${hint}`;
}

async function responseError(res, { github, authenticated, host }) {
  let detail = '';
  try {
    const text = await res.text();
    try {
      const parsed = JSON.parse(text);
      detail = String(parsed?.message || parsed?.error || '').trim();
    } catch (_) {
      detail = text.replace(/\s+/g, ' ').trim();
    }
  } catch (_) { /* ignore unreadable body */ }
  if (github && host === 'api.github.com') {
    const limited = githubRateLimitMessage(res, authenticated, detail);
    if (limited) return new Error(limited);
  }
  return new Error(`HTTP ${res.status}${detail ? `: ${detail.slice(0, 240)}` : ''}`);
}

const webfetch = {
  name: 'webfetch',
  description: 'Fetch an http/https page and convert it to text.',
  parameters: {
    type: 'object',
    properties: { url: { type: 'string' }, format: { type: 'string', enum: ['text', 'html'] } },
    required: ['url'],
  },
  parallelSafe: true,
  requiresApproval: false,
  timeoutMs: 25000,
  async execute(args) {
    const url = String(args.url || '');
    if (!/^https?:\/\//i.test(url)) throw new Error('url must start with http:// or https://');
    const { headers, github, authenticated } = requestHeaders(url);
    const host = new URL(url).hostname.toLowerCase();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 20000);
    try {
      const res = await fetch(url, { signal: ctrl.signal, headers });
      if (!res.ok) throw await responseError(res, { github, authenticated, host });
      const body = await res.text();
      if (String(args.format || 'text') === 'html') return truncate(body, MAX_OUTPUT);
      const plain = body
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/\s+/g, ' ')
        .trim();
      return truncate(plain, MAX_OUTPUT);
    } finally { clearTimeout(timer); }
  },
};

function attrValue(attrs, name) {
  const match = String(attrs || '').match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i'));
  return match ? (match[1] ?? match[2] ?? '') : '';
}

function resolveDdgLink(href) {
  const raw = String(href || '').replace(/&amp;/g, '&').trim();
  if (!raw) return '';
  try {
    const url = new URL(raw, 'https://duckduckgo.com');
    return url.searchParams.get('uddg') || url.toString();
  } catch (_) {
    return raw;
  }
}

function parseDdgResults(html, max, linkClass, snippetClass) {
  const out = [];
  const linkRe = new RegExp(
    `<a\\b([^>]*\\bclass\\s*=\\s*(?:"[^"]*\\b${linkClass}\\b[^"]*"|'[^']*\\b${linkClass}\\b[^']*')[^>]*)>([\\s\\S]*?)<\\/a>`,
    'gi',
  );
  const snippetRe = new RegExp(
    `<([a-z0-9]+)\\b[^>]*\\bclass\\s*=\\s*(?:"[^"]*\\b${snippetClass}\\b[^"]*"|'[^']*\\b${snippetClass}\\b[^']*')[^>]*>([\\s\\S]*?)<\\/\\1>`,
    'i',
  );
  const matches = [];
  let match;
  while ((match = linkRe.exec(html))) {
    matches.push({ attrs: match[1], inner: match[2], start: match.index, end: linkRe.lastIndex });
  }
  for (let i = 0; i < matches.length && out.length < max; i += 1) {
    const current = matches[i];
    const nextStart = i + 1 < matches.length ? matches[i + 1].start : html.length;
    const snippetMatch = html.slice(current.end, nextStart).match(snippetRe);
    const title = cleanHtml(current.inner);
    if (!title) continue;
    const snippet = snippetMatch ? cleanHtml(snippetMatch[2]) : '';
    out.push(`${out.length + 1}. ${title}\n${resolveDdgLink(attrValue(current.attrs, 'href'))}\n${snippet}`);
  }
  return out;
}

function parseDdgHtml(html, max) {
  return parseDdgResults(html, max, 'result__a', 'result__snippet');
}

function parseDdgLite(html, max) {
  return parseDdgResults(html, max, 'result-link', 'result-snippet');
}

function isDdgChallenge(html) {
  return /anomaly-modal|challenge-form|bots use duckduckgo too|select all squares containing a duck/i.test(String(html || ''));
}

const SEARCH_TIMEOUT_MS = 7000;

async function fetchWithTimeout(url, options = {}, timeoutMs = SEARCH_TIMEOUT_MS) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: ctrl.signal });
  } catch (error) {
    if (error?.name === 'AbortError') throw new Error('Request timed out');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function parseMcpPayload(text, contentType) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  if (/text\/event-stream/i.test(contentType || '') || /^(?:event|data):/m.test(raw)) {
    for (const chunk of raw.split(/\r?\n\r?\n/)) {
      const data = chunk.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trim()).join('\n');
      if (!data) continue;
      try {
        const parsed = JSON.parse(data);
        if (parsed && (parsed.result || parsed.error)) return parsed;
      } catch (_) {}
    }
  }
  try { return JSON.parse(raw); } catch (_) { return null; }
}

function mcpText(result) {
  return (Array.isArray(result?.content) ? result.content : [])
    .map(item => (item && typeof item.text === 'string' ? item.text : ''))
    .filter(Boolean)
    .join('\n')
    .trim();
}

async function mcpCall(endpoint, toolName, args, headers = {}, sessionId = '') {
  const response = await fetchWithTimeout(endpoint, {
    method: 'POST',
    headers: {
      'user-agent': USER_AGENT,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: toolName, arguments: args } }),
  });
  const text = await response.text();
  const payload = parseMcpPayload(text, response.headers.get('content-type'));
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${(mcpText(payload?.result) || text).slice(0, 180)}`);
  if (payload?.error) throw new Error(payload.error.message || JSON.stringify(payload.error).slice(0, 180));
  const result = payload?.result;
  const message = mcpText(result);
  if (result?.isError) throw new Error((message || 'MCP search failed').slice(0, 180));
  if (!result) throw new Error('search service returned unparseable content');
  return { result, message };
}

async function tinyfishSearch(query, max, key) {
  const headers = key ? { 'X-API-Key': key } : { 'X-TinyFish-Access-Mode': 'keyless' };
  let sessionId = '';
  if (key) {
    const init = await fetchWithTimeout('https://agent.tinyfish.ai/mcp', {
      method: 'POST',
      headers: { 'user-agent': USER_AGENT, 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'yah', version: '1.0' } } }),
    });
    sessionId = init.headers.get('mcp-session-id') || '';
  }
  const { message } = await mcpCall('https://agent.tinyfish.ai/mcp', 'search', { query }, headers, sessionId);
  const data = JSON.parse(message);
  return (Array.isArray(data?.results) ? data.results : []).map(item => ({
    title: item.title || item.site_name || item.url,
    url: item.url,
    snippet: item.snippet || item.content || '',
  }));
}

async function tavilySearch(query, max, key) {
  const response = await fetchWithTimeout('https://api.tavily.com/search', {
    method: 'POST',
    headers: {
      'user-agent': USER_AGENT,
      'content-type': 'application/json',
      'X-Client-Name': 'opencode2',
      ...(key ? { Authorization: `Bearer ${key}` } : { 'X-Tavily-Access-Mode': 'keyless' }),
    },
    body: JSON.stringify({ query, search_depth: 'basic', chunks_per_source: 3, max_results: Math.max(1, Math.min(10, max)) }),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${text.slice(0, 180)}`);
  let data;
  try { data = JSON.parse(text); } catch (_) { throw new Error('returned unparseable content'); }
  return (Array.isArray(data?.results) ? data.results : []).map(item => ({
    title: item.title || item.url,
    url: item.url,
    snippet: item.content || '',
  }));
}

function parseExaResults(text, max) {
  return String(text || '')
    .split(/\n\n---\n\n/)
    .map(block => {
      const url = (block.match(/^URL:\s*(.+)$/m) || [])[1]?.trim() || '';
      if (!url) return null;
      const title = (block.match(/^Title:\s*(.+)$/m) || [])[1]?.trim() || url;
      const snippet = (block.match(/^(?:Highlights|Text):\s*\n?([\s\S]*)$/m) || [])[1]?.trim() || '';
      return { title, url, snippet };
    })
    .filter(Boolean)
    .slice(0, max);
}

async function exaSearch(query, max, key) {
  const endpoint = key
    ? `https://mcp.exa.ai/mcp?exaApiKey=${encodeURIComponent(key)}`
    : 'https://mcp.exa.ai/mcp';
  const { message } = await mcpCall(endpoint, 'web_search_exa', { query, numResults: Math.max(1, Math.min(10, max)) }, {});
  const results = parseExaResults(message, max);
  if (!results.length) throw new Error((message || 'no results returned').replace(/\s+/g, ' ').slice(0, 180));
  return results;
}

async function firecrawlSearch(query, max, key) {
  const headers = key ? { Authorization: `Bearer ${key}` } : {};
  const { message } = await mcpCall('https://mcp.firecrawl.dev/v2/mcp', 'firecrawl_search', { query, limit: Math.max(1, Math.min(10, max)) }, headers);
  let data = null;
  try { data = JSON.parse(message); } catch (_) {}
  const list = data?.data?.web || data?.web || [];
  if (!Array.isArray(list) || !list.length) throw new Error((message || 'no results returned').replace(/\s+/g, ' ').slice(0, 180));
  return list.map(item => ({
    title: item.title || item.url,
    url: item.url,
    snippet: item.description || item.snippet || '',
  }));
}

async function parallelSearch(query, max, key) {
  const headers = key ? { Authorization: `Bearer ${key}` } : {};
  const { result, message } = await mcpCall('https://search.parallel.ai/mcp', 'web_search', { objective: query, search_queries: [query] }, headers);
  let data = result?.structuredContent || null;
  if (!data) {
    try { data = JSON.parse(message); } catch (_) {}
  }
  const list = Array.isArray(data?.results) ? data.results : [];
  if (!list.length) throw new Error((message || 'no results returned').replace(/\s+/g, ' ').slice(0, 180));
  return list.slice(0, max).map(item => ({
    title: String(item.title || item.url || '').trim(),
    url: item.url,
    snippet: Array.isArray(item.excerpts) ? item.excerpts.join('\n\n') : String(item.excerpt || item.snippet || ''),
  }));
}

const SEARCH_PROVIDERS = [
  { id: 'tinyfish', name: 'TinyFish', env: 'TINYFISH_API_KEY', run: tinyfishSearch },
  { id: 'tavily', name: 'Tavily', env: 'TAVILY_API_KEY', run: tavilySearch },
  { id: 'exa', name: 'Exa', env: 'EXA_API_KEY', run: exaSearch },
  { id: 'firecrawl', name: 'Firecrawl', env: 'FIRECRAWL_API_KEY', run: firecrawlSearch },
  { id: 'parallel', name: 'Parallel', env: 'PARALLEL_API_KEY', run: parallelSearch },
];

function providerKey(provider) {
  return String(process.env[provider.env] || '').trim();
}

let lastProviderId = '';

function randomProviderOrder() {
  const list = SEARCH_PROVIDERS.slice();
  for (let i = list.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
  if (list.length > 1 && list[0].id === lastProviderId) {
    const first = list.shift();
    list.push(first);
  }
  return list;
}

function formatSearchResults(results, max) {
  return results
    .filter(item => item && item.url)
    .slice(0, max)
    .map((item, index) => {
      const title = String(item.title || item.url || '').replace(/\s+/g, ' ').trim();
      const snippet = String(item.snippet || item.content || '').replace(/\s+/g, ' ').trim();
      return `${index + 1}. ${title}\n${item.url}${snippet ? `\n${snippet}` : ''}`;
    })
    .join('\n\n');
}

async function ddgSearch(query, max) {
  const endpoints = [
    { name: 'html', url: `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, parse: parseDdgHtml },
    { name: 'lite', url: `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(query)}`, parse: parseDdgLite },
  ];
  const failures = [];
  for (const endpoint of endpoints) {
    try {
      const res = await fetchWithTimeout(endpoint.url, { headers: { 'user-agent': USER_AGENT } }, 6000);
      const html = await res.text();
      const results = res.ok ? endpoint.parse(html, max) : [];
      if (results.length) return results.join('\n\n');
      failures.push(`${endpoint.name} ${res.status === 202 || isDdgChallenge(html) ? `HTTP ${res.status} challenge page` : `HTTP ${res.status}`}`);
    } catch (error) {
      failures.push(`${endpoint.name} ${error?.message || 'network error'}`);
    }
  }
  throw new Error(failures.join('; '));
}

const webSearch = {
  name: 'web_search',
  description: 'Search the public web using a randomly chosen built-in free provider (TinyFish, Tavily, Exa, Firecrawl, Parallel), failing over to the next provider and falling back to DuckDuckGo; returns titles, links, and snippets.',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Search query, in the user\'s language if appropriate' },
      max_results: { type: 'integer', description: 'How many results to return (1-8)' },
    },
    required: ['query'],
  },
  parallelSafe: true,
  requiresApproval: false,
  timeoutMs: 45000,
  async execute(args) {
    const query = String(args.query || '').trim();
    if (!query) throw new Error('query is required');
    const max = Math.max(1, Math.min(8, Number(args.max_results) || 5));
    const failures = [];
    const order = randomProviderOrder();
    for (const provider of order) {
      try {
        const results = await provider.run(query, max, providerKey(provider));
        const formatted = formatSearchResults(results, max);
        if (!formatted) throw new Error('no usable results returned');
        lastProviderId = provider.id;
        return formatted;
      } catch (error) {
        failures.push(`${provider.name}: ${String(error?.message || error || 'search failed').slice(0, 200)}`);
      }
    }
    try {
      const fallback = await ddgSearch(query, max);
      lastProviderId = 'duckduckgo';
      return fallback;
    } catch (error) {
      failures.push(`DuckDuckGo: ${String(error?.message || error).slice(0, 160)}`);
    }
    throw new Error(`All search providers failed (${order.map(p => p.name).join(' → ')} → DuckDuckGo): ${failures.join('; ')}`);
  },
};

module.exports = { webfetch, web_search: webSearch, requestHeaders, searchProviders: SEARCH_PROVIDERS };
