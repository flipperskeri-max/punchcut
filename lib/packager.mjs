import fs from 'node:fs';
import path from 'node:path';
import { clamp } from './utils.mjs';

const HERE = path.dirname(new URL(import.meta.url).pathname);
const TITLE_LIMIT = 100;
const PHONE_LIMIT = 60;
const DESC_LIMIT = 5000;
const PREVIEW_LIMIT = 150;
const TAGS_LIMIT = 500;

let FORMULAS = [];
let HUMAN_RULES = { replace: {}, slop: [] };

try {
  FORMULAS = JSON.parse(fs.readFileSync(path.join(HERE, 'titles.json'), 'utf8'));
} catch {
  FORMULAS = [];
}

try {
  const hw = JSON.parse(fs.readFileSync(path.join(HERE, 'human_words.json'), 'utf8'));
  if (hw && typeof hw === 'object') HUMAN_RULES = hw;
} catch {
  // optional
}

const STOP = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'your', 'just', 'like', 'have', 'what',
  'when', 'they', 'them', 'were', 'was', 'are', 'not', 'but', 'all', 'you', 'his', 'her', 'out',
  'about', 'into', 'over', 'after', 'only', 'got', 'can', 'how', 'why', 'who', 'did', 'its',
  'yeah', 'okay', 'right', 'going', 'gonna', 'wanna', 'know', 'think', 'mean', 'thing', 'stuff',
  'really', 'very', 'literally', 'actually', 'basically', 'well', 'then', 'there', 'here',
  'some', 'more', 'most', 'much', 'even', 'back', 'down', 'been', 'being', 'will', 'would',
  'wait', 'stop', 'said', 'told', 'went', 'made', 'came', 'look', 'want', 'need', 'time',
  'make', 'take', 'give', 'good', 'best', 'ever', 'second', 'minute', 'left', 'never',
  'always', 'still', 'again', 'because', 'didn', 'don', 'isn', 'wasn', 'aren', 'won',
  'couldn', 'shouldn', 'wouldn',
]);

/**
 * Strips invisible chars, em-dashes, and stock AI filler (aligned with yt-human).
 */
