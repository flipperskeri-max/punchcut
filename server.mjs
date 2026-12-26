import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { URL } from 'node:url';
import { analyzeVideoForFunnyShorts, extractEmbeddedSubtitles } from './lib/analyzer.mjs';
import { generateShortPackage, generateViralConcept } from './lib/packager.mjs';
import { renderShort } from './lib/renderer.mjs';
import {
  deleteProject,
  listProjects,
  loadProject,
  projectDir,
  ROOT_DIR,
  saveProject,
} from './lib/store.mjs';
import {
  clamp,
  ensureDir,
  isValidYouTubeUrl,
  makeId,
  NODE_BIN,
  parseTranscript,
  probeVideo,
  runCmd,
  safeJoin,
  YTDLP_BIN,
} from './lib/utils.mjs';
import { CATEGORIES, checkYouTubeConnection, getLiveViralRadar } from './lib/youtube.mjs';

const PORT = Number(process.env.PORT || 4321);
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const MAX_UPLOAD_BYTES = 350 * 1024 * 1024; // 350 MB max upload

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.srt': 'text/plain; charset=utf-8',
  '.ico': 'image/x-icon',
};

// Serial job queue so ffmpeg never overwhelms 2 CPU cores / 2.7 GB RAM
const jobQueue = [];
let activeJob = null;

function enqueueJob(task) {
  jobQueue.push(task);
  drainQueue();
}

