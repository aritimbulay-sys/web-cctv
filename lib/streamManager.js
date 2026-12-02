'use strict';

const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

let ffmpegPath = 'ffmpeg';
try {
  const bundled = require('ffmpeg-static');
  if (bundled) ffmpegPath = bundled;
} catch (error) {
  console.warn('[stream] ffmpeg-static tidak tersedia, memakai ffmpeg dari PATH');
}

const IDLE_TIMEOUT = Number(process.env.STREAM_IDLE_TIMEOUT || 90000);
const MAX_STREAMS = Number(process.env.STREAM_MAX || 16);
// XVR ini mengirim HEVC; HLS TS butuh H.264 agar bisa diputar hls.js di Chrome.
const ENCODER = process.env.STREAM_ENCODER || (process.platform === 'darwin' ? 'h264_videotoolbox' : 'libx264');
const BITRATE = process.env.STREAM_BITRATE || '1000k';

function rtspUrl(cfg, channel) {
  const user = encodeURIComponent(cfg.username || '');
  const pass = encodeURIComponent(cfg.password || '');
  const sub = Number(cfg.subtype ?? 1);
  const auth = user ? `${user}:${pass}@` : '';
  return `rtsp://${auth}${cfg.host}:${cfg.rtspPort || 554}/cam/realmonitor?channel=${channel}&subtype=${sub}`;
}

function makeKey(deviceId, channel) {
  return `${deviceId}:${channel}`;
}

function makeMosaicKey(deviceId, channelsKey) {
  return `mosaic:${deviceId}:${channelsKey}`;
}

class StreamManager {
  constructor(streamDir) {
    this.streamDir = streamDir;
    this.killStaleProcesses();
    this.streams = new Map();
    this.cooldown = new Map();
    this.subtypeOverrides = new Map();
    this.timer = setInterval(() => this.cleanup(), 15000);
    this.timer.unref();
  }

  killStaleProcesses() {
    if (!fs.existsSync(this.streamDir)) return;
    const scanDir = (dir, depth) => {
      if (depth > 3) return;
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
      for (const item of entries) {
        const full = path.join(dir, item.name);
        if (item.isDirectory()) {
          scanDir(full, depth + 1);
        } else if (item.isFile() && item.name === 'ffmpeg.pid') {
          const pid = fs.readFileSync(full, 'utf8').trim();
          try {
            const command = execFileSync('ps', ['-p', pid, '-o', 'command='], { encoding: 'utf8' });
            if (command.includes(dir)) {
              process.kill(Number(pid), 'SIGKILL');
              console.log(`[stream] menghentikan ffmpeg lama (pid ${pid}, ${path.relative(this.streamDir, dir)})`);
            }
          } catch (_) { /* proses sudah mati */ }
          try { fs.unlinkSync(full); } catch (_) { /* ignore */ }
        }
      }
    };
    scanDir(this.streamDir, 0);
  }

  channelDir(deviceId, channel) {
    return path.join(this.streamDir, String(deviceId), String(channel));
  }

  mosaicDir(deviceId, channelsKey) {
    return path.join(this.streamDir, 'mosaic', String(deviceId), String(channelsKey));
  }

  list(deviceId = null) {
    const items = [];
    for (const entry of this.streams.values()) {
      if (deviceId !== null && String(entry.deviceId) !== String(deviceId)) continue;
      items.push({
        deviceId: entry.deviceId,
        channel: entry.channel,
        mosaic: Boolean(entry.mosaic),
        channelsKey: entry.channelsKey || null,
        startedAt: entry.startedAt,
        uptime: Date.now() - entry.startedAt,
        fps: entry.fps,
        failed: entry.failed,
      });
    }
    return items;
  }

  touch(deviceId, channel) {
    const entry = this.streams.get(makeKey(deviceId, channel));
    if (entry) entry.lastUsed = Date.now();
  }

  touchMosaic(deviceId, channelsKey) {
    const entry = this.streams.get(makeMosaicKey(deviceId, channelsKey));
    if (entry) entry.lastUsed = Date.now();
  }

