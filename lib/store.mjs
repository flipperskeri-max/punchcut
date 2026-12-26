import fs from 'node:fs';
import path from 'node:path';
import { ensureDir, safeJoin } from './utils.mjs';

export const ROOT_DIR = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
export const DATA_DIR = path.join(ROOT_DIR, 'data');
export const PROJECTS_DIR = path.join(DATA_DIR, 'projects');
export const CACHE_DIR = path.join(DATA_DIR, 'cache');

ensureDir(PROJECTS_DIR);
ensureDir(CACHE_DIR);

export function projectDir(id) {
  return safeJoin(PROJECTS_DIR, id);
}

export function saveProject(project) {
  const dir = projectDir(project.id);
  ensureDir(dir);
  project.updatedAt = new Date().toISOString();
  const tmp = path.join(dir, 'project.json.tmp');
  const target = path.join(dir, 'project.json');
  fs.writeFileSync(tmp, JSON.stringify(project, null, 2));
  fs.renameSync(tmp, target);
  return project;
}

export function loadProject(id) {
  try {
    const target = path.join(projectDir(id), 'project.json');
    if (!fs.existsSync(target)) return null;
    return JSON.parse(fs.readFileSync(target, 'utf8'));
  } catch {
    return null;
  }
}

export function listProjects() {
  if (!fs.existsSync(PROJECTS_DIR)) return [];
  const entries = fs.readdirSync(PROJECTS_DIR, { withFileTypes: true });
  const projects = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const p = loadProject(e.name);
    if (p) {
      projects.push({
        id: p.id,
        title: p.title,
        sourceType: p.sourceType,
        sourceUrl: p.sourceUrl,
        status: p.status,
        stage: p.stage,
        progress: p.progress,
        error: p.error,
        duration: p.probe?.duration || 0,
        shortsCount: (p.shorts || []).length,
        topScore: (p.shorts || []).reduce((m, s) => Math.max(m, s.scores?.combined || 0), 0),
        thumbnail: (p.shorts || []).find((s) => s.thumbnailFile)?.thumbnailFile
          ? `/media/${p.id}/${p.shorts.find((s) => s.thumbnailFile).thumbnailFile}`
          : null,
        niche: p.niche || 'comedy',
        region: p.region || 'US',
        createdAt: p.createdAt,
        updatedAt: p.updatedAt,
      });
    }
  }
  return projects.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

export function deleteProject(id) {
  const dir = projectDir(id);
  if (!fs.existsSync(dir)) return false;
  fs.rmSync(dir, { recursive: true, force: true });
  return true;
}

export function readCache(key, maxAgeMs = 15 * 60 * 1000) {
  try {
    const file = safeJoin(CACHE_DIR, `${key.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`);
    if (!fs.existsSync(file)) return null;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Date.now() - raw.savedAt > maxAgeMs) return { stale: true, ...raw };
    return { stale: false, ...raw };
  } catch {
    return null;
  }
}

export function writeCache(key, data) {
  try {
    const file = safeJoin(CACHE_DIR, `${key.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`);
    fs.writeFileSync(file, JSON.stringify({ savedAt: Date.now(), data }));
  } catch {
    // non-fatal
  }
}
