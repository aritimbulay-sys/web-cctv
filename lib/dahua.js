'use strict';

const http = require('http');
const https = require('https');
const crypto = require('crypto');

const md5 = (value) => crypto.createHash('md5').update(value).digest('hex');

function parseChallenge(header) {
  const result = {};
  const regex = /(\w+)=(?:"([^"]*)"|([^,\s]+))/g;
  let match;
  while ((match = regex.exec(header || '')) !== null) {
    result[match[1].toLowerCase()] = match[2] !== undefined ? match[2] : match[3];
  }
  return result;
}

function buildDigest(challenge, username, password, method, uri) {
  const realm = challenge.realm || '';
  const nonce = challenge.nonce || '';
  const algorithm = challenge.algorithm || 'MD5';
  const qop = (challenge.qop || '').split(',')[0].trim() || null;
  const opaque = challenge.opaque;
  const cnonce = crypto.randomBytes(8).toString('hex');
  const nc = '00000001';

  const ha2 = md5(`${method}:${uri}`);
  let ha1 = md5(`${username}:${realm}:${password}`);
  if (algorithm.toLowerCase() === 'md5-sess') {
    ha1 = md5(`${ha1}:${nonce}:${cnonce}`);
  }

  let response;
  if (qop) {
    response = md5(`${ha1}:${nonce}:${nc}:${cnonce}:${qop}:${ha2}`);
  } else {
    response = md5(`${ha1}:${nonce}:${ha2}`);
  }

  const parts = [
    `username="${username}"`,
    `realm="${realm}"`,
    `nonce="${nonce}"`,
    `uri="${uri}"`,
    `response="${response}"`,
    `algorithm=${algorithm}`,
  ];
  if (opaque) parts.push(`opaque="${opaque}"`);
  if (qop) parts.push(`qop=${qop}`, `nc=${nc}`, `cnonce="${cnonce}"`);
  return `Digest ${parts.join(', ')}`;
}

