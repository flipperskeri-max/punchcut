import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const ONE_BIN = process.env.ONE_BIN || (fs.existsSync('/home/ashinthomas305120/.local/bin/one') ? '/home/ashinthomas305120/.local/bin/one' : 'one');
export const YTDLP_BIN = process.env.YTDLP_BIN || (fs.existsSync('/home/ashinthomas305120/.local/bin/yt-dlp') ? '/home/ashinthomas305120/.local/bin/yt-dlp' : 'yt-dlp');
export const NODE_BIN = process.env.NODE_BIN || process.execPath || 'node';
export const FFMPEG_BIN = process.env.FFMPEG_BIN || 'ffmpeg';
export const FFPROBE_BIN = process.env.FFPROBE_BIN || 'ffprobe';

export function makeId(prefix = 'p') {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

export function safeSlug(text = 'clip', max = 40) {
  return (text || 'clip')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max) || 'clip';
}

export function runCmd(bin, args, opts = {}) {
  const timeout = opts.timeout ?? 180000;
  const maxBuffer = opts.maxBuffer ?? 24 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    const child = execFile(bin, args, {
      timeout,
      maxBuffer,
      cwd: opts.cwd,
      env: { ...process.env, ...(opts.env || {}) },
    }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        if (err.killed && timeout) {
          err.message = `Command timed out after ${Math.round(timeout / 1000)}s: ${bin}`;
        } else if (stderr && String(stderr).trim()) {
          const tail = String(stderr).trim().split('\n').slice(-3).join(' | ');
          err.message = `${err.message} (${tail})`;
        }
        reject(err);
      } else {
        resolve({ stdout: stdout || '', stderr: stderr || '' });
      }
    });
    if (opts.onSpawn) opts.onSpawn(child);
  });
}

export function formatClock(seconds, ms = false) {
  const t = Math.max(0, Number(seconds) || 0);
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t % 60;
  if (ms) {
    const whole = Math.floor(s);
    const millis = Math.min(999, Math.round((s - whole) * 1000));
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(whole).padStart(2, '0')},${String(millis).padStart(3, '0')}`;
  }
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(Math.floor(s)).padStart(2, '0')}`;
  }
  return `${m}:${String(Math.floor(s)).padStart(2, '0')}`;
}

export function parseTimecode(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.max(0, value);
  const s = String(value || '').trim().replace(',', '.');
  if (!s) return 0;
  const parts = s.split(':').map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return 0;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}

export function parseISODuration(iso = '') {
  const m = String(iso).match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
  if (!m) return 0;
  return (Number(m[1] || 0) * 3600) + (Number(m[2] || 0) * 60) + Number(m[3] || 0);
}

export function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