  ensureCapacity() {
    if (this.streams.size >= MAX_STREAMS) {
      let oldest = null;
      for (const entry of this.streams.values()) {
        if (!oldest || entry.lastUsed < oldest.lastUsed) oldest = entry;
      }
      if (oldest) this.stopByKey(oldest.key);
    }
  }

  ensure(deviceId, channel, cfg, fps) {
    const key = makeKey(deviceId, channel);
    const existing = this.streams.get(key);
    if (existing) {
      existing.lastUsed = Date.now();
      return existing;
    }
    if ((this.cooldown.get(key) || 0) > Date.now()) return null;

    this.ensureCapacity();
    return this.start(deviceId, channel, cfg, fps);
  }

  ensureMosaic(deviceId, channels, cfg, fps) {
    const channelsKey = channels.join('-');
    const key = makeMosaicKey(deviceId, channelsKey);
    const existing = this.streams.get(key);
    if (existing) {
      existing.lastUsed = Date.now();
      return existing;
    }
    if ((this.cooldown.get(key) || 0) > Date.now()) return null;

    this.ensureCapacity();
    return this.startMosaic(deviceId, channels, channelsKey, cfg, fps);
  }

  start(deviceId, channel, cfg, fps) {
    const key = makeKey(deviceId, channel);
    const dir = this.channelDir(deviceId, channel);
    fs.mkdirSync(dir, { recursive: true });
    for (const file of fs.readdirSync(dir)) {
      if (/\.(ts|m3u8)$/.test(file)) {
        try { fs.unlinkSync(path.join(dir, file)); } catch (_) { /* ignore */ }
      }
    }

    const streamCfg = { ...cfg, subtype: this.subtypeOverrides.get(key) ?? cfg.subtype };
    const url = rtspUrl(streamCfg, channel);
    const playlist = path.join(dir, 'index.m3u8');

    // Ikuti frame rate yang disetel di XVR. Urutan prioritas:
    // env STREAM_FPS (override manual) → hasil deteksi CGI Encode → tanpa paksaan.
    const envFps = Number(process.env.STREAM_FPS);
    const overridden = this.subtypeOverrides.has(key)
      && Number(this.subtypeOverrides.get(key)) !== Number(cfg.subtype);
    const nativeFps = overridden ? null : (Number(fps) || null);
    const effectiveFps = Number.isFinite(envFps) && envFps > 0 ? envFps : nativeFps;
    const fpsArgs = effectiveFps && ENCODER !== 'copy'
      ? ['-fps_mode', 'cfr', '-r', String(effectiveFps)]
      : [];
    const keyframe = effectiveFps
      ? String(Math.max(1, Math.round(effectiveFps * 2)))
      : '30';

    const videoArgs = ENCODER === 'copy'
      ? ['-c:v', 'copy']
      : [
          '-c:v', ENCODER,
          '-b:v', BITRATE,
          '-pix_fmt', 'yuv420p',
          '-g', keyframe,
          ...(ENCODER === 'libx264' ? ['-preset', 'veryfast'] : []),
        ];
    const args = [
      '-hide_banner',
      '-loglevel', 'warning',
      '-use_wallclock_as_timestamps', '1',
      '-rtsp_transport', 'tcp',
      '-i', url,
      '-an',
      ...fpsArgs,
      ...videoArgs,
      '-f', 'hls',
      '-hls_time', '2',
      '-hls_list_size', '10',
      '-hls_flags', 'delete_segments+omit_endlist',
      '-hls_allow_cache', '0',
      '-hls_segment_filename', path.join(dir, 'seg_%03d.ts'),
      playlist,
    ];

    const proc = spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    const pidFile = path.join(dir, 'ffmpeg.pid');
    try { fs.writeFileSync(pidFile, String(proc.pid)); } catch (_) { /* ignore */ }
    const entry = {
      key,
      deviceId: Number(deviceId),
      channel: Number(channel),
      proc,
      startedAt: Date.now(),
      lastUsed: Date.now(),
      fps: effectiveFps,
      failed: false,
      stopped: false,
      log: '',
    };
    proc.stderr.on('data', (chunk) => {
      entry.log = (entry.log + chunk.toString()).slice(-4000);
    });
    proc.on('exit', (code) => {
      try { fs.unlinkSync(pidFile); } catch (_) { /* ignore */ }
      if (this.streams.get(key) === entry) this.streams.delete(key);
      if (entry.stopped) return;
      if (code !== 0) {
        entry.failed = true;
        console.error(`[stream d${deviceId} ch${channel}] ffmpeg exit ${code}: ${entry.log.trim()}`);
        if (streamCfg.subtype !== 1 && /Invalid data found|403 Forbidden|401 Unauthorized/.test(entry.log)) {
          this.subtypeOverrides.set(key, 1);
          this.cooldown.delete(key);
          console.warn(`[stream d${deviceId} ch${channel}] subtype ${streamCfg.subtype} ditolak, coba subtype 1`);
          setTimeout(() => this.ensure(deviceId, channel, cfg, null), 500).unref();
        } else {
          this.cooldown.set(key, Date.now() + 5000);
        }
      }
    });
    proc.on('error', (error) => {
      console.error(`[stream d${deviceId} ch${channel}] ${error.message}`);
      if (this.streams.get(key) === entry) this.streams.delete(key);
      this.cooldown.set(key, Date.now() + 15000);
    });

    this.streams.set(key, entry);
    const fpsLabel = effectiveFps ? `${effectiveFps} fps` : 'fps asli XVR';
    console.log(`[stream d${deviceId} ch${channel}] start (${fpsLabel}) -> ${url.replace(/:\/\/[^@]*@/, '://***@')}`);
    return entry;
  }

