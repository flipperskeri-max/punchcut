const state = {
  activeTab: 'create',
  currentProject: null,
  selectedShortId: null,
  pollTimer: null,
  radarData: null,
};

const $ = (id) => document.getElementById(id);

function esc(str = '') {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtNum(n) {
  const v = Number(n) || 0;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(v >= 10_000_000 ? 0 : 1)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(v >= 100_000 ? 0 : 1)}K`;
  return String(Math.round(v));
}

function fmtClock(sec) {
  const t = Math.max(0, Number(sec) || 0);
  const m = Math.floor(t / 60);
  const s = Math.floor(t % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

let toastTimer;
function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2200);
}

async function copyText(text, label = 'Copied') {
  try {
    await navigator.clipboard.writeText(text);
    toast(label);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    toast(label);
  }
}

async function api(url, opts = {}) {
  const res = await fetch(url, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

// NAVIGATION
function switchTab(tab) {
  state.activeTab = tab;
  document.querySelectorAll('.nav-tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${tab}`));
  if (tab === 'radar') loadRadar(false);
  if (tab === 'library') loadLibrary();
}

document.querySelectorAll('[data-tab]').forEach((el) => {
  el.addEventListener('click', () => switchTab(el.dataset.tab));
});
document.querySelector('[data-nav="create"]').addEventListener('click', () => switchTab('create'));

// HEALTH & LIVE PULSE
async function checkHealth() {
  try {
    const h = await api('/api/health');
    const pill = $('statusPill');
    const txt = $('statusText');
    if (h.youtube?.connected) {
      pill.className = 'status-pill live';
      txt.textContent = 'YT Live';
    } else {
      pill.className = 'status-pill warn';
      txt.textContent = 'Local Mode';
    }
  } catch {
    $('statusPill').className = 'status-pill warn';
    $('statusText').textContent = 'Offline';
  }
}

async function loadMetaPulse() {
  try {
    const data = await api(`/api/radar?region=${encodeURIComponent($('optRegion').value)}&niche=${encodeURIComponent($('optNiche').value)}`);
    state.radarData = data;
    const m = data.meta;
    const tags = (m.topHashtags || []).slice(0, 3).map((h) => h.tag).join(' ');
    $('metaPulseText').innerHTML = data.live
      ? `Sweet spot: <strong class="mono">${m.sweetSpotDuration}s</strong> (${m.optimalDurationRange[0]}–${m.optimalDurationRange[1]}s) · Top hook: <strong>${esc(m.hookPatterns[0]?.label || 'Curiosity')}</strong> · <span class="mono">${esc(tags)}</span>`
      : `Using calibrated Shorts baseline (<strong class="mono">${m.sweetSpotDuration}s</strong> sweet spot) · ${esc(tags)}`;
  } catch {
    $('metaPulseText').textContent = 'Ready to analyze videos.';
  }
}

$('optRegion').addEventListener('change', loadMetaPulse);
$('optNiche').addEventListener('change', loadMetaPulse);

// CREATE FROM YOUTUBE URL
$('urlForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const url = $('ytUrlInput').value.trim();
  if (!url) return toast('Paste a YouTube URL first.');
  await startUrlProject(url);
});

async function startUrlProject(url) {
  const btn = $('urlSubmitBtn');
  btn.disabled = true;
  try {
    const { project } = await api('/api/projects/url', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url,
        niche: $('optNiche').value,
        region: $('optRegion').value,
        count: Number($('optCount').value),
        framing: $('optFraming').value,
        captionStyle: $('optCaptionStyle').value,
      }),
    });
    switchTab('create');
    openProject(project);
    toast('Queued for live YouTube analysis & cutting');
  } catch (err) {
    toast(err.message);
  } finally {
    btn.disabled = false;
  }
}

// UPLOAD VIDEO (streaming XHR for progress bar)
const dropzone = $('dropzone');
const fileInput = $('videoFileInput');