async function drainQueue() {
  if (activeJob || !jobQueue.length) return;
  const task = jobQueue.shift();
  activeJob = task.label;
  try {
    await task.run();
  } catch (err) {
    console.error(`[job:${task.label}] failed:`, err?.message || err);
  } finally {
    activeJob = null;
    if (jobQueue.length) setImmediate(drainQueue);
  }
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendError(res, status, message) {
  sendJson(res, status, { error: String(message || 'Request failed') });
}

async function readJsonBody(req, limit = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limit) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new Error('Invalid JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

function updateProjectProgress(project, stage, progress, status = 'processing') {
  project.status = status;
  project.stage = stage;
  project.progress = clamp(Math.round(progress), 0, 100);
  saveProject(project);
}

function findSourceVideo(dir) {
  const files = fs.readdirSync(dir);
  return files.find((f) => f.startsWith('source.') && /\.(mp4|mkv|webm|mov|m4v|avi)$/i.test(f)) || null;
}

function findBestSubtitleFile(dir) {
  const files = fs.readdirSync(dir);
  // Prefer user transcript, then manual/auto english srt/vtt
  const preferred = [
    files.find((f) => f === 'user-transcript.srt' || f === 'user-transcript.vtt' || f === 'user-transcript.txt'),
    files.find((f) => /\.en\.(srt|vtt)$/i.test(f) && !/auto/i.test(f)),
    files.find((f) => /\.en[^.]*\.(srt|vtt)$/i.test(f)),
    files.find((f) => /\.(srt|vtt)$/i.test(f) && !f.startsWith('short_')),
  ];
  return preferred.find(Boolean) || null;
}

async function processProjectPipeline(projectId) {
  const project = loadProject(projectId);
  if (!project) return;
  const dir = projectDir(projectId);

  try {
    let sourceFile = project.sourceFile;
    let cues = [];

    // Step 1: Download from YouTube if URL project and not yet downloaded
    if (project.sourceType === 'url' && !sourceFile) {
      const ytdlpBaseArgs = [
        '--no-playlist',
        '--js-runtimes', `node:${NODE_BIN}`,
        '--remote-components', 'ejs:github',
        '--retries', '3',
        '--fragment-retries', '3',
      ];

      updateProjectProgress(project, 'Fetching video info & subtitles from YouTube', 8);
      try {
        const { stdout } = await runCmd(YTDLP_BIN, [
          ...ytdlpBaseArgs,
          '--dump-json', '--skip-download', project.sourceUrl,
        ], { timeout: 60000 });
        const meta = JSON.parse(stdout.trim().split('\n')[0]);
        if (meta.title) project.title = meta.title;
        if (meta.uploader) project.channel = meta.uploader;
        if (meta.duration) project.sourceDuration = meta.duration;
        saveProject(project);
      } catch {
        // continue to direct download
      }

      // Fetch subtitles separately so a 429/403 on captions never blocks the video download
      try {
        await runCmd(YTDLP_BIN, [
          ...ytdlpBaseArgs,
          '--skip-download',
          '--write-auto-subs',
          '--write-subs',
          '--sub-langs', 'en.*,en',
          '--sub-format', 'srt/vtt/best',
          '-o', path.join(dir, 'subs.%(ext)s'),
          project.sourceUrl,
        ], { timeout: 45000 });
      } catch {
        // captions optional — audio & visual humor analyzer still runs!
      }

      updateProjectProgress(project, 'Downloading source video (up to 720p)', 16);
      const outTpl = path.join(dir, 'source.%(ext)s');
      const attempts = [
        [
          ...ytdlpBaseArgs,
          '-f', 'bestvideo[height<=720][fps<=30][vcodec^=avc1][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=720][vcodec^=avc1][filesize<220M][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=480][vcodec^=avc1][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=720][fps<=30][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=720][ext=mp4]+bestaudio[ext=m4a]/best[height<=720][ext=mp4]/18/best',
          '--merge-output-format', 'mp4',
          '--max-filesize', '240M',
          '-o', outTpl,
          project.sourceUrl,
        ],
        [
          ...ytdlpBaseArgs,
          '-f', 'bestvideo[height<=480][vcodec^=avc1][ext=mp4]+bestaudio[ext=m4a]/18/best[height<=480]/best',
          '--merge-output-format', 'mp4',
          '--max-filesize', '240M',
          '-o', outTpl,
          project.sourceUrl,
        ],
      ];

      let lastDlErr = null;
      for (const args of attempts) {
        try {
          await runCmd(YTDLP_BIN, args, { timeout: 300000 });
          sourceFile = findSourceVideo(dir);
          if (sourceFile) break;
        } catch (err) {
          lastDlErr = err;
          sourceFile = findSourceVideo(dir);
          if (sourceFile) break;
          // Remove partial downloads so disk space isn't leaked across retries
          for (const f of fs.readdirSync(dir)) {
            if (/^source\..*\.(part|ytdl)$/i.test(f) || /^source\.f\d+\./i.test(f)) {
              try { fs.unlinkSync(path.join(dir, f)); } catch {}
            }
          }
        }
      }
      if (!sourceFile) {
        const msg = lastDlErr?.stderr?.split('\n').filter((l) => l.includes('ERROR:')).slice(-1)[0]
          || lastDlErr?.message
          || 'Could not download video from that URL. Try uploading the video file directly.';
        throw new Error(msg.replace(/^ERROR:\s*/, 'YouTube download failed: '));
      }
      project.sourceFile = sourceFile;
      saveProject(project);
    }

    const sourcePath = safeJoin(dir, sourceFile);
    updateProjectProgress(project, 'Inspecting video streams & duration', 26);
    const probe = await probeVideo(sourcePath);
    if (!probe.hasVideo) throw new Error('Uploaded file has no readable video stream.');
    project.probe = probe;
    saveProject(project);

    // Step 2: Load transcript (uploaded / yt-dlp / embedded)
    const subFile = findBestSubtitleFile(dir);
    if (subFile) {
      const raw = fs.readFileSync(safeJoin(dir, subFile), 'utf8');
      cues = parseTranscript(raw);
      project.transcriptSource = subFile;
    }
    if (!cues.length && probe.subtitleStreams?.length) {
      cues = await extractEmbeddedSubtitles(sourcePath, probe, dir);
      if (cues.length) project.transcriptSource = 'embedded';
    }
    project.transcriptCues = cues.slice(0, 2000);
    saveProject(project);

    // Step 3: Fetch live YouTube viral meta for niche/region
    updateProjectProgress(project, 'Analyzing live YouTube viral meta', 30);
    const radar = await getLiveViralRadar({
      region: project.region || 'US',
      niche: project.niche || 'comedy',
      force: false,
    });
    project.metaSnapshot = {
      live: radar.live,
      fetchedAt: radar.fetchedAt,
      sweetSpotDuration: radar.meta.sweetSpotDuration,
      optimalDurationRange: radar.meta.optimalDurationRange,
      topHashtags: radar.meta.topHashtags.slice(0, 8),
      hookPatterns: radar.meta.hookPatterns.slice(0, 4),
      headlineInsight: radar.meta.headlineInsight,
    };
    saveProject(project);

    // Step 4: Multi-signal Funny Factor analysis
    const desiredCount = clamp(Number(project.options?.count || 4), 1, 6);
    const analysis = await analyzeVideoForFunnyShorts({
      videoPath: sourcePath,
      probe,
      cues,
      radarMeta: radar.meta,
      desiredCount,
      targetMin: 15,
      targetMax: 58,
      onProgress: (stage, pct) => updateProjectProgress(project, stage, pct),
    });
    project.telemetry = analysis.telemetry;
    saveProject(project);

    // Step 5: Generate viral clickbait packaging + render vertical 1080x1920 Shorts
    const shorts = [];
    const total = analysis.candidates.length;
    const framing = project.options?.framing === 'crop' ? 'crop' : 'blur';
    const captionStyle = ['bold', 'yellow', 'minimal', 'none'].includes(project.options?.captionStyle)
      ? project.options.captionStyle
      : 'yellow';

    for (let i = 0; i < total; i++) {
      const cand = analysis.candidates[i];
      const shortId = `short_${i + 1}`;
      const pct = 72 + Math.round((i / Math.max(1, total)) * 25);
      updateProjectProgress(project, `Rendering funny Short ${i + 1} of ${total} (1080x1920)`, pct);

      const pkg = generateShortPackage({
        sourceTitle: project.title,
        transcriptText: cand.transcriptText,
        funnyReason: cand.whyFunny,
        dominantTrait: cand.dominantTrait,
        durationSec: cand.duration,
        radarMeta: radar.meta,
        clipIndex: i + 1,
      });

      const rendered = await renderShort({
        sourcePath,
        outDir: dir,
        shortId,
        start: cand.start,
        end: cand.end,
        cues,
        framing,
        cropX: 0.5,
        captionStyle,
        hookBanner: pkg.selectedHook,
        hasAudio: probe.hasAudio,
      });

      shorts.push({
        id: shortId,
        index: i + 1,
        start: cand.start,
        end: cand.end,
        duration: cand.duration,
        dominantTrait: cand.dominantTrait,
        whyFunny: cand.whyFunny,
        transcriptText: cand.transcriptText,
        tagsDetected: cand.tags || [],
        scores: cand.scores,
        framing,
        cropX: 0.5,
        captionStyle,
        hookBanner: pkg.selectedHook,
        packaging: pkg,
        ...rendered,
      });
      project.shorts = shorts;
      saveProject(project);
    }

    project.error = null;
    updateProjectProgress(project, `Ready - ${shorts.length} funny Shorts created`, 100, 'ready');
  } catch (err) {
    project.error = err?.message || String(err);
    updateProjectProgress(project, 'Processing failed', project.progress || 0, 'error');
  }
}

function serveVideoWithRange(req, res, filePath, contentType, downloadName = null) {
  const stat = fs.statSync(filePath);
  const total = stat.size;
  const headers = {
    'Content-Type': contentType,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-cache',
  };
  if (downloadName) {
    headers['Content-Disposition'] = `attachment; filename="${downloadName.replace(/[^a-zA-Z0-9._-]/g, '_')}"`;
  }
  const range = req.headers.range;
  if (range) {
    const m = range.match(/bytes=(\d*)-(\d*)/);
    if (!m) {
      res.writeHead(416, { 'Content-Range': `bytes */${total}` });
      res.end();
      return;
    }
    const start = m[1] ? Number(m[1]) : 0;
    const end = m[2] ? Math.min(total - 1, Number(m[2])) : total - 1;
    if (start >= total || end < start) {
      res.writeHead(416, { 'Content-Range': `bytes */${total}` });
      res.end();
      return;
    }
    res.writeHead(206, {
      ...headers,
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Content-Length': end - start + 1,
    });
    fs.createReadStream(filePath, { start, end }).pipe(res);
  } else {
    res.writeHead(200, { ...headers, 'Content-Length': total });
    fs.createReadStream(filePath).pipe(res);
  }
}

function handleStatic(res, urlPath) {
  let rel = urlPath === '/' ? '/index.html' : urlPath;
  if (rel.includes('\0')) return sendError(res, 400, 'Bad path');
  try {
    const target = safeJoin(PUBLIC_DIR, rel.replace(/^\/+/, ''));
    if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) {
      // SPA fallback
      const indexFile = path.join(PUBLIC_DIR, 'index.html');
      const data = fs.readFileSync(indexFile);
      res.writeHead(200, { 'Content-Type': MIME['.html'], 'Content-Length': data.length });
      res.end(data);
      return;
    }
    const ext = path.extname(target).toLowerCase();
    const content = fs.readFileSync(target);
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': content.length,
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300',
    });
    res.end(content);
  } catch {
    sendError(res, 400, 'Invalid path');
  }
}

