import fs from 'node:fs';
import path from 'node:path';

const MANIFEST_CACHE = new Map();

function loadManifest(srcDir) {
  const key = path.resolve(srcDir);
  if (MANIFEST_CACHE.has(key)) return MANIFEST_CACHE.get(key);
  let manifest = null;
  const manifestPath = path.join(key, 'dlc.manifest.json');
  if (fs.existsSync(manifestPath)) {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  }
  const styleFiles = [];
  const stylesObj = manifest?.entry?.styles;
  if (stylesObj && typeof stylesObj === 'object') {
    for (const val of Object.values(stylesObj)) {
      if (Array.isArray(val)) styleFiles.push(...val);
    }
  }
  const scriptFiles = Array.isArray(manifest?.entry?.scripts) ? manifest.entry.scripts.slice() : [];
  const scriptTexts = new Map();
  for (const rel of scriptFiles) {
    const abs = path.join(key, ...rel.split('/'));
    if (fs.existsSync(abs)) scriptTexts.set(rel, fs.readFileSync(abs, 'utf8'));
  }
  const entry = { key, manifest, styleFiles, scriptFiles, scriptTexts };
  MANIFEST_CACHE.set(key, entry);
  return entry;
}

function resolveCssFiles(info, rel) {
  const stem = rel.replace(/\.css$/i, '');
  const continuedRe = new RegExp(`^${stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-continued(?:-\\d+)?\\.css$`, 'i');
  const matched = info.styleFiles.filter((f) => f === rel || continuedRe.test(f));
  return matched.length ? matched : [rel];
}

function collectFactoryDeps(info, rel, outOrder, visited) {
  if (visited.has(rel)) return;
  visited.add(rel);
  const src = info.scriptTexts.has(rel)
    ? info.scriptTexts.get(rel)
    : fs.readFileSync(path.join(info.key, ...rel.split('/')), 'utf8');
  const calls = [...src.matchAll(/__agPrismBorealisModules\.(create[A-Za-z0-9_]+Unit)\b/g)].map((m) => m[1]);
  if (calls.length) {
    const relIdx = info.scriptFiles.indexOf(rel);
    const limit = relIdx >= 0 ? relIdx : info.scriptFiles.length;
    for (const fnName of calls) {
      const defRe = new RegExp(`\\.${fnName}\\s*=`);
      for (let i = 0; i < limit; i += 1) {
        const cand = info.scriptFiles[i];
        const candSrc = info.scriptTexts.get(cand) || '';
        if (defRe.test(candSrc)) {
          collectFactoryDeps(info, cand, outOrder, visited);
          break;
        }
      }
    }
  }
  outOrder.push(rel);
}

export function readBorealisSource(srcDir, rel, rootDir = null) {
  if (rel === 'borealis-asset-bridge.js' && rootDir) {
    return fs.readFileSync(path.join(rootDir, 'src/runtime/theme-asset-bridge.js'), 'utf8');
  }
  const info = loadManifest(srcDir);
  if (/\.css$/i.test(rel)) {
    const files = resolveCssFiles(info, rel);
    return files.map((f) => fs.readFileSync(path.join(info.key, ...f.split('/')), 'utf8')).join('\n');
  }
  if (/\.js$/i.test(rel) && info.scriptFiles.length > 0) {
    const ordered = [];
    collectFactoryDeps(info, rel, ordered, new Set());
    return ordered
      .map((f) => (info.scriptTexts.has(f) ? info.scriptTexts.get(f) : fs.readFileSync(path.join(info.key, ...f.split('/')), 'utf8')))
      .join(';\n');
  }
  return fs.readFileSync(path.join(info.key, ...rel.split('/')), 'utf8');
}