['dragenter', 'dragover'].forEach((ev) => {
  dropzone.addEventListener(ev, (e) => {
    e.preventDefault();
    dropzone.classList.add('dragover');
  });
});
['dragleave', 'drop'].forEach((ev) => {
  dropzone.addEventListener(ev, (e) => {
    e.preventDefault();
    dropzone.classList.remove('dragover');
  });
});
dropzone.addEventListener('drop', (e) => {
  const file = e.dataTransfer?.files?.[0];
  if (file) uploadVideoFile(file);
});
fileInput.addEventListener('change', () => {
  const file = fileInput.files?.[0];
  if (file) uploadVideoFile(file);
  fileInput.value = '';
});

function uploadVideoFile(file) {
  const wrap = $('uploadProgressWrap');
  const label = $('uploadProgressLabel');
  const pct = $('uploadProgressPct');
  const fill = $('uploadProgressFill');
  wrap.classList.remove('hidden');
  label.textContent = `Uploading ${file.name}...`;
  pct.textContent = '0%';
  fill.style.width = '0%';

  const qs = new URLSearchParams({
    niche: $('optNiche').value,
    region: $('optRegion').value,
    count: $('optCount').value,
    framing: $('optFraming').value,
    captionStyle: $('optCaptionStyle').value,
  });

  const xhr = new XMLHttpRequest();
  xhr.open('POST', `/api/projects/upload?${qs.toString()}`);
  xhr.setRequestHeader('X-Filename', encodeURIComponent(file.name));
  xhr.upload.onprogress = (ev) => {
    if (ev.lengthComputable) {
      const p = Math.round((ev.loaded / ev.total) * 100);
      pct.textContent = `${p}%`;
      fill.style.width = `${p}%`;
    }
  };
  xhr.onload = () => {
    wrap.classList.add('hidden');
    try {
      const data = JSON.parse(xhr.responseText);
      if (xhr.status >= 200 && xhr.status < 300 && data.project) {
        openProject(data.project);
        toast('Uploaded! Finding funniest moments...');
      } else {
        toast(data.error || 'Upload failed');
      }
    } catch {
      toast('Upload failed');
    }
  };
  xhr.onerror = () => {
    wrap.classList.add('hidden');
    toast('Upload error — check server connection.');
  };
  xhr.send(file);
}

// PROJECT WORKSPACE & POLLING
function openProject(project) {
  state.currentProject = project;
  state.selectedShortId = project.shorts?.[0]?.id || null;
  $('createHero').classList.add('hidden');
  $('composerCard').classList.add('hidden');
  $('metaPulse').classList.add('hidden');
  $('workspace').classList.remove('hidden');
  renderWorkspace();
  startPolling(project.id);
}

$('backToNewBtn').addEventListener('click', () => {
  stopPolling();
  state.currentProject = null;
  state.selectedShortId = null;
  $('workspace').classList.add('hidden');
  $('createHero').classList.remove('hidden');
  $('composerCard').classList.remove('hidden');
  $('metaPulse').classList.remove('hidden');
});

function stopPolling() {
  if (state.pollTimer) {
    clearTimeout(state.pollTimer);
    state.pollTimer = null;
  }
}

async function startPolling(id) {
  stopPolling();
  const tick = async () => {
    try {
      const { project } = await api(`/api/projects/${encodeURIComponent(id)}`);
      if (state.currentProject?.id !== id) return;
      state.currentProject = project;
      if (!state.selectedShortId && project.shorts?.length) {
        state.selectedShortId = project.shorts[0].id;
      }
      renderWorkspace();
      if (project.status === 'queued' || project.status === 'processing') {
        state.pollTimer = setTimeout(tick, 1800);
      }
    } catch {
      state.pollTimer = setTimeout(tick, 3000);
    }
  };
  if (state.currentProject && (state.currentProject.status === 'queued' || state.currentProject.status === 'processing')) {
    state.pollTimer = setTimeout(tick, 1200);
  }
}