async function handleApi(req, res, parsedUrl) {
  const { pathname, searchParams } = parsedUrl;
  const method = req.method || 'GET';

  // Health
  if (pathname === '/api/health' && method === 'GET') {
    const yt = await checkYouTubeConnection();
    return sendJson(res, 200, {
      status: 'ok',
      app: 'PunchCut',
      uptimeSec: Math.round(process.uptime()),
      activeJob,
      queuedJobs: jobQueue.length,
      memoryFreeMb: Math.round(os.freemem() / (1024 * 1024)),
      youtube: yt,
      categories: CATEGORIES,
    });
  }

  // Live YouTube Viral Radar
  if (pathname === '/api/radar' && method === 'GET') {
    const region = searchParams.get('region') || 'US';
    const niche = searchParams.get('niche') || 'comedy';
    const query = searchParams.get('q') || '';
    const force = searchParams.get('force') === '1' || searchParams.get('force') === 'true';
    const data = await getLiveViralRadar({ region, niche, query, force });
    return sendJson(res, 200, data);
  }

  // Standalone Viral Concept / Clickbait generator
  if (pathname === '/api/radar/concept' && method === 'POST') {
    const body = await readJsonBody(req);
    const topic = String(body.topic || '').trim();
    if (!topic) return sendError(res, 400, 'Topic is required.');
    const radar = await getLiveViralRadar({
      region: body.region || 'US',
      niche: body.niche || 'comedy',
      query: topic,
      force: false,
    });
    const concept = generateViralConcept({ topic, radarMeta: radar.meta });
    return sendJson(res, 200, { concept, meta: radar.meta, live: radar.live });
  }

  // List projects
  if (pathname === '/api/projects' && method === 'GET') {
    return sendJson(res, 200, { projects: listProjects(), activeJob, queuedJobs: jobQueue.length });
  }

  // Create from YouTube URL
  if (pathname === '/api/projects/url' && method === 'POST') {
    const body = await readJsonBody(req);
    const url = String(body.url || '').trim();
    if (!isValidYouTubeUrl(url)) {
      return sendError(res, 400, 'Please paste a valid YouTube video URL.');
    }
    const id = makeId('p');
    const project = saveProject({
      id,
      title: 'YouTube Video Import',
      sourceType: 'url',
      sourceUrl: url,
      sourceFile: null,
      status: 'queued',
      stage: 'Queued for download & funny analysis',
      progress: 2,
      niche: CATEGORIES[body.niche] ? body.niche : 'comedy',
      region: /^[A-Z]{2}$/.test(String(body.region || '').toUpperCase()) ? String(body.region).toUpperCase() : 'US',
      options: {
        count: clamp(Number(body.count || 4), 1, 6),
        framing: body.framing === 'crop' ? 'crop' : 'blur',
        captionStyle: ['bold', 'yellow', 'minimal', 'none'].includes(body.captionStyle) ? body.captionStyle : 'yellow',
      },
      shorts: [],
      createdAt: new Date().toISOString(),
    });
    enqueueJob({ label: id, run: () => processProjectPipeline(id) });
    return sendJson(res, 202, { project });
  }

  // Streaming video upload (raw body -> disk, super low RAM)
  if (pathname === '/api/projects/upload' && method === 'POST') {
    const rawName = decodeURIComponent(req.headers['x-filename'] || 'upload.mp4');
    const ext = path.extname(rawName).toLowerCase();
    const allowedExt = new Set(['.mp4', '.mov', '.mkv', '.webm', '.m4v', '.avi']);
    if (!allowedExt.has(ext)) {
      return sendError(res, 400, `Unsupported video format (${ext || 'unknown'}). Use MP4, MOV, MKV, or WebM.`);
    }
    const contentLen = Number(req.headers['content-length'] || 0);
    if (contentLen > MAX_UPLOAD_BYTES) {
      return sendError(res, 413, 'Video exceeds the 350 MB upload limit.');
    }

    const id = makeId('p');
    const dir = projectDir(id);
    ensureDir(dir);
    const sourceFile = `source${ext}`;
    const destPath = path.join(dir, sourceFile);

    await new Promise((resolve, reject) => {
      let bytes = 0;
      const ws = fs.createWriteStream(destPath);
      req.on('data', (chunk) => {
        bytes += chunk.length;
        if (bytes > MAX_UPLOAD_BYTES) {
          ws.destroy();
          if (fs.existsSync(destPath)) fs.unlinkSync(destPath);
          reject(new Error('Video exceeds the 350 MB upload limit.'));
          req.destroy();
        }
      });
      req.pipe(ws);
      ws.on('finish', resolve);
      ws.on('error', reject);
      req.on('error', reject);
    });

    const baseTitle = path.basename(rawName, ext).replace(/[_-]+/g, ' ').trim() || 'Uploaded Video';
    const niche = searchParams.get('niche') || 'comedy';
    const region = searchParams.get('region') || 'US';
    const count = clamp(Number(searchParams.get('count') || 4), 1, 6);
    const framing = searchParams.get('framing') === 'crop' ? 'crop' : 'blur';
    const captionStyle = ['bold', 'yellow', 'minimal', 'none'].includes(searchParams.get('captionStyle'))
      ? searchParams.get('captionStyle')
      : 'yellow';

    const project = saveProject({
      id,
      title: baseTitle,
      sourceType: 'upload',
      sourceUrl: null,
      sourceFile,
      status: 'queued',
      stage: 'Uploaded — queued for funny factor analysis',
      progress: 4,
      niche: CATEGORIES[niche] ? niche : 'comedy',
      region: /^[A-Z]{2}$/.test(region.toUpperCase()) ? region.toUpperCase() : 'US',
      options: { count, framing, captionStyle },
      shorts: [],
      createdAt: new Date().toISOString(),
    });
    enqueueJob({ label: id, run: () => processProjectPipeline(id) });
    return sendJson(res, 202, { project });
  }

  // Project detail / delete
  const projMatch = pathname.match(/^\/api\/projects\/([a-zA-Z0-9_-]+)$/);
  if (projMatch) {
    const id = projMatch[1];
    if (method === 'GET') {
      const p = loadProject(id);
      if (!p) return sendError(res, 404, 'Project not found');
      // Don't bloat response with 2000 raw cues
      const { transcriptCues, ...rest } = p;
      return sendJson(res, 200, { project: { ...rest, hasTranscript: Boolean(transcriptCues?.length) } });
    }
    if (method === 'DELETE') {
      const ok = deleteProject(id);
      return sendJson(res, ok ? 200 : 404, ok ? { deleted: true } : { error: 'Project not found' });
    }
  }

  // Upload/attach transcript to project & re-analyze
  const trMatch = pathname.match(/^\/api\/projects\/([a-zA-Z0-9_-]+)\/transcript$/);
  if (trMatch && method === 'POST') {
    const id = trMatch[1];
    const project = loadProject(id);
    if (!project) return sendError(res, 404, 'Project not found');
    const body = await readJsonBody(req, 6 * 1024 * 1024);
    const text = String(body.transcript || '').trim();
    if (!text) return sendError(res, 400, 'Transcript text is empty.');
    const dir = projectDir(id);
    fs.writeFileSync(path.join(dir, 'user-transcript.srt'), text, 'utf8');
    project.status = 'queued';
    project.stage = 'Transcript added — re-analyzing funny moments';
    project.progress = 5;
    saveProject(project);
    enqueueJob({ label: `re_${id}`, run: () => processProjectPipeline(id) });
    return sendJson(res, 202, { project });
  }

  // Re-render one Short with updated trim/framing/captions/hook banner
  const rerenderMatch = pathname.match(/^\/api\/projects\/([a-zA-Z0-9_-]+)\/shorts\/([a-zA-Z0-9_-]+)\/rerender$/);
  if (rerenderMatch && method === 'POST') {
    const [, id, shortId] = rerenderMatch;
    const project = loadProject(id);
    if (!project) return sendError(res, 404, 'Project not found');
    const short = (project.shorts || []).find((s) => s.id === shortId);
    if (!short) return sendError(res, 404, 'Short not found');
    const body = await readJsonBody(req);

    const maxDur = project.probe?.duration || short.end;
    const start = clamp(Number(body.start ?? short.start), 0, Math.max(0, maxDur - 2));
    const end = clamp(Number(body.end ?? short.end), start + 2, maxDur);
    const framing = body.framing === 'crop' ? 'crop' : 'blur';
    const cropX = clamp(Number(body.cropX ?? short.cropX ?? 0.5), 0, 1);
    const captionStyle = ['bold', 'yellow', 'minimal', 'none'].includes(body.captionStyle)
      ? body.captionStyle
      : short.captionStyle;
    const hookBanner = typeof body.hookBanner === 'string'
      ? body.hookBanner.replace(/[<>]/g, '').trim().slice(0, 42)
      : short.hookBanner;

    const dir = projectDir(id);
    const sourcePath = safeJoin(dir, project.sourceFile);
    const rendered = await renderShort({
      sourcePath,
      outDir: dir,
      shortId,
      start,
      end,
      cues: project.transcriptCues || [],
      framing,
      cropX,
      captionStyle,
      hookBanner,
      hasAudio: project.probe?.hasAudio !== false,
    });

    Object.assign(short, {
      start: Math.round(start * 10) / 10,
      end: Math.round(end * 10) / 10,
      duration: Math.round((end - start) * 10) / 10,
      framing,
      cropX,
      captionStyle,
      hookBanner,
      ...rendered,
      renderedAt: new Date().toISOString(),
    });
    saveProject(project);
    return sendJson(res, 200, { short });
  }

  // Regenerate live viral packaging for one Short
  const metaMatch = pathname.match(/^\/api\/projects\/([a-zA-Z0-9_-]+)\/shorts\/([a-zA-Z0-9_-]+)\/regenerate-meta$/);
  if (metaMatch && method === 'POST') {
    const [, id, shortId] = metaMatch;
    const project = loadProject(id);
    if (!project) return sendError(res, 404, 'Project not found');
    const short = (project.shorts || []).find((s) => s.id === shortId);
    if (!short) return sendError(res, 404, 'Short not found');
    const body = await readJsonBody(req);
    const radar = await getLiveViralRadar({
      region: body.region || project.region || 'US',
      niche: body.niche || project.niche || 'comedy',
      force: Boolean(body.force),
    });
    const pkg = generateShortPackage({
      sourceTitle: project.title,
      transcriptText: short.transcriptText || '',
      funnyReason: short.whyFunny || '',
      dominantTrait: short.dominantTrait || 'timing',
      durationSec: short.duration,
      radarMeta: radar.meta,
      clipIndex: short.index,
    });
    short.packaging = pkg;
    saveProject(project);
    return sendJson(res, 200, { short, live: radar.live });
  }

  return sendError(res, 404, 'API route not found');
}

