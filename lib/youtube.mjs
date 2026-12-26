import fs from 'node:fs';
import { readCache, writeCache } from './store.mjs';
import { ONE_BIN, parseISODuration, runCmd } from './utils.mjs';

const ACTION_SEARCH = 'conn_mod_def::GKKPEPj66co::N_9ZRxVwRNGloCs-rFMqiw';
const ACTION_VIDEOS = 'conn_mod_def::GKKPEyCYjmc::jTY7ENAyQ1uugwAPicQ3gg';
const ACTION_COMMENTS = 'conn_mod_def::GKKPCpi8PV8::D4GT88-wSh6X1Em-D9pQRQ';

const ACTION_TO_PATH = {
  [ACTION_SEARCH]: '/youtube/v3/search',
  [ACTION_VIDEOS]: '/youtube/v3/videos',
  [ACTION_COMMENTS]: '/youtube/v3/commentThreads',
};

let cachedConnKey = process.env.ONE_YOUTUBE_KEY || '';
let connCheckedAt = 0;

function hasLocalOneCli() {
  return ONE_BIN.startsWith('/') ? fs.existsSync(ONE_BIN) : false;
}

export const CATEGORIES = {
  comedy: { id: '23', label: 'Comedy', query: 'funny shorts viral' },
  entertainment: { id: '24', label: 'Entertainment', query: 'viral funny moments shorts' },
  gaming: { id: '20', label: 'Gaming', query: 'funny gaming moments shorts' },
  people: { id: '22', label: 'Vlogs & Life', query: 'relatable funny shorts' },
  all: { id: '0', label: 'All Viral', query: 'viral shorts trending' },
};