// ATTACH SRT / TRANSCRIPT
$('attachSrtBtn').addEventListener('click', () => $('srtFileInput').click());
$('srtFileInput').addEventListener('change', async () => {
  const file = $('srtFileInput').files?.[0];
  if (!file || !state.currentProject) return;
  const text = await file.text();
  try {
    const { project } = await api(`/api/projects/${state.currentProject.id}/transcript`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ transcript: text }),
    });
    openProject(project);
    toast('Transcript added — re-analyzing with dialogue humor');
  } catch (err) {
    toast(err.message);
  }
  $('srtFileInput').value = '';
});

function renderWorkspace() {
  const p = state.currentProject;
  if (!p) return;
  $('jobTitle').textContent = p.title || 'Untitled Video';
  $('jobStatusLabel').textContent = p.status === 'ready' ? 'Analysis Complete' : p.status === 'error' ? 'Error' : 'Analyzing & Rendering';
  $('jobStage').textContent = p.stage || p.status;
  $('jobPct').textContent = `${p.progress || 0}%`;
  $('jobProgressFill').style.width = `${p.progress || 0}%`;

  const isWorking = p.status === 'queued' || p.status === 'processing';
  $('progressSection').classList.toggle('hidden', p.status === 'ready');
  $('attachSrtBtn').classList.toggle('hidden', isWorking || p.status === 'error');

  if (p.error) {
    $('jobErrorBox').classList.remove('hidden');
    $('jobErrorBox').textContent = p.error;
  } else {
    $('jobErrorBox').classList.add('hidden');
  }

  // Telemetry chips
  const strip = $('telemetryStrip');
  if (p.telemetry || p.probe) {
    strip.classList.remove('hidden');
    const chips = [];
    if (p.probe?.duration) chips.push(`<span class="pill mono">${fmtClock(p.probe.duration)} source</span>`);
    if (p.telemetry?.hasTranscript) {
      chips.push(`<span class="pill green">Dialogue + Audio + Visual</span>`);
    } else if (p.telemetry) {
      chips.push(`<span class="pill amber">Audio + Visual Humor (add SRT for captions)</span>`);
    }
    if (p.telemetry?.silenceCount != null) chips.push(`<span class="pill">${p.telemetry.silenceCount} comedic pauses</span>`);
    if (p.metaSnapshot?.sweetSpotDuration) {
      chips.push(`<span class="pill red">YT Meta target: ${p.metaSnapshot.sweetSpotDuration}s</span>`);
    }
    strip.innerHTML = chips.join('');
  } else {
    strip.classList.add('hidden');
  }

  // Shorts list
  const shorts = p.shorts || [];
  if (!shorts.length) {
    $('shortsSection').classList.add('hidden');
    return;
  }
  $('shortsSection').classList.remove('hidden');
  $('shortsSummary').textContent = `${shorts.length} funny Shorts ranked by humor + live YouTube meta fit.`;

  $('shortsGrid').innerHTML = shorts.map((s) => {
    const sel = s.id === state.selectedShortId ? 'selected' : '';
    const thumbUrl = s.thumbnailFile ? `/media/${p.id}/${s.thumbnailFile}?v=${encodeURIComponent(s.renderedAt || '')}` : '';
    return `
      <div class="short-card ${sel}" data-short-id="${esc(s.id)}">
        <div class="short-thumb">
          ${thumbUrl ? `<img src="${thumbUrl}" alt="Short #${s.index}" />` : ''}
          <div class="short-score-badge">${s.scores?.combined || 0}</div>
          <div class="short-dur-badge">${Math.round(s.duration)}s</div>
        </div>
        <div class="short-card-body">
          <div class="short-card-title">${esc(s.packaging?.bestTitle || `Funny Short #${s.index}`)}</div>
          <div class="short-card-meta">${fmtClock(s.start)}–${fmtClock(s.end)} · Funny ${s.scores?.funny || 0}</div>
        </div>
      </div>
    `;
  }).join('');

  $('shortsGrid').querySelectorAll('[data-short-id]').forEach((el) => {
    el.addEventListener('click', () => {
      state.selectedShortId = el.dataset.shortId;
      renderWorkspace();
    });
  });

  renderInspector(p, shorts.find((s) => s.id === state.selectedShortId) || shorts[0]);
}

function renderInspector(project, s) {
  if (!s) return $('shortInspector').classList.add('hidden');
  $('shortInspector').classList.remove('hidden');
  $('inspEyebrow').textContent = `Short #${s.index} · ${fmtClock(s.start)}–${fmtClock(s.end)} (${Math.round(s.duration)}s)`;
  $('inspHeading').textContent = `${s.dominantTrait ? s.dominantTrait.toUpperCase() : 'COMEDY'} CUT`;
  $('inspScores').innerHTML = `
    <span class="score-chip funny">FUNNY ${s.scores?.funny || 0}</span>
    <span class="score-chip viral">VIRAL ${s.scores?.combined || 0}</span>
  `;

  const videoEl = $('inspVideo');
  const nextSrc = `/media/${project.id}/${s.videoFile}?v=${encodeURIComponent(s.renderedAt || '1')}`;
  if (videoEl.getAttribute('src') !== nextSrc) {
    videoEl.setAttribute('src', nextSrc);
    videoEl.load();
  }

  $('inspWhy').innerHTML = `<strong>Why viewers will laugh:</strong> ${esc(s.whyFunny)}${s.transcriptText ? `<br><span class="muted">"${esc(s.transcriptText.slice(0, 170))}${s.transcriptText.length > 170 ? '…' : ''}"</span>` : ''}`;

  const barDefs = [
    ['Comic Timing', s.scores?.timing || 0],
    ['Reaction / Laugh', s.scores?.reaction || 0],
    ['Visual Motion', s.scores?.visual || 0],
    ['YT Meta Fit', s.scores?.metaFit || 0],
  ];
  $('inspScoreBars').innerHTML = barDefs.map(([label, val]) => `
    <div class="sbar">
      <div class="sbar-top"><span>${label}</span><span class="mono">${val}</span></div>
      <div class="sbar-track"><div class="sbar-fill" style="width:${val}%"></div></div>
    </div>
  `).join('');

  $('editStart').value = s.start;
  $('editEnd').value = s.end;
  $('editFraming').value = s.framing || 'blur';
  $('editCaptionStyle').value = s.captionStyle || 'yellow';
  $('editCropX').value = s.cropX ?? 0.5;
  $('cropXVal').textContent = `${Math.round((s.cropX ?? 0.5) * 100)}%`;
  $('cropXField').classList.toggle('hidden', $('editFraming').value !== 'crop');
  $('editHook').value = s.hookBanner || '';

  $('downloadMp4Btn').href = `/media/${project.id}/${s.videoFile}?download=1`;
  $('downloadMp4Btn').setAttribute('download', `punchcut-short-${s.index}.mp4`);
  if (s.srtFile) {
    $('downloadSrtBtn').classList.remove('hidden');
    $('downloadSrtBtn').href = `/media/${project.id}/${s.srtFile}?download=1`;
    $('downloadSrtBtn').setAttribute('download', `punchcut-short-${s.index}.srt`);
  } else {
    $('downloadSrtBtn').classList.add('hidden');
  }

  renderPackaging(s.packaging, s.hookBanner, (chosenHook) => {
    $('editHook').value = chosenHook;
    toast('Hook banner updated — click Re-render to burn in');
  });
}

function renderPackaging(pkg, activeHook, onSelectHook) {
  if (!pkg) return;
  $('pkgHooks').innerHTML = (pkg.hookBanners || []).map((h) => `
    <button type="button" class="chip ${h === activeHook ? 'active' : ''}" data-hook="${esc(h)}">${esc(h)}</button>
  `).join('');
  $('pkgHooks').querySelectorAll('[data-hook]').forEach((btn) => {
    btn.addEventListener('click', () => {
      $('pkgHooks').querySelectorAll('.chip').forEach((c) => c.classList.remove('active'));
      btn.classList.add('active');
      onSelectHook(btn.dataset.hook);
    });
  });

  $('pkgTitles').innerHTML = (pkg.titles || []).map((t, idx) => `
    <div class="title-row" data-copy-title="${esc(t.title)}">
      <div class="title-row-main">
        <div class="title-row-text">${idx + 1}. ${esc(t.title)}</div>
        <div class="title-row-meta">
          <span>${esc(t.formula)}</span>
          <span class="mono">${t.length} chars${t.phoneSafe ? ' · phone safe' : ' · truncates on phone'}</span>
        </div>
      </div>
      <div class="title-row-right">
        ${t.testCandidate ? '<span class="tag-test">TEST</span>' : ''}
        <span class="mono muted">${t.score}</span>
      </div>
    </div>
  `).join('');
  $('pkgTitles').querySelectorAll('[data-copy-title]').forEach((row) => {
    row.addEventListener('click', () => copyText(row.dataset.copyTitle, 'Title copied'));
  });

  $('pkgDesc').value = pkg.description || '';
  const dc = pkg.descChecks || { length: (pkg.description || '').length, limit: 5000, ok: true };
  $('pkgDescCheck').textContent = `${dc.length} / ${dc.limit}`;
  $('pkgDescCheck').className = `check-badge ${dc.ok ? 'ok' : 'warn'}`;

  $('pkgHashtags').innerHTML = (pkg.hashtags || []).map((h) => `
    <button type="button" class="chip hash" data-hash="${esc(h)}">${esc(h)}</button>
  `).join('');
  $('pkgHashtags').querySelectorAll('[data-hash]').forEach((btn) => {
    btn.addEventListener('click', () => copyText(btn.dataset.hash, `Copied ${btn.dataset.hash}`));
  });

  const tagsStr = (pkg.tags || []).join(', ');
  $('pkgTags').value = tagsStr;
  $('pkgTagsCheck').textContent = `${pkg.tagsCharCount || tagsStr.length} / ${pkg.tagsLimit || 500}`;
  $('pkgTagsCheck').className = `check-badge ${(pkg.tagsCharCount || 0) <= 500 ? 'ok' : 'warn'}`;
}

$('editFraming').addEventListener('change', () => {
  $('cropXField').classList.toggle('hidden', $('editFraming').value !== 'crop');
});
$('editCropX').addEventListener('input', () => {
  $('cropXVal').textContent = `${Math.round(Number($('editCropX').value) * 100)}%`;
});

$('rerenderForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const p = state.currentProject;
  const short = p?.shorts?.find((x) => x.id === state.selectedShortId);
  if (!p || !short) return;
  const btn = $('rerenderBtn');
  btn.disabled = true;
  btn.textContent = 'Rendering...';
  try {
    const { short: updated } = await api(`/api/projects/${p.id}/shorts/${short.id}/rerender`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        start: Number($('editStart').value),
        end: Number($('editEnd').value),
        framing: $('editFraming').value,
        cropX: Number($('editCropX').value),
        captionStyle: $('editCaptionStyle').value,
        hookBanner: $('editHook').value,
      }),
    });
    const idx = p.shorts.findIndex((x) => x.id === short.id);
    if (idx >= 0) p.shorts[idx] = updated;
    renderWorkspace();
    toast('Short re-rendered');
  } catch (err) {
    toast(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Re-render Short';
  }
});