  startMosaic(deviceId, channels, channelsKey, cfg, fps) {
    const key = makeMosaicKey(deviceId, channelsKey);
    const dir = this.mosaicDir(deviceId, channelsKey);
    fs.mkdirSync(dir, { recursive: true });
    for (const file of fs.readdirSync(dir)) {
      if (/\.(ts|m3u8)$/.test(file)) {
        try { fs.unlinkSync(path.join(dir, file)); } catch (_) { /* ignore */ }
      }
    }

    const cols = channels.length <= 4 ? 2 : 3;
    const rows = Math.max(1, Math.ceil(channels.length / cols));
    const totalCells = cols * rows;
    const cellW = cols === 2 ? 640 : 426;
    const cellH = cols === 2 ? 360 : 240;

    const envFps = Number(process.env.STREAM_FPS);
    const effectiveFps = Number.isFinite(envFps) && envFps > 0
      ? envFps
      : (Number(fps) > 0 ? Math.min(15, Number(fps)) : 10);
    const keyframe = String(Math.max(1, Math.round(effectiveFps * 2)));

    const inputArgs = [];
    const filterParts = [];
    for (let i = 0; i < channels.length; i += 1) {
      const ch = channels[i];
      inputArgs.push(
        '-fflags', 'nobuffer',
        '-flags', 'low_delay',
        '-probesize', '500000',
        '-analyzeduration', '1000000',
        '-use_wallclock_as_timestamps', '1',
        '-rtsp_transport', 'tcp',
        '-i', rtspUrl(cfg, ch)
      );
      filterParts.push(
        `[${i}:v]scale=${cellW}:${cellH}:force_original_aspect_ratio=decrease,` +
        `pad=${cellW}:${cellH}:(ow-iw)/2:(oh-ih)/2:color=0x050814,` +
        `fps=${effectiveFps},setpts=PTS-STARTPTS[v${i}]`
      );
    }
    for (let j = channels.length; j < totalCells; j += 1) {
      filterParts.push(`color=c=0x050814:s=${cellW}x${cellH}:r=${effectiveFps}[v${j}]`);
    }

    const stackInputs = [];
    const layoutCoords = [];
    for (let k = 0; k < totalCells; k += 1) {
      const col = k % cols;
      const row = Math.floor(k / cols);
      stackInputs.push(`[v${k}]`);
      layoutCoords.push(`${col * cellW}_${row * cellH}`);
    }
    filterParts.push(`${stackInputs.join('')}xstack=inputs=${totalCells}:layout=${layoutCoords.join('|')}:shortest=0[out]`);

    const mosaicEncoder = ENCODER === 'copy'
      ? (process.platform === 'darwin' ? 'h264_videotoolbox' : 'libx264')
      : ENCODER;
    const mosaicBitrate = process.env.STREAM_MOSAIC_BITRATE || (cols === 2 ? '1500k' : '2200k');
    const playlist = path.join(dir, 'index.m3u8');

    const args = [
      '-hide_banner',
      '-loglevel', 'warning',
      ...inputArgs,
      '-filter_complex', filterParts.join(';'),
      '-map', '[out]',
      '-an',
      '-r', String(effectiveFps),
      '-c:v', mosaicEncoder,
      '-b:v', mosaicBitrate,
      '-pix_fmt', 'yuv420p',
      '-g', keyframe,
      ...(mosaicEncoder === 'libx264' ? ['-preset', 'veryfast'] : []),
      '-f', 'hls',
      '-hls_time', '2',
      '-hls_list_size', '10',
      '-hls_flags', 'delete_segments+omit_endlist',
      '-hls_allow_cache', '0',
      '-hls_segment_filename', path.join(dir, 'seg_%03d.ts'),
      playlist,
    ];

    const proc = spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    const pidFile = path.join(dir, 'ffmpeg.pid');
    try { fs.writeFileSync(pidFile, String(proc.pid)); } catch (_) { /* ignore */ }
    const entry = {
      key,
      deviceId: Number(deviceId),
      channel: null,
      mosaic: true,
      channelsKey,
      proc,
      startedAt: Date.now(),
      lastUsed: Date.now(),
      fps: effectiveFps,
      failed: false,
      stopped: false,
      log: '',
    };
    proc.stderr.on('data', (chunk) => {
      entry.log = (entry.log + chunk.toString()).slice(-4000);
    });
    proc.on('exit', (code) => {
      try { fs.unlinkSync(pidFile); } catch (_) { /* ignore */ }
      if (this.streams.get(key) === entry) this.streams.delete(key);
      if (entry.stopped) return;
      if (code !== 0) {
        entry.failed = true;
        console.error(`[mosaic d${deviceId} ${channelsKey}] ffmpeg exit ${code}: ${entry.log.trim()}`);
        this.cooldown.set(key, Date.now() + 5000);
      }
    });
    proc.on('error', (error) => {
      console.error(`[mosaic d${deviceId} ${channelsKey}] ${error.message}`);
      if (this.streams.get(key) === entry) this.streams.delete(key);
      this.cooldown.set(key, Date.now() + 15000);
    });

    this.streams.set(key, entry);
    console.log(`[mosaic d${deviceId} ${channelsKey}] start (${cols}x${rows} @ ${effectiveFps} fps)`);
    return entry;
  }