const server = http.createServer(async (req, res) => {
  try {
    const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const { pathname, searchParams } = parsedUrl;

    if (pathname.startsWith('/api/')) {
      await handleApi(req, res, parsedUrl);
      return;
    }

    if (pathname.startsWith('/media/')) {
      const m = pathname.match(/^\/media\/([a-zA-Z0-9_-]+)\/([a-zA-Z0-9._-]+)$/);
      if (!m) return sendError(res, 400, 'Invalid media URL');
      const [, projectId, fileName] = m;
      const target = safeJoin(projectDir(projectId), fileName);
      if (!fs.existsSync(target)) return sendError(res, 404, 'File not found');
      const ext = path.extname(target).toLowerCase();
      const dl = searchParams.get('download') === '1' ? fileName : null;
      serveVideoWithRange(req, res, target, MIME[ext] || 'application/octet-stream', dl);
      return;
    }

    handleStatic(res, pathname);
  } catch (err) {
    console.error('[server] error:', err);
    if (!res.headersSent) sendError(res, 500, err?.message || 'Internal server error');
  }
});

// Handle big uploads gracefully
server.requestTimeout = 10 * 60 * 1000;
server.headersTimeout = 60 * 1000;

process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err);
});
process.on('unhandledRejection', (err) => {
  console.error('[unhandledRejection]', err);
});

server.listen(PORT, HOST, () => {
  console.log(`PunchCut Studio running at http://localhost:${PORT} (bound ${HOST}:${PORT})`);
});
