import fs from 'node:fs';
import path from 'node:path';
import { clamp, FFMPEG_BIN, formatClock, parseTranscript, runCmd } from './utils.mjs';

const HUMOR_WORDS = [
  // Strong laughter / reaction markers
  { rx: /\[(?:laughter|laughing|laughs|chuckles|applause|crowd laughs|gasp|screaming)\]/gi, pts: 22, tag: 'laughter' },
  { rx: /\b(?:haha+|hahaha|lmao|lmfao|lol|rofl|crying|dead|i'?m dead|wheezing)\b/gi, pts: 14, tag: 'laughter' },
  // Twist / shock / punchline pivots
  { rx: /\b(?:plot twist|wait a second|wait what|hold on|no way|shut up|are you serious|bro what|what the|oh no|oh my god|omg|bruh|dude)\b/gi, pts: 10, tag: 'reaction' },
  { rx: /\b(?:actually|literally|suddenly|immediately|accidentally|mistake|regret|ruined|exploded|broken|forgot|wrong|caught|busted|exposed)\b/gi, pts: 7, tag: 'twist' },
  // Relatable / exaggeration / comedic framing
  { rx: /\b(?:never|always|every single time|worst|ridiculous|insane|crazy|wild|chaotic|embarrassing|awkward|cursed|scam|illegal|genius|stupid|idiot|clown)\b/gi, pts: 6, tag: 'exaggeration' },
  // Setup words (lower weight)
  { rx: /\b(?:imagine|pov|tell me why|why would|how did|nobody|everyone|my mom|my dad|my boss|my friend|grandma|teacher)\b/gi, pts: 5, tag: 'setup' },
];

const WEAK_START_RX = /^(?:and|so|but|or|because|then|well|um+|uh+|like|also|yeah|yep|okay|ok|anyway)\b/i;

/**
 * Extracts embedded subtitles from video file if any exist.
 */
export async function extractEmbeddedSubtitles(videoPath, probe, outDir) {
  if (!probe?.subtitleStreams?.length) return [];
  const srtOut = path.join(outDir, 'embedded.srt');
  try {
    await runCmd(FFMPEG_BIN, [
      '-v', 'error', '-y',
      '-i', videoPath,
      '-map', `0:${probe.subtitleStreams[0].index}`,
      srtOut,
    ], { timeout: 60000 });
    if (fs.existsSync(srtOut)) {
      return parseTranscript(fs.readFileSync(srtOut, 'utf8'));
    }
  } catch {
    // ignore if unsupported subtitle codec (e.g., bitmap pgs)
  }
  return [];
}

/**
 * Computes per-second audio RMS energy (0..1 normalized), peak spikes, and silence pauses.
 */
async function analyzeAudioTelemetry(videoPath, duration, hasAudio) {
  const buckets = Math.max(1, Math.ceil(duration));
  const energy = new Array(buckets).fill(0.25);
  const peak = new Array(buckets).fill(0.25);
  const silences = [];
  if (!hasAudio) return { energy, peak, silences };

  // Decode audio to low-rate mono pcm (8kHz s16le) piped via temp file? Better: ffmpeg astats+silencedetect on stderr!
  const stepSec = Math.max(0.5, duration > 1800 ? 1.0 : 0.5);
  const tmpRaw = path.join(path.dirname(videoPath), `_audio_${Date.now()}.raw`);
  try {
    // Limit analysis to first 45 minutes to protect disk/time on huge videos
    const maxSec = Math.min(duration, 2700);
    await runCmd(FFMPEG_BIN, [
      '-v', 'error', '-y',
      '-t', String(maxSec),
      '-i', videoPath,
      '-vn', '-ac', '1', '-ar', '4000',
      '-f', 's16le', tmpRaw,
    ], { timeout: 120000 });

    const buf = fs.readFileSync(tmpRaw);
    const samplesPerSec = 4000;
    const totalSamples = Math.floor(buf.length / 2);
    const rawRms = new Array(buckets).fill(0);
    const rawPeak = new Array(buckets).fill(0);

    for (let s = 0; s < buckets; s++) {
      const startIdx = s * samplesPerSec;
      const endIdx = Math.min(totalSamples, (s + 1) * samplesPerSec);
      if (endIdx <= startIdx) continue;
      let sumSq = 0;
      let maxAbs = 0;
      for (let i = startIdx; i < endIdx; i++) {
        const val = buf.readInt16LE(i * 2) / 32768;
        const abs = Math.abs(val);
        sumSq += val * val;
        if (abs > maxAbs) maxAbs = abs;
      }
      rawRms[s] = Math.sqrt(sumSq / (endIdx - startIdx));
      rawPeak[s] = maxAbs;
    }

    // Robust percentile normalization so quiet videos still reveal sharp comic beats
    const sortedRms = [...rawRms].filter((v) => v > 0.0005).sort((a, b) => a - b);
    const floor = sortedRms.length ? sortedRms[Math.floor(sortedRms.length * 0.1)] : 0.005;
    const ceil = sortedRms.length ? sortedRms[Math.floor(sortedRms.length * 0.96)] : 0.25;
    const span = Math.max(0.01, ceil - floor);

    const sortedPeak = [...rawPeak].filter((v) => v > 0.001).sort((a, b) => a - b);
    const pCeil = sortedPeak.length ? sortedPeak[Math.floor(sortedPeak.length * 0.97)] : 0.5;

    for (let s = 0; s < buckets; s++) {
      energy[s] = clamp((rawRms[s] - floor) / span, 0, 1);
      peak[s] = clamp(rawPeak[s] / Math.max(0.05, pCeil), 0, 1);
    }

    // Detect comedic pause / silence beats (0.4s..3.5s quiet windows before spikes)
    const silenceThresh = floor + span * 0.14;
    let inSil = false;
    let silStart = 0;
    const halfSamples = Math.floor(samplesPerSec * stepSec);
    const halfBlocks = Math.floor(totalSamples / halfSamples);
    for (let b = 0; b < halfBlocks; b++) {
      let sq = 0;
      const off = b * halfSamples;
      for (let i = 0; i < halfSamples; i++) {
        const v = buf.readInt16LE((off + i) * 2) / 32768;
        sq += v * v;
      }
      const rms = Math.sqrt(sq / halfSamples);
      const t = b * stepSec;
      if (rms < silenceThresh && !inSil) {
        inSil = true;
        silStart = t;
      } else if (rms >= silenceThresh && inSil) {
        inSil = false;
        const len = t - silStart;
        if (len >= 0.45 && len <= 4.0) {
          silences.push({ start: silStart, end: t, duration: len });
        }
      }
    }
  } catch {
    // keep default flat telemetry
  } finally {
    if (fs.existsSync(tmpRaw)) fs.unlinkSync(tmpRaw);
  }
  return { energy, peak, silences };
}

/**
 * Computes per-second visual motion & scene cut intensity (tiny 64x36 grayscale pass = ultra fast!).
 */
async function analyzeVisualMotion(videoPath, duration) {
  const buckets = Math.max(1, Math.ceil(duration));
  const motion = new Array(buckets).fill(0.2);
  const cuts = new Array(buckets).fill(0);
  const tmpRaw = path.join(path.dirname(videoPath), `_motion_${Date.now()}.raw`);
  const W = 48;
  const H = 27;
  const frameSize = W * H;
  try {
    const fps = duration > 1200 ? 1 : 2;
    const maxSec = Math.min(duration, 2700);
    await runCmd(FFMPEG_BIN, [
      '-v', 'error', '-y',
      '-t', String(maxSec),
      '-i', videoPath,
      '-an',
      '-vf', `fps=${fps},scale=${W}:${H},format=gray`,
      '-f', 'rawvideo', tmpRaw,
    ], { timeout: 120000 });

    const buf = fs.readFileSync(tmpRaw);
    const frameCount = Math.floor(buf.length / frameSize);
    const rawDiff = new Array(buckets).fill(0);
    const rawCounts = new Array(buckets).fill(0);

    for (let f = 1; f < frameCount; f++) {
      const prevOff = (f - 1) * frameSize;
      const curOff = f * frameSize;
      let diff = 0;
      for (let i = 0; i < frameSize; i++) {
        diff += Math.abs(buf[curOff + i] - buf[prevOff + i]);
      }
      const meanDiff = diff / (frameSize * 255);
      const sec = Math.min(buckets - 1, Math.floor(f / fps));
      rawDiff[sec] += meanDiff;
      rawCounts[sec] += 1;
      if (meanDiff > 0.22) cuts[sec] += 1;
    }

    const perSec = rawDiff.map((sum, i) => (rawCounts[i] ? sum / rawCounts[i] : 0));
    const sorted = [...perSec].filter((v) => v > 0.002).sort((a, b) => a - b);
    const ceil = sorted.length ? sorted[Math.floor(sorted.length * 0.95)] : 0.25;
    for (let s = 0; s < buckets; s++) {
      motion[s] = clamp(perSec[s] / Math.max(0.03, ceil), 0, 1);
    }
  } catch {
    // non-fatal
  } finally {
    if (fs.existsSync(tmpRaw)) fs.unlinkSync(tmpRaw);
  }
  return { motion, cuts };
}

function scoreTranscriptWindow(cues, start, end) {
  const inside = cues.filter((c) => c.end > start && c.start < end);
  if (!inside.length) return { score: 0, tags: [], text: '', punchCues: 0, density: 0, hasQuestionTwist: false };
  const text = inside.map((c) => c.text).join(' ').replace(/\s+/g, ' ').trim();
  let pts = 0;
  const tagCounts = {};
  for (const rule of HUMOR_WORDS) {
    const matches = text.match(rule.rx);
    if (matches?.length) {
      pts += Math.min(rule.pts * 2.2, matches.length * rule.pts);
      tagCounts[rule.tag] = (tagCounts[rule.tag] || 0) + matches.length;
    }
  }
  // Exclamation / question comedic cadence
  const excl = (text.match(/!/g) || []).length;
  const ques = (text.match(/\?/g) || []).length;
  pts += Math.min(14, excl * 3.5);
  const hasQuestionTwist = ques >= 1 && (excl >= 1 || /no|actually|wrong|wait|but|never/i.test(text));
  if (hasQuestionTwist) pts += 12;

  // Punchy short lines late in the clip (classic setup -> punchline rhythm!)
  const wordCount = text.split(/\s+/).filter(Boolean).length;
  const dur = Math.max(1, end - start);
  const wps = wordCount / dur;
  // Optimal comedic pace is lively (2.0 - 4.0 words/sec)
  if (wps >= 2.0 && wps <= 4.3) pts += 10;
  else if (wps > 4.3) pts += 7;

  // Penalize weak opening word
  const firstText = inside[0].text.trim();
  if (WEAK_START_RX.test(firstText)) pts -= 8;

  // Strong hook bonus (question or short bold opening)
  if (firstText.includes('?') || firstText.includes('!') || /\b(wait|stop|never|pov|when|bro|i tried|biggest)\b/i.test(firstText)) {
    pts += 9;
  }

  return {
    score: clamp(Math.round(pts), 0, 100),
    tags: Object.keys(tagCounts),
    text,
    punchCues: Object.values(tagCounts).reduce((a, b) => a + b, 0),
    density: Math.round(wps * 10) / 10,
    hasQuestionTwist,
  };
}

function buildWhyFunny({ trait, audioContrast, silenceBeats, motionScore, cutCount, tr, dur, sweetSpot }) {
  const parts = [];
  if (tr.tags.includes('laughter')) parts.push('contains clear laughter / reaction cues');
  if (silenceBeats >= 1 && audioContrast >= 0.45) parts.push('classic comedic pause followed by a sharp energy punchline');
  else if (audioContrast >= 0.5) parts.push('big volume/energy swing that pops out on Shorts feeds');
  if (tr.hasQuestionTwist) parts.push('sets up a question and flips it with a punchline twist');
  if (tr.tags.includes('twist')) parts.push('has an unexpected reversal or "oh no" moment');
  if (cutCount >= 3 || motionScore >= 0.65) parts.push('fast visual motion/cuts keep viewers from swiping');
  if (tr.density >= 2.4 && tr.density <= 4.5) parts.push(`punchy ${tr.density} words/sec delivery`);
  if (!parts.length) {
    if (trait === 'reaction') parts.push('strong vocal peak and high-energy reaction burst');
    else if (trait === 'chaos') parts.push('sudden visual energy spike and rapid scene pace');
    else parts.push('high relative audio-visual contrast compared to the rest of the video');
  }
  const metaFit = Math.abs(dur - sweetSpot) <= 10
    ? `Hits the live ${sweetSpot}s YouTube viral duration sweet spot.`
    : `Close to current ${sweetSpot}s trending Shorts pacing.`;
  return `${parts[0].charAt(0).toUpperCase() + parts[0].slice(1)}${parts[1] ? ` and ${parts[1]}` : ''}. ${metaFit}`;
}

function snapToCueBoundary(cues, rawStart, rawEnd, duration) {
  if (!cues.length) return [clamp(rawStart, 0, Math.max(0, duration - 10)), clamp(rawEnd, 0, duration)];
  let start = rawStart;
  let end = rawEnd;
  // Find best cue start near rawStart (prefer non-weak opening)
  const nearStart = cues.filter((c) => Math.abs(c.start - rawStart) <= 4.5);
  if (nearStart.length) {
    const strong = nearStart.find((c) => !WEAK_START_RX.test(c.text.trim()));
    start = (strong || nearStart[0]).start;
  }
  // Find cue end near rawEnd + tiny breathing room for the laugh/reaction tail
  const nearEnd = cues.filter((c) => Math.abs(c.end - rawEnd) <= 5.0);
  if (nearEnd.length) {
    const last = nearEnd[nearEnd.length - 1];
    end = Math.min(duration, last.end + 1.1);
  }
  return [clamp(start, 0, Math.max(0, duration - 8)), clamp(end, 0, duration)];
}

/**
 * Multi-signal Funny Factor + Live YouTube Viral Meta analyzer.
 */
export async function analyzeVideoForFunnyShorts({
  videoPath,
  probe,
  cues = [],
  radarMeta = null,
  desiredCount = 5,
  targetMin = 15,
  targetMax = 55,
  onProgress = () => {},
}) {
  const duration = Number(probe?.duration || 0);
  if (duration < 5) {
    throw new Error('Video is too short to analyze (must be at least 5 seconds).');
  }

  onProgress('Scanning audio punchlines & pauses', 35);
  const { energy, peak, silences } = await analyzeAudioTelemetry(videoPath, duration, probe.hasAudio);

  onProgress('Tracking visual motion & comedy cuts', 52);
  const { motion, cuts } = await analyzeVisualMotion(videoPath, duration);

  onProgress('Scoring funny moments vs. live YouTube meta', 68);

  const sweetSpot = clamp(radarMeta?.sweetSpotDuration || 32, targetMin, targetMax);
  const liveKeywords = (radarMeta?.topKeywords || []).map((k) => k.word.toLowerCase());

  // Short source videos (<= targetMax + 6): return full best cut + 1-2 micro cuts if >= 25s
  if (duration <= 24) {
    const tr = scoreTranscriptWindow(cues, 0, duration);
    return {
      telemetry: { duration, hasTranscript: cues.length > 0, silenceCount: silences.length, avgEnergy: avg(energy), avgMotion: avg(motion) },
      candidates: [{
        index: 1,
        start: 0,
        end: Math.round(duration * 10) / 10,
        duration: Math.round(duration * 10) / 10,
        dominantTrait: tr.score > 40 ? 'dialogue' : 'reaction',
        transcriptText: tr.text,
        whyFunny: `Short ${Math.round(duration)}s clip already fits right inside YouTube Shorts viral limits. Optimized with captions, hook banner & loudness polish.`,
        scores: {
          funny: clamp(Math.round(62 + Math.max(tr.score, avg(energy) * 100) * 0.3), 55, 96),
          timing: clamp(Math.round(65 + silences.length * 8), 55, 95),
          reaction: clamp(Math.round(avg(peak) * 100), 40, 96),
          visual: clamp(Math.round(avg(motion) * 100), 35, 95),
          metaFit: clamp(Math.round(92 - Math.abs(duration - sweetSpot) * 0.9), 65, 98),
          combined: 82,
        },
        hookTimestamp: formatClock(0),
        endTimestamp: formatClock(duration),
        tags: tr.tags,
      }],
    };
  }

  // Build candidate durations centered around the LIVE YouTube sweet spot
  const candDurs = [...new Set([
    clamp(Math.round(sweetSpot - 10), targetMin, targetMax),
    clamp(Math.round(sweetSpot), targetMin, targetMax),
    clamp(Math.round(Math.min(duration, sweetSpot + 12)), targetMin, targetMax),
  ])].filter((d) => d <= duration);

  const step = duration > 600 ? 6 : duration > 180 ? 4 : 3;
  const rawWindows = [];

  for (const winDur of candDurs) {
    for (let s = 0; s + winDur <= duration; s += step) {
      const e = s + winDur;
      const si = Math.floor(s);
      const ei = Math.min(energy.length, Math.ceil(e));
      if (ei <= si) continue;

      const winEnergy = energy.slice(si, ei);
      const winPeak = peak.slice(si, ei);
      const winMotion = motion.slice(si, ei);
      const winCuts = cuts.slice(si, ei).reduce((a, b) => a + b, 0);

      const meanE = avg(winEnergy);
      const maxE = Math.max(...winEnergy, 0);
      const minE = Math.min(...winEnergy, 0);
      const maxP = Math.max(...winPeak, 0);
      const contrast = clamp(maxE - minE, 0, 1);

      // Comedic timing: quiet pause right before a high-energy burst!
      const silInWin = silences.filter((sl) => sl.start >= s + 1 && sl.end <= e - 1.5);
      let setupPunchlineBoost = 0;
      for (const sl of silInWin) {
        const afterIdx = clamp(Math.floor(sl.end), 0, energy.length - 1);
        const afterEnergy = Math.max(
          energy[afterIdx] || 0,
          energy[Math.min(energy.length - 1, afterIdx + 1)] || 0,
        );
        if (afterEnergy >= 0.55) setupPunchlineBoost += 16;
      }

      // Opening 3s hook energy (crucial on Shorts so viewers don't swipe!)
      const hookEnergy = avg(energy.slice(si, Math.min(ei, si + 3)));
      const hookMotion = avg(motion.slice(si, Math.min(ei, si + 3)));

      // Late payoff bonus (last 35% peaks louder than middle -> punchline lands at end!)
      const splitIdx = si + Math.floor((ei - si) * 0.62);
      const latePeak = Math.max(...energy.slice(splitIdx, ei), 0);
      const earlyMean = avg(energy.slice(si, splitIdx));
      const payoffArc = latePeak > earlyMean + 0.14 ? 14 : 0;

      const tr = scoreTranscriptWindow(cues, s, e);

      // Live YouTube meta fit: duration alignment + trending keyword overlap
      const durDiff = Math.abs(winDur - sweetSpot);
      const durScore = clamp(100 - durDiff * 2.1, 45, 98);
      const lowerText = tr.text.toLowerCase();
      const kwHits = liveKeywords.filter((kw) => lowerText.includes(kw)).length;
      const metaFit = clamp(Math.round(durScore * 0.72 + (hookEnergy * 18) + Math.min(18, kwHits * 6)), 40, 99);

      const timingScore = clamp(Math.round(35 + contrast * 40 + setupPunchlineBoost + payoffArc), 20, 99);
      const reactionScore = clamp(Math.round(meanE * 42 + maxP * 40 + (tr.tags.includes('laughter') ? 22 : 0)), 20, 99);
      const visualScore = clamp(Math.round(avg(winMotion) * 62 + Math.min(30, winCuts * 6) + hookMotion * 14), 20, 99);

      // Weighted Funny Factor (adapts seamlessly whether transcript exists or not!)
      const funnyScore = cues.length
        ? clamp(Math.round(tr.score * 0.42 + timingScore * 0.24 + reactionScore * 0.22 + visualScore * 0.12), 25, 99)
        : clamp(Math.round(timingScore * 0.40 + reactionScore * 0.36 + visualScore * 0.24), 25, 99);

      const combined = clamp(Math.round(funnyScore * 0.68 + metaFit * 0.32), 25, 99);

      let dominantTrait = 'timing';
      if (cues.length && tr.score >= 60 && tr.score >= reactionScore) dominantTrait = 'dialogue';
      else if (reactionScore >= visualScore && reactionScore >= timingScore) dominantTrait = 'reaction';
      else if (visualScore >= reactionScore && visualScore >= timingScore) dominantTrait = 'chaos';

      rawWindows.push({
        start: s,
        end: e,
        duration: winDur,
        contrast,
        silenceBeats: silInWin.length,
        cutCount: winCuts,
        dominantTrait,
        tr,
        scores: {
          funny: funnyScore,
          timing: timingScore,
          reaction: reactionScore,
          visual: visualScore,
          metaFit,
          combined,
        },
      });
    }
  }

  rawWindows.sort((a, b) => b.scores.combined - a.scores.combined);

  // Pick top non-overlapping winners
  const chosen = [];
  for (const cand of rawWindows) {
    if (chosen.length >= desiredCount) break;
    const overlaps = chosen.some((c) => Math.min(c.end, cand.end) - Math.max(c.start, cand.start) > Math.min(cand.duration, c.duration) * 0.32);
    if (overlaps) continue;
    const [snappedStart, snappedEnd] = snapToCueBoundary(cues, cand.start, cand.end, duration);
    let finalStart = snappedStart;
    let finalEnd = snappedEnd;
    if (finalEnd - finalStart < 12) finalEnd = Math.min(duration, finalStart + 18);
    if (finalEnd - finalStart > 60) finalEnd = finalStart + 58;
    const finalDur = Math.round((finalEnd - finalStart) * 10) / 10;
    const finalTr = scoreTranscriptWindow(cues, finalStart, finalEnd);
    chosen.push({
      start: Math.round(finalStart * 10) / 10,
      end: Math.round(finalEnd * 10) / 10,
      duration: finalDur,
      dominantTrait: cand.dominantTrait,
      transcriptText: finalTr.text,
      tags: finalTr.tags,
      scores: cand.scores,
      whyFunny: buildWhyFunny({
        trait: cand.dominantTrait,
        audioContrast: cand.contrast,
        silenceBeats: cand.silenceBeats,
        motionScore: cand.scores.visual / 100,
        cutCount: cand.cutCount,
        tr: finalTr,
        dur: finalDur,
        sweetSpot,
      }),
      hookTimestamp: formatClock(finalStart),
      endTimestamp: formatClock(finalEnd),
    });
  }

  // Sort final presentation by combined viral-funny score descending
  chosen.sort((a, b) => b.scores.combined - a.scores.combined);
  chosen.forEach((c, idx) => { c.index = idx + 1; });

  return {
    telemetry: {
      duration: Math.round(duration * 10) / 10,
      hasTranscript: cues.length > 0,
      cueCount: cues.length,
      silenceCount: silences.length,
      avgEnergy: Math.round(avg(energy) * 100),
      avgMotion: Math.round(avg(motion) * 100),
      sweetSpotUsed: sweetSpot,
    },
    candidates: chosen,
  };
}

function avg(arr) {
  if (!arr?.length) return 0;
  return arr.reduce((a, b) => a + b, 0) / arr.length;
}