$('regenMetaBtn').addEventListener('click', async () => {
  const p = state.currentProject;
  const short = p?.shorts?.find((x) => x.id === state.selectedShortId);
  if (!p || !short) return;
  const btn = $('regenMetaBtn');
  btn.disabled = true;
  try {
    const { short: updated } = await api(`/api/projects/${p.id}/shorts/${short.id}/regenerate-meta`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ region: p.region, niche: p.niche, force: true }),
    });
    const idx = p.shorts.findIndex((x) => x.id === short.id);
    if (idx >= 0) p.shorts[idx] = updated;
    renderWorkspace();
    toast('Refreshed against live YouTube meta');
  } catch (err) {
    toast(err.message);
  } finally {
    btn.disabled = false;
  }
});

$('copyDescBtn').addEventListener('click', () => copyText($('pkgDesc').value, 'Description copied'));
$('copyTagsBtn').addEventListener('click', () => copyText($('pkgTags').value, 'SEO tags copied'));
$('copyHashtagsBtn').addEventListener('click', () => {
  const s = state.currentProject?.shorts?.find((x) => x.id === state.selectedShortId);
  if (s?.packaging?.hashtags) copyText(s.packaging.hashtags.join(' '), 'Hashtags copied');
});
$('copyAllPkgBtn').addEventListener('click', () => {
  const s = state.currentProject?.shorts?.find((x) => x.id === state.selectedShortId);
  const pkg = s?.packaging;
  if (!pkg) return;
  const all = [
    `HOOK BANNER: ${s.hookBanner || pkg.selectedHook}`,
    '',
    'TOP TITLES:',
    ...(pkg.titles || []).slice(0, 3).map((t, i) => `${i + 1}. ${t.title}`),
    '',
    'DESCRIPTION:',
    pkg.description,
    '',
    `TAGS: ${(pkg.tags || []).join(', ')}`,
  ].join('\n');
  copyText(all, 'Full YouTube package copied');
});