function rawRequest(opts) {
  return new Promise((resolve, reject) => {
    const client = Number(opts.port) === 443 ? https : http;
    const headers = {};
    if (opts.auth) headers.Authorization = opts.auth;
    if (opts.body) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      headers['Content-Length'] = Buffer.byteLength(opts.body);
    }
    const req = client.request(
      {
        host: opts.host,
        port: opts.port || 80,
        path: opts.path,
        method: opts.method || 'GET',
        headers,
        family: 4,
        timeout: opts.timeout || 8000,
        rejectUnauthorized: false,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks),
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('XVR tidak merespons (timeout)')));
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

/** HTTP request dengan auto Digest authentication (Dahua XVR/NVR/DVR). */
async function request(opts) {
  const first = await rawRequest(opts);
  if (first.status !== 401 || !opts.username) return first;

  const challenge = parseChallenge(first.headers['www-authenticate']);
  if (!challenge.nonce) return first;

  const auth = buildDigest(
    challenge,
    opts.username,
    opts.password || '',
    opts.method || 'GET',
    opts.path
  );
  return rawRequest({ ...opts, auth });
}

function fromConfig(cfg, path, extra = {}) {
  return request({
    host: cfg.host,
    port: cfg.httpPort || 80,
    username: cfg.username,
    password: cfg.password,
    path,
    timeout: cfg.timeout || 8000,
    ...extra,
  });
}

async function deviceInfo(cfg) {
  const [type, version, name] = await Promise.all([
    fromConfig(cfg, '/cgi-bin/magicBox.cgi?action=getDeviceType'),
    fromConfig(cfg, '/cgi-bin/magicBox.cgi?action=getSoftwareVersion'),
    fromConfig(cfg, '/cgi-bin/magicBox.cgi?action=getDeviceName'),
  ]);
  const pick = (res, key) => {
    if (res.status !== 200) return null;
    const line = res.text.split(/\r?\n/).find((l) => l.startsWith(`${key}=`));
    return line ? line.slice(key.length + 1).trim() : null;
  };
  return {
    reachable: type.status === 200 || type.status === 401,
    authenticated: type.status === 200,
    type: pick(type, 'type'),
    version: pick(version, 'version'),
    name: pick(name, 'name'),
  };
}

async function channelTitles(cfg, fallbackCount) {
  const [titleRes, videoRes] = await Promise.all([
    fromConfig(cfg, '/cgi-bin/configManager.cgi?action=getConfig&name=ChannelTitle'),
    fromConfig(cfg, '/cgi-bin/configManager.cgi?action=getConfig&name=VideoIn'),
  ]);

  const titles = {};
  if (titleRes.status === 200) {
    for (const line of titleRes.text.split(/\r?\n/)) {
      const match = line.match(/ChannelTitle\[(\d+)\]\.Name=(.*)/);
      if (match) titles[Number(match[1]) + 1] = match[2].trim();
    }
  }

  // Jumlah kanal asli diambil dari VideoIn (8 analog + 2 IP pada XVR ini).
  let detected = 0;
  if (videoRes.status === 200) {
    for (const line of videoRes.text.split(/\r?\n/)) {
      const match = line.match(/VideoIn\[(\d+)\]/);
      if (match) detected = Math.max(detected, Number(match[1]) + 1);
    }
  }
  const count = detected || Object.keys(titles).length || fallbackCount;
  return {
    detectedCount: detected,
    cameras: Array.from({ length: count }, (_, i) => ({
      channel: i + 1,
      name: titles[i + 1] || `Camera ${String(i + 1).padStart(2, '0')}`,
    })),
  };
}

async function snapshot(cfg, channel) {
  return fromConfig(cfg, `/cgi-bin/snapshot.cgi?channel=${channel}`, { timeout: cfg.timeout || 8000 });
}

// Cache config Encode per host supaya stream start tidak selalu memanggil CGI.
const encodeCache = new Map();

async function encodeMap(cfg, { maxAge = 60000 } = {}) {
  const key = `${cfg.host}:${cfg.httpPort || 80}`;
  const cached = encodeCache.get(key);
  if (cached && Date.now() - cached.at < maxAge) return cached.map;

  const res = await fromConfig(cfg, '/cgi-bin/configManager.cgi?action=getConfig&name=Encode');
  if (res.status !== 200) throw new Error(`Config Encode gagal (HTTP ${res.status})`);

  const map = {};
  for (const line of res.text.split(/\r?\n/)) {
    const match = line.match(
      /Encode\[(\d+)\]\.(MainFormat|ExtraFormat)\[(\d+)\]\.Video\.FPS=(\d+)/
    );
    if (!match) continue;
    const [, group, format, index, fps] = match;
    const entry = map[group] || (map[group] = { main: {}, extra: {} });
    entry[format === 'MainFormat' ? 'main' : 'extra'][index] = Number(fps);
  }
  encodeCache.set(key, { at: Date.now(), map });
  return map;
}

/**
 * FPS yang disetel di XVR untuk channel + subtype tertentu.
 * subtype 0 = mainstream, 1 = substream 1, 2 = substream 2, 3 = substream 3.
 * Mengembalikan null jika channel tidak punya konfigurasi encode.
 */
async function fpsForChannel(cfg, channel, subtype, opts) {
  const map = await encodeMap(cfg, opts);
  const group = map[String(Number(channel) - 1)];
  if (!group) return null;
  const sub = Number(subtype ?? 1);
  if (sub === 0) return group.main[0] ?? null;
  return group.extra[sub - 1] ?? group.extra[0] ?? null;
}

function clearEncodeCache() {
  encodeCache.clear();
}

module.exports = {
  request,
  deviceInfo,
  channelTitles,
  snapshot,
  encodeMap,
  fpsForChannel,
  clearEncodeCache,
  parseChallenge,
  buildDigest,
};
