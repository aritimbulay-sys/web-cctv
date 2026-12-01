'use strict';

const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Dahua = require('./lib/dahua');
const { StreamManager, ffmpegPath } = require('./lib/streamManager');

const PORT = Number(process.env.PORT || 3100);
const CONFIG_FILE = path.join(__dirname, 'config.json');
const STREAM_DIR = process.env.STREAM_DIR || path.join(os.tmpdir(), 'web-cctv-hls');
fs.mkdirSync(STREAM_DIR, { recursive: true });

const DEFAULTS = {
  host: '192.168.110.5',
  httpPort: 80,
  rtspPort: 554,
  username: 'admin',
  password: '',
  channels: 16,
  subtype: 1,
  snapshotInterval: 2000,
};

let config = { ...DEFAULTS };
try {
  if (fs.existsSync(CONFIG_FILE)) {
    config = { ...config, ...JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) };
  }
} catch (error) {
  console.warn('[config] gagal membaca config.json:', error.message);
}

function publicConfig() {
  return { ...config, password: undefined, hasPassword: Boolean(config.password) };
}

function parseChannel(value) {
  const channel = Number(value);
  return Number.isInteger(channel) && channel >= 1 && channel <= 64 ? channel : null;
}

function normalizeConfig(input) {
  const next = { ...config };
  for (const key of ['host', 'username', 'password']) {
    if (typeof input[key] === 'string') next[key] = input[key].trim();
  }
  for (const key of ['httpPort', 'rtspPort', 'channels', 'subtype', 'snapshotInterval']) {
    if (input[key] !== undefined && input[key] !== '') {
      const value = Number(input[key]);
      if (Number.isFinite(value)) next[key] = value;
    }
  }
  next.httpPort = Math.min(65535, Math.max(1, Number(next.httpPort) || 80));
  next.rtspPort = Math.min(65535, Math.max(1, Number(next.rtspPort) || 554));
  next.channels = Math.min(64, Math.max(1, Number(next.channels) || 16));
  next.subtype = [0, 1, 2, 3].includes(Number(next.subtype)) ? Number(next.subtype) : 1;
  next.snapshotInterval = Math.min(10000, Math.max(500, Number(next.snapshotInterval) || 2000));
  return next;
}

const app = express();
const streams = new StreamManager(STREAM_DIR);

app.use(express.json({ limit: '64kb' }));
app.disable('x-powered-by');

app.get('/api/health', (req, res) => {
  res.json({ ok: true, ffmpeg: ffmpegPath, streamDir: STREAM_DIR, activeStreams: streams.list() });
});

app.get('/api/config', (req, res) => res.json(publicConfig()));

app.post('/api/config', (req, res) => {
  config = normalizeConfig(req.body || {});
  streams.clearOverrides();
  Dahua.clearEncodeCache();
  if (req.body && req.body.persist) {
    try {
      fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), { mode: 0o600 });
    } catch (error) {
      return res.status(500).json({ ok: false, error: `Gagal menyimpan config: ${error.message}` });
    }
  }
  res.json({ ok: true, config: publicConfig() });
});

app.post('/api/test', async (req, res) => {
  const testConfig = req.body && req.body.username !== undefined
    ? normalizeConfig(req.body)
    : config;
  try {
    const info = await Dahua.deviceInfo({ ...testConfig, timeout: 6000 });
    res.json({
      ok: info.authenticated,
      ...info,
      message: info.authenticated
        ? 'Koneksi & kredensial berhasil'
        : info.reachable
          ? 'XVR merespons tetapi kredensial salah'
          : 'XVR tidak dapat dijangkau',
    });
  } catch (error) {
    res.status(502).json({ ok: false, error: error.message });
  }
});

app.get('/api/cameras', async (req, res) => {
  try {
    const [info, channels] = await Promise.all([
      Dahua.deviceInfo(config),
      Dahua.channelTitles(config, config.channels),
    ]);
    const cameras = channels.cameras;
    if (channels.detectedCount && channels.detectedCount < config.channels) {
      config.channels = channels.detectedCount;
    }
    res.json({ device: info, cameras, count: cameras.length, detectedCount: channels.detectedCount });
  } catch (error) {
    res.status(502).json({ ok: false, error: error.message });
  }
});

app.get('/api/snapshot/:channel', async (req, res) => {
  const channel = parseChannel(req.params.channel);
  if (!channel) return res.status(400).json({ error: 'Channel tidak valid' });
  try {
    const result = await Dahua.snapshot(config, channel);
    const isJpeg = result.status === 200 && (result.body[0] === 0xff && result.body[1] === 0xd8);
    if (!isJpeg) {
      return res.status(result.status === 401 ? 401 : 502).json({
        error: result.status === 401 ? 'Kredensial XVR ditolak' : `Snapshot gagal (HTTP ${result.status})`,
      });
    }
    res.set('Content-Type', 'image/jpeg');
    res.set('Cache-Control', 'no-store');
    res.send(result.body);
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});

app.get('/api/streams/status', (req, res) => res.json({ streams: streams.list() }));

app.post('/api/streams/:channel/stop', (req, res) => {
  const channel = parseChannel(req.params.channel);
  if (!channel) return res.status(400).json({ error: 'Channel tidak valid' });
  res.json({ ok: streams.stop(channel) });
});

// Start ffmpeg sebelum static middleware menyajikan playlist.
app.get('/streams/:channel/index.m3u8', async (req, res, next) => {
  const channel = parseChannel(req.params.channel);
  if (!channel) return res.status(400).json({ error: 'Channel tidak valid' });

  // Frame rate mengikuti setting Encode di XVR (subtype yang dipakai).
  // Jika CGI gagal, stream tetap jalan dengan fps asli dari RTSP.
  let fps = null;
  try {
    fps = await Dahua.fpsForChannel(config, channel, config.subtype);
  } catch (error) {
    console.warn(`[stream ch${channel}] gagal membaca FPS XVR: ${error.message}`);
  }

  const entry = streams.ensure(channel, config, fps);

  // ffmpeg butuh waktu untuk segment pertama; tunggu playlist dibuat sebelum static middleware.
  const playlist = path.join(STREAM_DIR, String(channel), 'index.m3u8');
  const deadline = Date.now() + 15000;
  while (!fs.existsSync(playlist) && Date.now() < deadline) {
    if (entry && entry.proc.exitCode !== null) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  res.set('Cache-Control', 'no-store');
  next();
});

app.use('/streams', express.static(STREAM_DIR, {
  fallthrough: true,
  setHeaders(res, filePath) {
    if (filePath.endsWith('.m3u8')) res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Access-Control-Allow-Origin', '*');
  },
}));

app.use('/vendor/hls.js', express.static(path.join(__dirname, 'node_modules/hls.js/dist')));
app.use(express.static(path.join(__dirname, 'public')));

app.use((req, res) => res.status(404).json({ error: 'Not found' }));

app.use((error, req, res, next) => {
  console.error(error);
  if (!res.headersSent) res.status(500).json({ error: error.message });
});

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`\n  Web CCTV XVR siap: http://localhost:${PORT}`);
  console.log(`  Target XVR       : ${config.host}:${config.httpPort} (RTSP ${config.rtspPort})`);
  console.log(`  Channels         : ${config.channels}`);
  console.log(`  FFmpeg           : ${ffmpegPath}\n`);
});

function shutdown() {
  streams.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