// VIRAL RADAR
$('radarRefreshBtn').addEventListener('click', () => loadRadar(true));
$('radarRegion').addEventListener('change', () => loadRadar(false));
$('radarNiche').addEventListener('change', () => loadRadar(false));
$('radarQuery').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') loadRadar(false);
});

async function loadRadar(force = false) {
  const btn = $('radarRefreshBtn');
  btn.disabled = true;
  btn.textContent = 'Scanning...';
  try {
    const qs = new URLSearchParams({
      region: $('radarRegion').value,
      niche: $('radarNiche').value,
      q: $('radarQuery').value.trim(),
      force: force ? '1' : '0',
    });
    const data = await api(`/api/radar?${qs.toString()}`);
    state.radarData = data;
    renderRadar(data);
  } catch (err) {
    toast(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Refresh Live';
  }
}

function renderRadar(data) {
  const m = data.meta || {};
  const warn = $('radarWarning');
  if (data.warning) {
    warn.classList.remove('hidden');
    warn.textContent = data.warning;
  } else {
    warn.classList.add('hidden');
  }

  $('radarKpis').innerHTML = `
    <div class="kpi">
      <div class="eyebrow">Sweet Spot Length</div>
      <div class="kpi-val">${m.sweetSpotDuration || 32}s</div>
      <div class="kpi-sub">Range ${m.optimalDurationRange?.[0] || 18}–${m.optimalDurationRange?.[1] || 48}s</div>
    </div>
    <div class="kpi">
      <div class="eyebrow">Top Hook Pattern</div>
      <div class="kpi-val" style="font-size:18px;font-family:var(--font)">${esc(m.hookPatterns?.[0]?.label || 'Curiosity')}</div>
      <div class="kpi-sub">${m.hookPatterns?.[0]?.sharePct || 0}% of trending sample</div>
    </div>
    <div class="kpi">
      <div class="eyebrow">Avg Title Length</div>
      <div class="kpi-val">${m.avgTitleLength || 44}</div>
      <div class="kpi-sub">chars (mobile cuts ~60)</div>
    </div>
    <div class="kpi">
      <div class="eyebrow">Emoji Rate</div>
      <div class="kpi-val">${m.emojiSharePct || 0}%</div>
      <div class="kpi-sub">${m.shortsSharePct || 0}% are Shorts</div>
    </div>
  `;

  $('radarHooks').innerHTML = (m.hookPatterns || []).length
    ? m.hookPatterns.map((hp) => `
      <div class="pattern-row">
        <div class="pattern-top">
          <strong>${esc(hp.label)}</strong>
          <span class="mono muted">${hp.sharePct}% · ${fmtNum(hp.avgVelocity)} views/hr</span>
        </div>
        <div class="sbar-track"><div class="sbar-fill" style="width:${Math.min(100, hp.sharePct * 2)}%;background:var(--accent)"></div></div>
      </div>
    `).join('')
    : '<span class="muted">No hook patterns sampled yet.</span>';

  $('radarHashtags').innerHTML = (m.topHashtags || []).map((h) => `
    <button type="button" class="chip hash" data-rhash="${esc(h.tag)}">${esc(h.tag)}</button>
  `).join('');
  $('radarHashtags').querySelectorAll('[data-rhash]').forEach((b) => {
    b.addEventListener('click', () => copyText(b.dataset.rhash, `Copied ${b.dataset.rhash}`));
  });

  $('radarAngles').innerHTML = (m.clickbaitAngles || []).map((a) => `
    <div class="angle-item">
      <strong>${esc(a.style)}: "${esc(a.example)}"</strong>
      <span>${esc(a.why)}</span>
    </div>
  `).join('');

  const laughs = m.viewerLaughSignals || [];
  if (laughs.length) {
    $('radarLaughCard').classList.remove('hidden');
    $('radarLaughs').innerHTML = laughs.map((c) => `
      <div class="laugh-item">
        "${esc(c.text)}"
        <footer>👍 ${fmtNum(c.likes)} likes</footer>
      </div>
    `).join('');
  } else {
    $('radarLaughCard').classList.add('hidden');
  }

  $('radarStamp').textContent = data.fetchedAt
    ? `${data.live ? 'Live' : 'Baseline'}${data.cached ? ' (cached)' : ''} · ${new Date(data.fetchedAt).toLocaleTimeString()}`
    : '';

  const vids = data.videos || [];
  $('radarVideos').innerHTML = vids.length
    ? vids.map((v) => `
      <div class="viral-card">
        <div class="viral-thumb">
          <img src="${esc(v.thumbnail)}" alt="${esc(v.title)}" loading="lazy" />
          <div class="viral-badges">
            <span class="vbadge hot">VIRAL ${v.viralIndex}</span>
            <span class="vbadge">${fmtClock(v.durationSec)}${v.isShort ? ' SHORT' : ''}</span>
          </div>
        </div>
        <div class="viral-body">
          <div class="viral-title">${esc(v.title)}</div>
          <div class="muted">${esc(v.channel)}</div>
          <div class="viral-stats">
            <span>${fmtNum(v.views)} views</span>
            <span>${fmtNum(v.viewsPerHour)}/hr</span>
            <span>${v.likeRate}% likes</span>
          </div>
          <div class="viral-actions">
            <button class="btn btn-primary btn-xs" data-clip-url="${esc(v.url)}">Analyze &amp; Clip</button>
            <a class="btn btn-ghost btn-xs" href="${esc(v.shortsUrl || v.url)}" target="_blank" rel="noopener">Open YT ↗</a>
            <button class="btn btn-ghost btn-xs" data-copy-vtitle="${esc(v.title)}">Copy Title</button>
          </div>
        </div>
      </div>
    `).join('')
    : '<div class="empty-state">No live videos returned. Try refreshing or changing region.</div>';

  $('radarVideos').querySelectorAll('[data-clip-url]').forEach((btn) => {
    btn.addEventListener('click', () => startUrlProject(btn.dataset.clipUrl));
  });
  $('radarVideos').querySelectorAll('[data-copy-vtitle]').forEach((btn) => {
    btn.addEventListener('click', () => copyText(btn.dataset.copyVtitle, 'Title copied'));
  });
}

// INSTANT CONCEPT GENERATOR
$('conceptForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const topic = $('conceptTopic').value.trim();
  if (!topic) return toast('Enter a video idea first.');
  const btn = $('conceptBtn');
  btn.disabled = true;
  btn.textContent = 'Generating...';
  try {
    const { concept } = await api('/api/radar/concept', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        topic,
        region: $('radarRegion').value,
        niche: $('radarNiche').value,
      }),
    });
    const out = $('conceptOutput');
    out.classList.remove('hidden');
    out.innerHTML = `
      <div>
        <div class="eyebrow">Top Clickbait Hooks (on-screen 0–3s)</div>
        <div class="chip-row" style="margin:8px 0 14px">
          ${concept.hookBanners.map((h) => `<button type="button" class="chip" data-c="${esc(h)}">${esc(h)}</button>`).join('')}
        </div>
        <div class="eyebrow">Top Ranked Titles</div>
        <div class="titles-list" style="margin-top:8px">
          ${concept.titles.slice(0, 5).map((t, i) => `
            <div class="title-row" data-c="${esc(t.title)}">
              <div class="title-row-main">
                <div class="title-row-text">${i + 1}. ${esc(t.title)}</div>
                <div class="title-row-meta"><span>${esc(t.formula)}</span><span class="mono">${t.length} chars</span></div>
              </div>
              <div class="title-row-right">${t.testCandidate ? '<span class="tag-test">TEST</span>' : ''}<span class="mono muted">${t.score}</span></div>
            </div>
          `).join('')}
        </div>
      </div>
      <div>
        <div class="eyebrow">Description (${concept.descChecks.length} / 5000)</div>
        <textarea rows="5" readonly style="margin:8px 0 12px">${esc(concept.description)}</textarea>
        <div class="eyebrow">Hashtags</div>
        <div class="chip-row" style="margin:8px 0 12px">
          ${concept.hashtags.map((h) => `<button type="button" class="chip hash" data-c="${esc(h)}">${esc(h)}</button>`).join('')}
        </div>
        <div class="eyebrow">SEO Tags (${concept.tagsCharCount} / 500)</div>
        <textarea rows="2" readonly style="margin-top:8px">${esc(concept.tags.join(', '))}</textarea>
      </div>
    `;
    out.querySelectorAll('[data-c]').forEach((el) => {
      el.addEventListener('click', () => copyText(el.dataset.c, 'Copied'));
    });
  } catch (err) {
    toast(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Generate Package';
  }
});