  clearOverrides(deviceId = null) {
    if (deviceId === null) {
      this.subtypeOverrides.clear();
      return;
    }
    const prefix = `${deviceId}:`;
    for (const key of this.subtypeOverrides.keys()) {
      if (key.startsWith(prefix)) this.subtypeOverrides.delete(key);
    }
  }

  stopByKey(key) {
    const entry = this.streams.get(key);
    if (!entry) return false;
    entry.stopped = true;
    this.streams.delete(key);
    try { entry.proc.kill('SIGKILL'); } catch (_) { /* ignore */ }
    return true;
  }

  stop(deviceId, channel) {
    return this.stopByKey(makeKey(deviceId, channel));
  }

  stopMosaic(deviceId, channelsKey) {
    return this.stopByKey(makeMosaicKey(deviceId, channelsKey));
  }

  stopDevice(deviceId) {
    const singlePrefix = `${deviceId}:`;
    const mosaicPrefix = `mosaic:${deviceId}:`;
    let count = 0;
    for (const [key, entry] of this.streams.entries()) {
      if (key.startsWith(singlePrefix) || key.startsWith(mosaicPrefix)) {
        this.stopByKey(entry.key);
        count += 1;
      }
    }
    this.clearOverrides(deviceId);
    return count;
  }

  cleanup() {
    const now = Date.now();
    for (const entry of this.streams.values()) {
      if (now - entry.lastUsed > IDLE_TIMEOUT) {
        this.stopByKey(entry.key);
      }
    }
  }

  close() {
    for (const entry of this.streams.values()) {
      this.stopByKey(entry.key);
    }
    clearInterval(this.timer);
  }
}

module.exports = { StreamManager, ffmpegPath, rtspUrl };