export function formatCompactNumber(n) {
  const num = Number(n) || 0;
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(num >= 10_000_000 ? 0 : 1)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(num >= 100_000 ? 0 : 1)}K`;
  return String(Math.round(num));
}

export function isValidYouTubeUrl(url = '') {
  try {
    const u = new URL(url.trim());
    const host = u.hostname.replace(/^www\./, '').toLowerCase();
    return ['youtube.com', 'm.youtube.com', 'youtu.be', 'music.youtube.com'].includes(host);
  } catch {
    return false;
  }
}

export function decodeHtmlEntities(str = '') {
  return String(str)
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/<[^>]+>/g, '');
}

/**
 * Parses SRT, VTT, or plain YouTube "Show transcript" text into [{start, end, text}] cues.
 */
export function parseTranscript(raw = '') {
  const text = String(raw || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (!text) return [];

  // SRT / VTT cue blocks
  if (text.includes('-->')) {
    const cues = [];
    const blocks = text.split(/\n\s*\n/);
    for (const block of blocks) {
      const lines = block.trim().split('\n');
      const timeIdx = lines.findIndex((l) => l.includes('-->'));
      if (timeIdx === -1) continue;
      const m = lines[timeIdx].match(/([\d:.,]+)\s*-->\s*([\d:.,]+)/);
      if (!m) continue;
      const start = parseTimecode(m[1]);
      const end = parseTimecode(m[2]);
      if (end <= start) continue;
      // Clean VTT inline word-timing tags <00:00:01.000><c>...</c>
      const body = decodeHtmlEntities(lines.slice(timeIdx + 1).join(' '))
        .replace(/\s+/g, ' ')
        .trim();
      if (!body) continue;
      // Deduplicate rolling YouTube auto-captions
      const prev = cues[cues.length - 1];
      if (prev && prev.text === body && start - prev.end < 1.5) {
        prev.end = end;
        continue;
      }
      if (prev && body.startsWith(prev.text) && body.length > prev.text.length && start - prev.start < 4.5) {
        // Keep incremental extension cleanly
        const delta = body.slice(prev.text.length).trim();
        if (delta) {
          cues.push({ start, end, text: delta });
          continue;
        }
      }
      cues.push({ start, end, text: body });
    }
    return mergeShortDuplicateCues(cues);
  }

  // Plain timestamped transcript
  const starts = [];
  let pending = null;
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = line.match(/^((?:\d{1,2}:)?\d{1,2}:\d{2})\s*(.*)$/);
    if (m) {
      pending = parseTimecode(m[1]);
      if (m[2]) {
        starts.push([pending, m[2].trim()]);
        pending = null;
      }
    } else if (pending !== null) {
      starts.push([pending, line]);
      pending = null;
    } else if (starts.length) {
      starts[starts.length - 1][1] += ` ${line}`;
    }
  }
  return starts.map(([t, w], i) => ({
    start: t,
    end: i + 1 < starts.length ? Math.min(starts[i + 1][0], t + 10) : t + 5,
    text: w.trim(),
  }));
}

function mergeShortDuplicateCues(cues) {
  const out = [];
  for (const c of cues) {
    if (c.end - c.start < 0.08 && out.length) continue;
    const prev = out[out.length - 1];
    if (prev && prev.text.toLowerCase() === c.text.toLowerCase() && c.start - prev.end < 0.6) {
      prev.end = Math.max(prev.end, c.end);
      continue;
    }
    out.push({ start: c.start, end: Math.max(c.end, c.start + 0.4), text: c.text });
  }
  return out;
}

export function cuesToSrt(cues) {
  return cues
    .map((c, i) => `${i + 1}\n${formatClock(c.start, true)} --> ${formatClock(c.end, true)}\n${c.text}\n`)
    .join('\n');
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

export function safeJoin(baseDir, ...parts) {
  const resolved = path.resolve(baseDir, ...parts);
  const base = path.resolve(baseDir);
  if (resolved !== base && !resolved.startsWith(base + path.sep)) {
    throw new Error('Invalid path');
  }
  return resolved;
}

export async function probeVideo(filePath) {
  const { stdout } = await runCmd(FFPROBE_BIN, [
    '-v', 'error',
    '-show_entries', 'format=duration,size,format_name:stream=index,codec_type,codec_name,width,height,r_frame_rate,avg_frame_rate,sample_rate,channels',
    '-of', 'json',
    filePath,
  ], { timeout: 30000 });
  const info = JSON.parse(stdout);
  const streams = info.streams || [];
  const video = streams.find((s) => s.codec_type === 'video' && s.width && s.height) || null;
  const audio = streams.find((s) => s.codec_type === 'audio') || null;
  const subs = streams.filter((s) => s.codec_type === 'subtitle');
  const duration = Number(info.format?.duration || 0);
  const size = Number(info.format?.size || 0);
  let fps = 30;
  if (video?.avg_frame_rate && video.avg_frame_rate.includes('/')) {
    const [a, b] = video.avg_frame_rate.split('/').map(Number);
    if (b > 0 && a > 0) fps = Math.round((a / b) * 100) / 100;
  }
  return {
    duration,
    size,
    width: video?.width || 0,
    height: video?.height || 0,
    fps,
    hasVideo: Boolean(video),
    hasAudio: Boolean(audio),
    subtitleStreams: subs.map((s) => ({ index: s.index, codec: s.codec_name })),
    aspectRatio: video && video.height ? video.width / video.height : 16 / 9,
  };
}
