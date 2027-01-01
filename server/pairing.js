'use strict';

// Mobile pairing: Too Many Fish's desktop API stays bound to 127.0.0.1. A separate
// token-protected API listener is exposed on the LAN for the Android client.
// The QR code encodes a tmf://pair URL carrying the LAN address and token.

const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const QRCode = require('qrcode');
const store = require('./store');

const FILE_NAME = 'pairing.json';
const DEFAULT_LAN_PORT = 3791;
const CONNECTED_WINDOW_MS = 30_000;

let cachedToken = '';
let lastSeenAt = 0;

function lanPort() {
  return Number(process.env.TMF_LAN_PORT) || DEFAULT_LAN_PORT;
}

function token() {
  if (cachedToken) return cachedToken;
  const file = store.dataPath(FILE_NAME);
  try {
    if (fs.existsSync(file)) {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (saved && typeof saved.token === 'string' && saved.token.length >= 16) {
        cachedToken = saved.token;
        return cachedToken;
      }
    }
  } catch (_) { /* regenerate below */ }

  const next = crypto.randomBytes(24).toString('hex');
  try {
    fs.writeFileSync(file, `${JSON.stringify({ token: next }, null, 2)}\n`, 'utf8');
  } catch (_) { /* token still works for this process */ }
  cachedToken = next;
  return cachedToken;
}

function safeEqual(left, right) {
  const a = Buffer.from(String(left || ''));
  const b = Buffer.from(String(right || ''));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function lanAddresses() {
  const addresses = [];
  for (const [name, entries] of Object.entries(os.networkInterfaces())) {
    for (const entry of entries || []) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      if (/vEthernet|WSL|VirtualBox|VMware|Hyper-V|Loopback|Bluetooth|Tailscale|ZeroTier|Docker|Npcap|Meta/i.test(name)) continue;
      addresses.push(entry.address);
    }
  }
  const rank = ip => {
    if (ip.startsWith('192.168.')) return 0;
    if (ip.startsWith('10.')) return 1;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return 2;
    return 3;
  };
  return [...new Set(addresses)].sort((a, b) => rank(a) - rank(b));
}

function pairUrl(host) {
  if (!host) return '';
  const params = new URLSearchParams({
    host,
    port: String(lanPort()),
    token: token(),
    name: 'Too Many Fish',
  });
  return `tmf://pair?${params.toString()}`;
}

function touch() {
  lastSeenAt = Date.now();
}

function connected() {
  return lastSeenAt > 0 && Date.now() - lastSeenAt < CONNECTED_WINDOW_MS;
}

function isAuthorized(req) {
  const expected = token();
  const header = String(req.headers.authorization || '');
  if (header.startsWith('Bearer ')) {
    if (safeEqual(header.slice(7).trim(), expected)) {
      touch();
      return true;
    }
  }
  const alt = String(req.headers['x-tmf-token'] || '').trim();
  if (alt && safeEqual(alt, expected)) {
    touch();
    return true;
  }
  return false;
}

async function pairingInfo() {
  const addresses = lanAddresses();
  const host = addresses[0] || '';
  const url = pairUrl(host);
  let qr = '';
  if (url) {
    try {
      qr = await QRCode.toDataURL(url, {
        margin: 1,
        width: 420,
        color: { dark: '#1f2937', light: '#ffffff' },
      });
    } catch (error) {
      console.error('pairing QR failed:', error?.message || error);
    }
  }
  return {
    enabled: Boolean(url),
    host,
    port: lanPort(),
    token: token(),
    url,
    qr,
    addresses,
    connected: connected(),
  };
}

function status() {
  return { connected: connected(), lastSeenAt: lastSeenAt || null };
}

module.exports = {
  lanPort,
  token,
  isAuthorized,
  pairingInfo,
  status,
  connected,
  lanAddresses,
};
