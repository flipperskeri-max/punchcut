import fs from 'node:fs';
import path from 'node:path';
import { clamp, cuesToSrt, FFMPEG_BIN, runCmd } from './utils.mjs';

const W = 1080;
const H = 1920;

function formatAssTime(sec) {
  const t = Math.max(0, sec);
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = Math.floor(t % 60);
  const cs = Math.min(99, Math.round((t - Math.floor(t)) * 100));
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function escapeAssText(str = '') {
  return String(str || '')
    .replace(/\\/g, '')
    .replace(/[{}]/g, '')
    .replace(/\r?\n/g, ' ')
    .trim();
}

function escapeFilterPath(p) {
  return p.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
}

/**
 * Splits long subtitle cues into punchy 4-5 word viral Shorts lines.
 */
function chunkCuesForShorts(cues, start, end) {
  const clipped = [];
  for (const c of cues) {
    if (c.end <= start || c.start >= end) continue;
    const cs = Math.max(c.start, start) - start;
    const ce = Math.min(c.end, end) - start;
    if (ce - cs < 0.12) continue;
    const words = String(c.text || '').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
    if (!words.length) continue;
    const maxWords = 5;
    if (words.length <= maxWords || ce - cs < 1.2) {
      clipped.push({ start: cs, end: ce, text: words.join(' ') });
    } else {
      const chunks = Math.ceil(words.length / maxWords);
      const chunkDur = (ce - cs) / chunks;
      for (let i = 0; i < chunks; i++) {
        const piece = words.slice(i * maxWords, (i + 1) * maxWords).join(' ');
        clipped.push({
          start: cs + i * chunkDur,
          end: cs + (i + 1) * chunkDur,
          text: piece,
        });
      }
    }
  }
  return clipped;
}

const CAPTION_PRESETS = {
  bold: {
    font: 'Arial Black',
    size: 72,
    primary: '&H00FFFFFF',
    outlineColour: '&H00000000',
    backColour: '&H64000000',
    outline: 6,
    shadow: 3,
    borderStyle: 1,
    uppercase: true,
    marginV: 410,
  },
  yellow: {
    font: 'Arial Black',
    size: 74,
    primary: '&H0000EAFF', // bright viral yellow in ASS BGR
    outlineColour: '&H00000000',
    backColour: '&H64000000',
    outline: 6,
    shadow: 3,
    borderStyle: 1,
    uppercase: true,
    marginV: 410,
  },
  minimal: {
    font: 'Google Sans',
    size: 58,
    primary: '&H00FFFFFF',
    outlineColour: '&HAA111111',
    backColour: '&HBB111111',
    outline: 14,
    shadow: 0,
    borderStyle: 3,
    uppercase: false,
    marginV: 400,
  },
};

function wrapBannerText(text = '', maxPerLine = 22) {
  const words = escapeAssText(text).split(/\s+/).filter(Boolean);
  if (!words.length) return '';
  const lines = [];
  let cur = '';
  for (const w of words) {
    if (!cur) cur = w;
    else if ((cur + ' ' + w).length <= maxPerLine) cur += ' ' + w;
    else { lines.push(cur); cur = w; }
  }
  if (cur) lines.push(cur);
  return lines.slice(0, 2).join('\\N');
}

function buildAssFile({ cues, style = 'bold', hookBanner = '', durationSec = 30 }) {
  const preset = CAPTION_PRESETS[style] || CAPTION_PRESETS.bold;
  const header = `[Script Info]
Title: PunchCut Short
ScriptType: v4.00+
PlayResX: ${W}
PlayResY: ${H}
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Cap,${preset.font},${preset.size},${preset.primary},&H000000FF,${preset.outlineColour},${preset.backColour},-1,0,0,0,100,100,0,0,${preset.borderStyle},${preset.outline},${preset.shadow},2,70,70,${preset.marginV},1
Style: Hook,Arial Black,56,&H00141414,&H000000FF,&H00FFFFFF,&H00FFFFFF,-1,0,0,0,100,100,0,0,3,22,0,8,90,90,220,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;
  const lines = [];
  const cleanHook = wrapBannerText(hookBanner);
  if (cleanHook) {
    const hookEnd = Math.min(durationSec, 3.6);
    lines.push(`Dialogue: 2,${formatAssTime(0)},${formatAssTime(hookEnd)},Hook,,0,0,0,,{\\fad(120,250)}${cleanHook.toUpperCase()}`);
  }
  if (style !== 'none') {
    for (const c of cues) {
      const txt = escapeAssText(preset.uppercase ? c.text.toUpperCase() : c.text);
      if (!txt) continue;
      lines.push(`Dialogue: 1,${formatAssTime(c.start)},${formatAssTime(c.end)},Cap,,0,0,0,,{\\fad(50,50)}${txt}`);
    }
  }
  return header + lines.join('\n') + '\n';
}

/**
 * Renders one vertical 1080x1920 Short MP4 + SRT + Thumbnail JPG.
 */
export async function renderShort({
  sourcePath,
  outDir,
  shortId,
  start,
  end,
  cues = [],
  framing = 'blur',   // 'blur' | 'crop'
  cropX = 0.5,
  captionStyle = 'bold', // 'bold' | 'yellow' | 'minimal' | 'none'
  hookBanner = '',
  hasAudio = true,
}) {
  const safeStart = Math.max(0, Number(start) || 0);
  const safeEnd = Math.max(safeStart + 1, Number(end) || safeStart + 15);
  const length = safeEnd - safeStart;
  const x = clamp(Number(cropX) || 0.5, 0, 1);

  const mp4File = `${shortId}.mp4`;
  const srtFile = `${shortId}.srt`;
  const thumbFile = `${shortId}.jpg`;
  const assFile = path.join(outDir, `${shortId}.ass`);

  const mp4Path = path.join(outDir, mp4File);
  const srtPath = path.join(outDir, srtFile);
  const thumbPath = path.join(outDir, thumbFile);

  const shortCues = chunkCuesForShorts(cues, safeStart, safeEnd);
  if (shortCues.length) {
    fs.writeFileSync(srtPath, cuesToSrt(shortCues), 'utf8');
  }

  const useAss = Boolean((captionStyle !== 'none' && shortCues.length) || hookBanner.trim());
  if (useAss) {
    fs.writeFileSync(assFile, buildAssFile({
      cues: shortCues,
      style: captionStyle,
      hookBanner,
      durationSec: length,
    }), 'utf8');
  }

  const assFilter = useAss ? `,ass='${escapeFilterPath(assFile)}'` : '';
  let filterComplex;
  if (framing === 'crop') {
    filterComplex = `[0:v]fps=30,crop=w=min(iw\\,ih*9/16):h=min(ih\\,iw*16/9):x=(iw-min(iw\\,ih*9/16))*${x.toFixed(3)}:y=(ih-min(ih\\,iw*16/9))/2,scale=${W}:${H}:flags=bilinear,setsar=1${assFilter}[v]`;
  } else {
    // Fast Bokeh Blur-Fit: lock fps=30 before split so filtergraph skips redundant 60fps frames
    filterComplex =
      `[0:v]fps=30,split=2[bg][fg];` +
      `[bg]scale=180:320:force_original_aspect_ratio=increase,crop=180:320,gblur=sigma=8,eq=brightness=-0.12:saturation=1.2,scale=${W}:${H}:flags=fast_bilinear[bgb];` +
      `[fg]scale=${W}:${H}:force_original_aspect_ratio=decrease:flags=bilinear[fgs];` +
      `[bgb][fgs]overlay=(W-w)/2:(H-h)/2,setsar=1${assFilter}[v]`;
  }

  const args = [
    '-v', 'error', '-y',
    '-ss', safeStart.toFixed(3),
    '-t', length.toFixed(3),
    '-i', sourcePath,
    '-filter_complex', filterComplex,
    '-map', '[v]',
  ];

  if (hasAudio) {
    args.push(
      '-map', '0:a?',
      '-af', 'loudnorm=I=-15:TP=-1.5:LRA=11',
      '-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-ar', '44100',
    );
  }

  args.push(
    '-c:v', 'libx264',
    '-preset', 'superfast',
    '-crf', '23',
    '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart',
    '-shortest',
    mp4Path,
  );

  const renderTimeout = Math.max(600000, Math.round(length * 15000));
  try {
    await runCmd(FFMPEG_BIN, args, { timeout: renderTimeout });
  } catch (err) {
    if (fs.existsSync(mp4Path)) {
      try { fs.unlinkSync(mp4Path); } catch {}
    }
    if (err.killed) {
      throw new Error(`ffmpeg render timed out after ${Math.round(renderTimeout / 1000)}s while creating ${mp4File}.`);
    }
    const detail = String(err.stderr || '').trim().split('\n').slice(-4).join(' | ');
    throw new Error(detail ? `ffmpeg failed: ${detail}` : err.message);
  } finally {
    if (fs.existsSync(assFile)) fs.unlinkSync(assFile);
  }

  // Generate crisp vertical thumbnail at ~1.5s into the Short (so hook banner + action appear)
  try {
    await runCmd(FFMPEG_BIN, [
      '-v', 'error', '-y',
      '-ss', Math.min(1.2, length * 0.25).toFixed(2),
      '-i', mp4Path,
      '-frames:v', '1',
      '-q:v', '3',
      '-vf', 'scale=540:960',
      thumbPath,
    ], { timeout: 30000 });
  } catch {
    // non-fatal
  }

  const stat = fs.statSync(mp4Path);
  return {
    videoFile: mp4File,
    srtFile: shortCues.length ? srtFile : null,
    thumbnailFile: fs.existsSync(thumbPath) ? thumbFile : null,
    sizeBytes: stat.size,
    captionCount: shortCues.length,
  };
}