export function humanizeText(text = '') {
  let out = String(text || '')
    .replace(/[\u200B-\u200D\uFEFF\u00AD]/g, '')
    .replace(/[<>]/g, '')
    .replace(/\s*—\s*/g, ' - ')
    .replace(/\s*–\s*/g, ' - ')
    .replace(/\bdelve into\b/gi, 'look at')
    .replace(/\bgame[- ]changer\b/gi, 'huge upgrade')
    .replace(/\bunleash\b/gi, 'bring out')
    .replace(/\belevate\b/gi, 'level up')
    .replace(/\bseamless(ly)?\b/gi, 'smooth$1')
    .replace(/\bin today's fast-paced world,?\s*/gi, '')
    .replace(/\bwithout further ado,?\s*/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return out;
}

export function validateTitle(title) {
  const t = String(title || '').replace(/[<>]/g, '');
  const notes = [];
  let ok = true;
  if (!t.trim()) return { title: '', length: 0, ok: false, phoneSafe: false, notes: ['empty'] };
  if (t.length > TITLE_LIMIT) {
    ok = false;
    notes.push(`${t.length} chars (over YouTube's ${TITLE_LIMIT} limit)`);
  } else if (t.length > PHONE_LIMIT) {
    notes.push(`Phone cuts around ${PHONE_LIMIT} chars`);
  }
  const caps = (t.match(/[A-Za-z']+/g) || []).filter((w) => w.length > 2 && w === w.toUpperCase());
  if (caps.length > 2) {
    notes.push(`${caps.length} ALL-CAPS words reads as shouting`);
  }
  if (/[!?]{2,}/.test(t)) {
    notes.push('Repeated ! or ?');
  }
  return {
    title: t.trim(),
    length: t.trim().length,
    phonePreview: t.length > PHONE_LIMIT ? `${t.slice(0, PHONE_LIMIT - 3).trim()}...` : t.trim(),
    phoneSafe: t.length <= PHONE_LIMIT,
    ok,
    notes,
  };
}

export function countYouTubeTagsChars(tags) {
  const items = tags.map((t) => t.trim()).filter(Boolean);
  return items.reduce((sum, t) => sum + t.length + (t.includes(' ') ? 2 : 0), 0) + Math.max(0, items.length - 1);
}

export function trimTagsToLimit(rawTags, limit = TAGS_LIMIT) {
  const seen = new Set();
  const out = [];
  for (const tag of rawTags) {
    const clean = humanizeText(String(tag || '').toLowerCase().replace(/^#/, '').replace(/,/g, '')).trim();
    if (!clean || clean.length < 2 || seen.has(clean)) continue;
    const candidate = [...out, clean];
    if (countYouTubeTagsChars(candidate) > limit) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function extractTopTopicWords(text = '', count = 6) {
  const counts = new Map();
  const words = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s']/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 4 && !STOP.has(w) && !/^\d+$/.test(w));
  for (const w of words) {
    counts.set(w, (counts.get(w) || 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, count)
    .map(([w]) => w);
}

function capitalize(str = '') {
  if (!str) return '';
  return str.charAt(0).toUpperCase() + str.slice(1);
}

function shortQuote(transcriptText = '', fallback = '') {
  const clean = humanizeText(String(transcriptText || '').replace(/\[[^\]]+\]/g, '').replace(/\s+/g, ' ').trim());
  if (!clean) return fallback;
  const sentences = clean.split(/(?<=[.!?])\s+/).filter((s) => s.length >= 12);
  // Pick the punchiest sentence (prefers shorter late payoff or question)
  const punchy = [...sentences].reverse().find((s) => s.length >= 14 && s.length <= 52)
    || sentences.find((s) => s.length >= 14 && s.length <= 52)
    || clean.slice(0, 48);
  return punchy.replace(/[.]+$/, '').trim();
}

function buildHookTopic(sourceTitle, transcriptText, radarMeta) {
  const clipWords = extractTopTopicWords(transcriptText, 5);
  const titleWords = extractTopTopicWords(sourceTitle, 4);
  const primary = clipWords[0] || titleWords[0] || radarMeta?.topKeywords?.[0]?.word || 'moment';
  const secondary = clipWords[1] || titleWords[1] || radarMeta?.topKeywords?.[1]?.word || 'ending';
  const cleanTitle = humanizeText(sourceTitle || '')
    .replace(/#\S+/g, '')
    .replace(/\|.*$/, '')
    .replace(/\([^)]*\)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const shortTopic = cleanTitle.length > 34 ? cleanTitle.split(/\s+/).slice(0, 4).join(' ') : (cleanTitle || capitalize(primary));
  return { primary, secondary, shortTopic, clipWords, titleWords };
}

function findFormula(nameHint) {
  return FORMULAS.find((f) => f.name.toLowerCase().includes(nameHint.toLowerCase())) || null;
}

/**
 * Generates clickbait hooks, 10 ranked YouTube titles (validated), description, hashtags & tags
 * for a single funny Short, informed by live YouTube viral meta.
 */
export function generateShortPackage({
  sourceTitle = 'Funny Video',
  transcriptText = '',
  funnyReason = '',
  dominantTrait = 'timing',
  durationSec = 30,
  radarMeta = null,
  clipIndex = 1,
}) {
  const { primary, secondary, shortTopic, clipWords, titleWords } = buildHookTopic(sourceTitle, transcriptText, radarMeta);
  const punchLine = shortQuote(transcriptText, '');
  const durLabel = `${Math.round(durationSec)}s`;
  const liveTopTag = (radarMeta?.topHashtags || [])
    .map((h) => h.tag)
    .filter((t) => !['#shorts', '#youtubeshorts', '#ytshorts', '#fyp', '#viral', '#trending'].includes(t))[0] || '#comedy';

  // Trait-specific punchy clickbait hooks (2–5 words, shown on screen 0–3s)
  const hookBanners = [
    dominantTrait === 'reaction' ? 'WAIT FOR THE REACTION' :
      dominantTrait === 'chaos' ? 'IT GOT OUT OF HAND' :
      dominantTrait === 'dialogue' ? 'HE ACTUALLY SAID THAT' :
      'WAIT FOR THE ENDING',
    `POV: ${primary.toUpperCase()} FAILS`,
    'INSTANT REGRET',
    'NOBODY EXPECTED THIS',
    `0 TO 100 IN ${durLabel}`,
  ].map((h) => humanizeText(h).slice(0, 32));

  // Build 10 distinct titles using proven formulas + live viral shapes
  const rawCandidates = [
    {
      formula: 'When... Relatable (Live Meta)',
      title: `When ${primary} goes hilariously wrong`,
      clickScore: 95,
      reason: 'Matches live Shorts "When..." hook shape while staying under 60 chars on mobile.',
    },
    {
      formula: findFormula('What Happens When')?.name || 'What Happens When X',
      title: `What Happens When ${capitalize(primary)} Goes Off Script`,
      clickScore: 92,
      reason: 'Open curiosity loop that forces viewers to stay until the punchline.',
    },
    {
      formula: 'Wait-For-It Tease (Live Meta)',
      title: punchLine && punchLine.length <= 40
        ? `"${punchLine}" - Wait for the ${secondary}`
        : `Wait for the ${secondary} at the end`,
      clickScore: 90,
      reason: 'Uses real punchline energy to hook swipe-happy Shorts viewers immediately.',
    },
    {
      formula: findFormula('The Truth About')?.name || 'The Truth About X',
      title: `The funniest ${durLabel} from ${shortTopic}`,
      clickScore: 86,
      reason: 'Clear value promise with exact runtime expectation.',
    },
    {
      formula: 'POV Micro-Scene (Live Meta)',
      title: `POV: you let ${primary} handle it`,
      clickScore: 89,
      reason: 'Puts the viewer inside the joke in the first 3 words.',
    },
    {
      formula: findFormula('Stop Doing')?.name || 'Stop Doing X',
      title: `Stop trusting ${primary} after watching this`,
      clickScore: 84,
      reason: 'Playful warning creates instant scroll-stop tension.',
    },
    {
      formula: findFormula('Why X Fails')?.name || 'Why X Fails',
      title: `Why ${capitalize(primary)} Always Ends Like This`,
      clickScore: 83,
      reason: 'Strong relatable payoff pattern.',
    },
    {
      formula: findFormula('I Was Wrong')?.name || 'I Was Wrong About X',
      title: `I thought ${primary} was under control`,
      clickScore: 87,
      reason: 'Subverts expectation before the viewer even hits play.',
    },
    {
      formula: findFormula('X Just Got')?.name || 'X Just Got Y',
      title: `${capitalize(shortTopic)} just peaked right here`,
      clickScore: 81,
      reason: 'Simple punchy highlight framing.',
    },
    {
      formula: findFormula('X vs Y')?.name || 'X vs Y',
      title: `Confidence vs reality: ${primary} edition`,
      clickScore: 85,
      reason: 'Classic comedy contrast that reads clearly on small screens.',
    },
  ];

  // Deduplicate and score with titlecheck rules
  const seen = new Set();
  const titles = [];
  for (const c of rawCandidates) {
    let candidate = humanizeText(c.title).replace(/\s+/g, ' ').trim();
    if (candidate.length > 98) candidate = candidate.slice(0, 95).trim() + '...';
    const key = candidate.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const v = validateTitle(candidate);
    // Phone-safe bonus + slight live meta bonus
    let score = c.clickScore;
    if (v.phoneSafe) score += 3;
    if (!v.ok) score -= 25;
    if (v.notes.length > 1) score -= 6;
    if ((radarMeta?.hookPatterns || []).some((hp) => candidate.toLowerCase().includes(hp.id))) score += 2;
    titles.push({
      ...v,
      formula: c.formula,
      score: clamp(score, 40, 99),
      reason: c.reason,
      testCandidate: false,
    });
  }

  titles.sort((a, b) => b.score - a.score);
  for (let i = 0; i < Math.min(3, titles.length); i++) {
    titles[i].testCandidate = true;
  }

  // Hashtags: 3 primary shown above title + curated extras
  const sourceLower = `${sourceTitle} ${transcriptText}`.toLowerCase();
  const safeEvergreenLiveTags = (radarMeta?.topHashtags || [])
    .map((h) => h.tag.toLowerCase())
    .filter((t) => {
      const bare = t.replace(/^#/, '');
      return ['#shorts', '#funny', '#comedy', '#viral', '#trending', '#memes', '#humor', '#fyp', '#relatable', '#laughs', '#prank', '#fail', '#fails', '#clips', '#reels'].includes(t)
        || (bare.length >= 3 && sourceLower.includes(bare));
    });
  const rawHashtags = [
    '#shorts',
    '#funny',
    liveTopTag && safeEvergreenLiveTags.includes(liveTopTag) ? liveTopTag : '#comedy',
    `#${primary.replace(/[^a-z0-9]/g, '')}`,
    '#comedy',
    '#viral',
    '#relatable',
    ...safeEvergreenLiveTags,
  ];
  const hashtags = [...new Set(rawHashtags.map((h) => h.toLowerCase().replace(/[^#a-z0-9_]/g, '')).filter((h) => h.length >= 3 && h.length <= 28))].slice(0, 8);
  const primaryHashtags = hashtags.slice(0, 3);

  // Description aligned with yt-seo rules (hook in first 150 chars, 3 hashtags, human voice)
  const mainHookSentence = humanizeText(
    punchLine
      ? `Wait for that moment in ${shortTopic}: "${punchLine}". ${funnyReason || 'One of the funniest cuts from the full video.'}`
      : `Easily the funniest ${durLabel} from ${shortTopic}. ${funnyReason || 'Watch till the end for the payoff.'}`
  );
  const description = humanizeText([
    mainHookSentence,
    '',
    `Drop the exact second you laughed in the comments. Subscribe for daily funny clips and viral cuts.`,
    '',
    `Clip #${clipIndex} • ${durLabel} highlight`,
    primaryHashtags.join(' '),
  ].join('\n')).slice(0, DESC_LIMIT);

  const preview = description.replace(/\s+/g, ' ').trim().slice(0, PREVIEW_LIMIT);
  const descChecks = {
    length: description.length,
    limit: DESC_LIMIT,
    preview,
    hashtagCount: primaryHashtags.length,
    ok: description.length <= DESC_LIMIT && !/[<>]/.test(description),
  };

  // SEO tags strictly within YouTube's 500-char limit
  const tags = trimTagsToLimit([
    `${primary} funny`,
    `funny ${primary} moment`,
    shortTopic.toLowerCase(),
    'funny shorts',
    'comedy shorts',
    'viral funny clips',
    'try not to laugh',
    ...clipWords.map((w) => `${w} funny`),
    ...titleWords,
    ...(radarMeta?.topSeoTags || []).slice(0, 8),
  ], TAGS_LIMIT);

  return {
    hookBanners,
    selectedHook: hookBanners[0],
    titles,
    bestTitle: titles[0]?.title || shortTopic,
    description,
    descChecks,
    hashtags,
    primaryHashtags,
    tags,
    tagsCharCount: countYouTubeTagsChars(tags),
    tagsLimit: TAGS_LIMIT,
  };
}

/**
 * Generates a standalone viral idea + clickbait package for a niche/topic in Viral Radar.
 */
export function generateViralConcept({ topic = 'everyday chaos', radarMeta = null }) {
  const pkg = generateShortPackage({
    sourceTitle: topic,
    transcriptText: '',
    funnyReason: `Built around the live ${radarMeta?.sweetSpotDuration || 32}s trending Short shape.`,
    dominantTrait: 'timing',
    durationSec: radarMeta?.sweetSpotDuration || 32,
    radarMeta,
    clipIndex: 1,
  });
  return {
    topic,
    optimalDurationSec: radarMeta?.sweetSpotDuration || 32,
    ...pkg,
  };
}