// LIBRARY
async function loadLibrary() {
  try {
    const { projects } = await api('/api/projects');
    const grid = $('libraryGrid');
    if (!projects.length) {
      grid.innerHTML = '<div class="empty-state">No projects yet. Upload a video or paste a YouTube URL in Create.</div>';
      return;
    }
    grid.innerHTML = projects.map((p) => `
      <div class="lib-card">
        <div class="lib-thumb">
          ${p.thumbnail ? `<img src="${esc(p.thumbnail)}" alt="${esc(p.title)}" />` : `<span>${esc(p.status.toUpperCase())}</span>`}
        </div>
        <div class="lib-body">
          <div class="lib-title">${esc(p.title)}</div>
          <div class="muted mono">${p.shortsCount} Shorts · ${p.topScore ? `Top ${p.topScore}` : p.status} · ${fmtClock(p.duration)}</div>
          <div class="lib-actions">
            <button class="btn btn-primary btn-xs" data-open-id="${esc(p.id)}">Open</button>
            <button class="btn btn-ghost btn-xs" data-del-id="${esc(p.id)}">Delete</button>
          </div>
        </div>
      </div>
    `).join('');

    grid.querySelectorAll('[data-open-id]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const { project } = await api(`/api/projects/${btn.dataset.openId}`);
        switchTab('create');
        openProject(project);
      });
    });
    grid.querySelectorAll('[data-del-id]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        await api(`/api/projects/${btn.dataset.delId}`, { method: 'DELETE' });
        toast('Project deleted');
        loadLibrary();
      });
    });
  } catch (err) {
    toast(err.message);
  }
}

// BOOT
checkHealth();
loadMetaPulse();
