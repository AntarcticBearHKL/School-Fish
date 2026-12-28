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
  const parts = [`GitHub API 限流（HTTP ${res.status}${remaining != null ? `，剩余 ${remaining}` : ''}`];
  if (retryAfter) parts.push(`Retry-After ${retryAfter}s`);
  else if (Number.isFinite(reset) && reset > 0) parts.push(`重置时间 ${new Date(reset * 1000).toLocaleString()}`);
  const hint = authenticated
    ? '当前 Token 的额度已用尽，请稍后重试。'
    : '未认证请求按 IP 限制（REST 60 次/小时、搜索 10 次/分钟）；请在 Setting 中配置 GitHub Token（5,000 次/小时）。';
  return `${parts.join('，')}）。${hint}`;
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
  return new Error(`HTTP ${res.status}${detail ? `：${detail.slice(0, 240)}` : ''}`);
}

const webfetch = {
  name: 'webfetch',
  description: '抓取一个 http/https 页面并转成文本。',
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

const DDG_ENDPOINTS = [
  { name: 'html', url: query => `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, parse: parseDdgHtml },
  { name: 'lite', url: query => `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(query)}`, parse: parseDdgLite },
];

async function fetchDdgEndpoint(endpoint, query, max, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(endpoint.url(query), { signal: ctrl.signal, headers: { 'user-agent': USER_AGENT } });
    const html = await res.text();
    const results = res.ok ? endpoint.parse(html, max) : [];
    if (results.length) return { ok: true, results };
    if (res.status === 202 || isDdgChallenge(html)) return { ok: false, reason: `HTTP ${res.status} 异常页/验证码` };
    if (!res.ok) return { ok: false, reason: `HTTP ${res.status}` };
    return { ok: false, reason: '未解析到结果' };
  } catch (err) {
    return { ok: false, reason: err?.name === 'AbortError' ? '请求超时' : (err?.message || '网络错误') };
  } finally {
    clearTimeout(timer);
  }
}

const webSearch = {
  name: 'web_search',
  description: '使用 DuckDuckGo 搜索网页（HTML 端点失败时回退 Lite 端点），返回标题、链接和摘要。',
  parameters: {
    type: 'object',
    properties: { query: { type: 'string' }, max_results: { type: 'integer' } },
    required: ['query'],
  },
  parallelSafe: true,
  requiresApproval: false,
  timeoutMs: 20000,
  async execute(args) {
    const query = String(args.query || '').trim();
    if (!query) throw new Error('query is required');
    const max = Math.max(1, Math.min(8, Number(args.max_results) || 5));
    const failures = [];
    for (const endpoint of DDG_ENDPOINTS) {
      const attempt = await fetchDdgEndpoint(endpoint, query, max, 8000);
      if (attempt.ok) return attempt.results.join('\n\n');
      failures.push(`${endpoint.name} 端点 ${attempt.reason}`);
    }
    const blocked = failures.some(reason => /异常页|验证码|HTTP 202/.test(reason));
    const hint = blocked
      ? 'DuckDuckGo 返回异常页或要求验证，可能被限流；请稍后重试，或改用其他搜索 API。'
      : 'DuckDuckGo 未返回可解析的搜索结果（可能无结果、页面改版或被限流）；请稍后重试或更换关键词。';
    throw new Error(`${hint}（${failures.join('；')}）`);
  },
};

module.exports = { webfetch, web_search: webSearch, requestHeaders };