async function ytFetchJson(url, headers = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const resp = await fetch(url, { headers: { Accept: 'application/json', ...headers }, signal: controller.signal });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(data?.error?.message || `YouTube API HTTP ${resp.status}`);
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

async function oneExecute(actionId, queryParams) {
  const apiPath = ACTION_TO_PATH[actionId];

  // Mode 1: Direct YouTube Data API v3 key (best for Render / cloud deploys)
  if (process.env.YOUTUBE_API_KEY && apiPath) {
    const u = new URL(`https://www.googleapis.com${apiPath}`);
    for (const [k, v] of Object.entries(queryParams)) u.searchParams.set(k, String(v));
    u.searchParams.set('key', process.env.YOUTUBE_API_KEY);
    return await ytFetchJson(u.toString());
  }

  // Mode 2: Direct One API passthrough via ONE_SECRET env var (works on Render without CLI)
  if (process.env.ONE_SECRET && cachedConnKey && apiPath) {
    const u = new URL(`https://api.withone.ai/v1/passthrough${apiPath}`);
    for (const [k, v] of Object.entries(queryParams)) u.searchParams.set(k, String(v));
    return await ytFetchJson(u.toString(), {
      'x-one-secret': process.env.ONE_SECRET,
      'x-one-connection-key': cachedConnKey,
      'x-one-action-id': actionId,
    });
  }

  // Mode 3: Local One CLI (local Chromebook / dev machine)
  if (hasLocalOneCli()) {
    const connKey = await getConnectionKey();
    const { stdout } = await runCmd(ONE_BIN, [
      '--agent', 'actions', 'execute', 'youtube-data', actionId, connKey,
      '--query-params', JSON.stringify(queryParams),
    ], { timeout: 25000 });
    const parsed = JSON.parse(stdout);
    if (parsed?.error) throw new Error(parsed.error);
    return parsed?.response || parsed;
  }

  throw new Error('No YouTube API credentials configured on server. Add YOUTUBE_API_KEY or ONE_SECRET in Render Environment Variables.');
}

export async function getConnectionKey(force = false) {
  if (!hasLocalOneCli()) return cachedConnKey;
  if (!force && cachedConnKey && Date.now() - connCheckedAt < 10 * 60 * 1000) {
    return cachedConnKey;
  }
  try {
    const { stdout } = await runCmd(ONE_BIN, ['--agent', 'connection', 'list', '--search', 'youtube-data'], { timeout: 15000 });
    const data = JSON.parse(stdout);
    const conn = (data.connections || []).find((c) => c.platform === 'youtube-data' && c.state === 'operational');
    if (conn?.key) {
      cachedConnKey = conn.key;
      connCheckedAt = Date.now();
      return conn.key;
    }
  } catch {
    // keep cached fallback key
  }
  return cachedConnKey;
}

export async function checkYouTubeConnection() {
  if (process.env.YOUTUBE_API_KEY) {
    return { connected: true, state: 'operational', mode: 'youtube-api-key', access: 'read' };
  }
  if (process.env.ONE_SECRET) {
    return { connected: true, state: 'operational', mode: 'one-api', access: 'full' };
  }
  if (!hasLocalOneCli()) {
    return { connected: false, state: 'unconfigured', mode: 'baseline', access: 'none' };
  }
  try {
    const { stdout } = await runCmd(ONE_BIN, ['--agent', 'connection', 'list', '--search', 'youtube-data'], { timeout: 12000 });
    const data = JSON.parse(stdout);
    const conn = (data.connections || []).find((c) => c.platform === 'youtube-data');
    if (conn?.key) cachedConnKey = conn.key;
    return {
      connected: Boolean(conn && conn.state === 'operational'),
      state: conn?.state || 'disconnected',
      mode: 'one-cli',
      access: conn?.effectiveLevel || conn?.access?.level || 'unknown',
    };
  } catch (err) {
    return { connected: false, state: 'offline', mode: 'one-cli', error: err.message };
  }
}

function extractHashtags(text = '') {
  const matches = String(text).match(/#[A-Za-z0-9_]{2,32}/g) || [];
  return [...new Set(matches.map((h) => h.toLowerCase()))];
}

const HOOK_PATTERNS = [
  { id: 'pov', label: 'POV framing', rx: /\bpov\b/i },
  { id: 'when', label: '"When..." relatable', rx: /^\s*when\b|\bwhen you\b|\bwhen they\b/i },
  { id: 'wait', label: 'Wait-for-it tease', rx: /\bwait for|wait till|watch till|until the end|ending\b/i },
  { id: 'reaction', label: 'Reaction / emotion', rx: /\bshocked|lost it|cried|died|screamed|laugh|unbelievable|insane|crazy\b/i },
  { id: 'emoji', label: 'Expressive emoji hook', rx: /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u },
  { id: 'question', label: 'Curiosity question', rx: /\?|\bwhy\b|\bhow\b|\bwhat happens\b/i },
  { id: 'twist', label: 'Twist / reversal', rx: /\bbut then|plot twist|wrong|mistake|fail|regret|didn'?t expect|caught\b/i },
  { id: 'number', label: 'Specific number / scale', rx: /\b\d+\b|\$\d+/ },
  { id: 'story', label: 'Micro-story ("I / We")', rx: /^(?:i |we |my |he |she |bro )/i },
  { id: 'prank', label: 'Prank / challenge', rx: /\bprank|tried|challenge|vs\b|gave|wrapped|secret\b/i },
];

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'your', 'just', 'like', 'have', 'what',
  'when', 'they', 'them', 'were', 'was', 'are', 'not', 'but', 'all', 'you', 'his', 'her', 'out',
  'about', 'into', 'over', 'after', 'only', 'got', 'can', 'how', 'why', 'who', 'did', 'its',
  'shorts', 'short', 'youtube', 'video', 'viral', 'trending', 'fyp', 'funny', 'comedy', 'part',
  'one', 'more', 'most', 'very', 'too', 'really', 'then', 'there', 'here', 'will', 'would', 'could',
]);

function normalizeVideoItem(v) {
  const sn = v.snippet || {};
  const st = v.statistics || {};
  const cd = v.contentDetails || {};
  const durationSec = parseISODuration(cd.duration || '');
  const views = Number(st.viewCount || 0);
  const likes = Number(st.likeCount || 0);
  const comments = Number(st.commentCount || 0);
  const publishedMs = Date.parse(sn.publishedAt || '') || Date.now();
  const ageHours = Math.max(1, (Date.now() - publishedMs) / 3_600_000);
  const viewsPerHour = Math.round(views / ageHours);
  const likeRate = views > 0 ? Math.round((likes / views) * 10000) / 100 : 0;
  const commentRate = views > 0 ? Math.round((comments / views) * 10000) / 100 : 0;
  const hashtags = extractHashtags(`${sn.title || ''} ${sn.description || ''}`);
  const isShort = durationSec > 0 && durationSec <= 90;
  // Viral velocity score normalized for Shorts & fresh videos
  const viralIndex = Math.round(
    Math.min(100,
      Math.log10(Math.max(10, viewsPerHour)) * 14 +
      Math.min(20, likeRate * 3.2) +
      Math.min(12, commentRate * 22) +
      (isShort ? 8 : 0)
    )
  );
  return {
    id: v.id,
    url: `https://www.youtube.com/watch?v=${v.id}`,
    shortsUrl: isShort ? `https://www.youtube.com/shorts/${v.id}` : null,
    title: sn.title || '',
    channel: sn.channelTitle || '',
    publishedAt: sn.publishedAt,
    ageHours: Math.round(ageHours),
    durationSec,
    isShort,
    thumbnail: sn.thumbnails?.high?.url || sn.thumbnails?.medium?.url || sn.thumbnails?.default?.url || '',
    views,
    likes,
    comments,
    viewsPerHour,
    likeRate,
    commentRate,
    viralIndex,
    hashtags,
    tags: (sn.tags || []).slice(0, 15),
    categoryId: sn.categoryId,
    descriptionPreview: (sn.description || '').replace(/\s+/g, ' ').trim().slice(0, 180),
  };
}

function median(nums) {
  if (!nums.length) return 0;
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2);
}

function percentile(nums, p) {
  if (!nums.length) return 0;
  const s = [...nums].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.max(0, Math.round((p / 100) * (s.length - 1))));
  return s[idx];
}

function synthesizeMeta(videos, laughComments, niche, region, query) {
  const shorts = videos.filter((v) => v.isShort && v.durationSec >= 7);
  const durPool = shorts.length >= 3 ? shorts.map((v) => v.durationSec) : videos.filter((v) => v.durationSec > 0 && v.durationSec <= 180).map((v) => v.durationSec);
  const sweetSpot = durPool.length ? median(durPool) : 32;
  const minDur = durPool.length ? Math.max(12, Math.min(22, percentile(durPool, 25))) : 18;
  const maxDur = durPool.length ? Math.max(minDur + 12, Math.min(60, percentile(durPool, 75))) : 48;

  // Hashtag frequency weighted by viralIndex
  const tagWeights = new Map();
  const keywordWeights = new Map();
  const seoTagWeights = new Map();

  for (const v of videos) {
    const w = Math.max(1, v.viralIndex / 25);
    for (const h of v.hashtags) {
      tagWeights.set(h, (tagWeights.get(h) || 0) + w);
    }
    for (const t of v.tags || []) {
      const clean = t.toLowerCase().trim();
      if (clean.length >= 3 && clean.length <= 30) {
        seoTagWeights.set(clean, (seoTagWeights.get(clean) || 0) + w);
      }
    }
    const words = v.title
      .toLowerCase()
      .replace(/#[a-z0-9_]+/g, ' ')
      .replace(/[^a-z0-9\s']/g, ' ')
      .split(/\s+/)
      .filter((x) => x.length >= 4 && !STOP_WORDS.has(x));
    for (const word of new Set(words)) {
      keywordWeights.set(word, (keywordWeights.get(word) || 0) + w);
    }
  }

  const topHashtags = [...tagWeights.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12)
    .map(([tag, score]) => ({ tag, score: Math.round(score * 10) / 10 }));

  // Always guarantee core Shorts hashtags in fallback
  if (!topHashtags.length) {
    topHashtags.push(
      { tag: '#shorts', score: 5 },
      { tag: '#funny', score: 4 },
      { tag: '#viral', score: 3 },
    );
  }

  const topKeywords = [...keywordWeights.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 18)
    .map(([word, score]) => ({ word, score: Math.round(score * 10) / 10 }));

  const topSeoTags = [...seoTagWeights.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 15)
    .map(([tag]) => tag);

  // Hook pattern hit rates in current live trending videos
  const hookStats = HOOK_PATTERNS.map((p) => {
    const hits = videos.filter((v) => p.rx.test(v.title));
    const avgVelocity = hits.length ? Math.round(hits.reduce((a, b) => a + b.viewsPerHour, 0) / hits.length) : 0;
    return {
      id: p.id,
      label: p.label,
      count: hits.length,
      sharePct: videos.length ? Math.round((hits.length / videos.length) * 100) : 0,
      avgVelocity,
    };
  })
    .filter((h) => h.count > 0)
    .sort((a, b) => b.sharePct - a.sharePct || b.avgVelocity - a.avgVelocity)
    .slice(0, 6);

  const titleLengths = videos.map((v) => v.title.replace(/#\S+/g, '').trim().length).filter((n) => n > 0);
  const avgTitleLength = titleLengths.length ? median(titleLengths) : 44;
  const emojiSharePct = videos.length
    ? Math.round((videos.filter((v) => /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(v.title)).length / videos.length) * 100)
    : 0;
  const shortsSharePct = videos.length ? Math.round((shorts.length / videos.length) * 100) : 0;

  // Synthesize viral takeaways & clickbait angles
  const topPattern = hookStats[0]?.label || 'Curiosity + reaction hook';
  const angleIdeas = buildClickbaitAngles(hookStats, topKeywords, sweetSpot, query || niche);

  return {
    niche,
    region,
    query: query || '',
    sampleSize: videos.length,
    shortsCount: shorts.length,
    shortsSharePct,
    sweetSpotDuration: sweetSpot,
    optimalDurationRange: [minDur, maxDur],
    avgTitleLength,
    emojiSharePct,
    topHashtags,
    topKeywords,
    topSeoTags,
    hookPatterns: hookStats,
    viewerLaughSignals: laughComments.slice(0, 8),
    clickbaitAngles: angleIdeas,
    headlineInsight: `${shortsSharePct}% of top trending hits right now are Shorts with a median length of ${sweetSpot}s. Leading hook: ${topPattern}.`,
  };
}

function buildClickbaitAngles(hookStats, topKeywords, sweetSpot, topic) {
  const kw1 = topKeywords[0]?.word || topic || 'this';
  const kw2 = topKeywords[1]?.word || 'ending';
  const angles = [
    { style: 'Curiosity Gap', example: `Nobody expected what happened with ${kw1} at the end`, why: 'Drives watch-through to the punchline so retention beats the swipe.' },
    { style: 'Relatable "When..."', example: `When ${kw1} goes wrong in the first 3 seconds`, why: 'Instant self-identification triggers shares and "literally me" comments.' },
    { style: 'POV Micro-Scene', example: `POV: you thought ${kw1} was safe`, why: 'Frames the viewer directly inside the joke without needing setup.' },
    { style: 'Wait-For-It Reveal', example: `Wait for the ${kw2} reaction (${sweetSpot}s cut)`, why: `Targets the live ${sweetSpot}s viral duration sweet spot.` },
  ];
  if (hookStats.some((h) => h.id === 'prank')) {
    angles.push({ style: 'Escalation Hook', example: `We took ${kw1} way too far`, why: 'Prank/escalation titles are outperforming straight clips right now.' });
  }
  return angles;
}

const LAUGH_RX = /\b(laugh|laughed|laughing|hilarious|dead|crying|lost it|bro really|wild|pause|rewind|funny|funniest|skull|screaming|no way|plot twist|timestamp|\d:\d\d)\b|😂|🤣|💀|😭/i;

async function fetchTopLaughComments(videoIds) {
  const results = [];
  const sample = videoIds.slice(0, 3);
  await Promise.all(sample.map(async (videoId) => {
    try {
      const resp = await oneExecute(ACTION_COMMENTS, {
        part: 'snippet',
        videoId,
        order: 'relevance',
        textFormat: 'plainText',
        maxResults: '15',
      });
      for (const item of resp.items || []) {
        const sn = item.snippet?.topLevelComment?.snippet;
        if (!sn?.textDisplay) continue;
        const txt = String(sn.textDisplay).replace(/\s+/g, ' ').trim();
        if (txt.length < 12 || txt.length > 180) continue;
        if (LAUGH_RX.test(txt)) {
          results.push({
            videoId,
            text: txt,
            likes: Number(sn.likeCount || 0),
          });
        }
      }
    } catch {
      // Comments disabled or quota constrained
    }
  }));
  return results.sort((a, b) => b.likes - a.likes).slice(0, 10);
}

/**
 * Fetches live YouTube trending & Shorts meta through One CLI (`youtube-data`).
 */
export async function getLiveViralRadar({ region = 'US', niche = 'comedy', query = '', force = false } = {}) {
  const safeRegion = /^[A-Z]{2}$/.test(String(region).toUpperCase()) ? String(region).toUpperCase() : 'US';
  const safeNiche = CATEGORIES[niche] ? niche : 'comedy';
  const cleanQuery = String(query || '').trim().slice(0, 80);
  const cacheKey = `radar_${safeRegion}_${safeNiche}_${cleanQuery.toLowerCase().replace(/[^a-z0-9]+/g, '_') || 'default'}`;

  if (!force) {
    const cached = readCache(cacheKey, 20 * 60 * 1000);
    if (cached && !cached.stale) {
      return { ...cached.data, cached: true };
    }
  }

  const cat = CATEGORIES[safeNiche];
  const mergedMap = new Map();
  let warning = null;

  try {
    // 1. Live Most Popular chart for region/category
    const chartParams = {
      part: 'snippet,statistics,contentDetails',
      chart: 'mostPopular',
      regionCode: safeRegion,
      maxResults: '20',
    };
    if (cat.id !== '0') chartParams.videoCategoryId = cat.id;

    const chartPromise = oneExecute(ACTION_VIDEOS, chartParams).catch((err) => {
      warning = err.message;
      return { items: [] };
    });

    // 2. Live Shorts search (published in last 21 days for fresh viral meta)
    const publishedAfter = new Date(Date.now() - 21 * 24 * 3600 * 1000).toISOString();
    const searchQuery = cleanQuery ? `${cleanQuery} #shorts` : cat.query;
    const searchPromise = oneExecute(ACTION_SEARCH, {
      part: 'snippet',
      q: searchQuery,
      type: 'video',
      videoDuration: 'short',
      order: 'viewCount',
      regionCode: safeRegion,
      publishedAfter,
      maxResults: '15',
      safeSearch: 'moderate',
    }).catch((err) => {
      if (!warning) warning = err.message;
      return { items: [] };
    });

    const [chartRes, searchRes] = await Promise.all([chartPromise, searchPromise]);

    for (const v of chartRes.items || []) {
      if (v.id) mergedMap.set(v.id, normalizeVideoItem(v));
    }

    // Enrich search IDs with statistics & exact durations
    const searchIds = (searchRes.items || [])
      .map((item) => item.id?.videoId)
      .filter((id) => id && !mergedMap.has(id))
      .slice(0, 15);

    if (searchIds.length) {
      const enrichRes = await oneExecute(ACTION_VIDEOS, {
        part: 'snippet,statistics,contentDetails',
        id: searchIds.join(','),
      }).catch(() => ({ items: [] }));
      for (const v of enrichRes.items || []) {
        if (v.id) mergedMap.set(v.id, normalizeVideoItem(v));
      }
    }

    const videos = [...mergedMap.values()]
      .sort((a, b) => b.viralIndex - a.viralIndex || b.viewsPerHour - a.viewsPerHour)
      .slice(0, 24);

    if (!videos.length) {
      const stale = readCache(cacheKey, 7 * 24 * 3600 * 1000);
      if (stale?.data) {
        return { ...stale.data, cached: true, stale: true, warning: warning || 'Using last live snapshot.' };
      }
      return fallbackRadar(safeRegion, safeNiche, cleanQuery, warning || 'No live videos returned.');
    }

    // Pull real viewer laugh comments from top 3 videos (Shorts preferred)
    const topCommentIds = videos.filter((v) => v.comments > 20).slice(0, 3).map((v) => v.id);
    const laughComments = await fetchTopLaughComments(topCommentIds);

    const meta = synthesizeMeta(videos, laughComments, safeNiche, safeRegion, cleanQuery);
    const payload = {
      live: true,
      fetchedAt: new Date().toISOString(),
      region: safeRegion,
      niche: safeNiche,
      query: cleanQuery,
      warning,
      meta,
      videos,
    };

    writeCache(cacheKey, payload);
    return { ...payload, cached: false };
  } catch (err) {
    const stale = readCache(cacheKey, 7 * 24 * 3600 * 1000);
    if (stale?.data) {
      return { ...stale.data, cached: true, stale: true, warning: err.message };
    }
    return fallbackRadar(safeRegion, safeNiche, cleanQuery, err.message);
  }
}

function fallbackRadar(region, niche, query, warning) {
  const videos = [];
  const meta = {
    niche,
    region,
    query,
    sampleSize: 0,
    shortsCount: 0,
    shortsSharePct: 0,
    sweetSpotDuration: 32,
    optimalDurationRange: [18, 48],
    avgTitleLength: 44,
    emojiSharePct: 50,
    topHashtags: [
      { tag: '#shorts', score: 5 },
      { tag: '#funny', score: 4.5 },
      { tag: '#viral', score: 4 },
      { tag: '#comedy', score: 3.5 },
    ],
    topKeywords: [
      { word: 'reaction', score: 4 },
      { word: 'wait', score: 3.5 },
      { word: 'caught', score: 3 },
      { word: 'prank', score: 2.5 },
    ],
    topSeoTags: ['funny shorts', 'comedy moments', 'viral clips', 'try not to laugh'],
    hookPatterns: [
      { id: 'when', label: '"When..." relatable', count: 0, sharePct: 0, avgVelocity: 0 },
      { id: 'wait', label: 'Wait-for-it tease', count: 0, sharePct: 0, avgVelocity: 0 },
    ],
    viewerLaughSignals: [],
    clickbaitAngles: buildClickbaitAngles([], [], 32, query || niche),
    headlineInsight: 'Live YouTube data temporarily unavailable — using calibrated Shorts benchmarks (18–48s sweet spot).',
  };
  return {
    live: false,
    fetchedAt: new Date().toISOString(),
    region,
    niche,
    query,
    warning,
    meta,
    videos,
  };
}
