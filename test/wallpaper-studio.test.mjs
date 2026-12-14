import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import {
  MAX_COMPANION_DEPTH_BYTES,
  WALLPAPER_SCHEMA_VERSION,
  createWallpaperService,
  findCompanionDepthAssets,
  parseSteamLibraryFoldersVdf,
  sanitizeStoredConfig,
} from '../vendor/wallpaper/wallpaper-service.mjs';
import {
  MAX_MEDIA_RECIPES,
  computeMediaKey,
} from '../vendor/wallpaper/recipe-store.mjs';
import {
  decodeBase64Utf8Path,
  resolveWindowsWatcherExePath,
} from '../src/security/win-picker.mjs';
import { WALLPAPER_ALLOWED_ACTIONS } from '../src/daemon/constants.mjs';
import {
  WallpaperStudioServer,
  broadcastWallpaperConfigToWindows,
  dispatchWallpaperUiCommand,
  executeWallpaperRpc,
} from '../src/daemon/wallpaper-studio-server.mjs';
import {
  RpcDispatcher,
  resolveTrustedBroadcastContextId,
} from '../src/daemon/rpc-dispatcher.mjs';

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const cdp = require(path.join(ROOT, 'cdp.js'));

const CURATOR_ADVANCED_KEYS = [
  'brandResonance',
  'ambilight',
  'galleryCurtain',
  'focusSink',
  'homePlaque',
];

function mkTempDir(prefix = 'prism-wp-studio-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makePngBytes(extraBytes = 24) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([sig, Buffer.alloc(extraBytes, 0x42)]);
}

function makeJpegBytes() {
  return Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
}

function makeMp4Bytes(payloadLen = 64) {
  const head = Buffer.alloc(24, 0);
  head.writeUInt32BE(24, 0);
  head.write('ftyp', 4, 'ascii');
  head.write('isom', 8, 'ascii');
  head.writeUInt32BE(0x200, 12);
  head.write('isom', 16, 'ascii');
  head.write('mp41', 20, 'ascii');
  return Buffer.concat([head, Buffer.alloc(payloadLen, 0x11)]);
}

function httpRequest({ port, method = 'GET', reqPath = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: reqPath,
        headers,
        agent: false,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      }
    );
    req.on('error', reject);
    if (body !== null && body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

function createTrustedMockEntry({ id = 'win-1', contextId = 101, runtimeMounted = false, hudMounted = false } = {}) {
  const calls = [];
  const contextFrames = new Map();
  contextFrames.set(contextId, {
    frameId: `main-frame-${id}`,
    isDefault: true,
    type: 'default',
    docGen: 1,
  });
  return {
    id,
    mainFrameId: `main-frame-${id}`,
    hasFrameTree: true,
    sidebarHostVerified: true,
    sidebarDocument: 1,
    sidebarVerifiedDocument: 1,
    sidebarHostContextId: contextId,
    wallpaperSkipped: false,
    wallpaperRuntimeMounted: runtimeMounted,
    wallpaperHudMounted: hudMounted,
    contextFrames,
    calls,
    session: {
      closed: false,
      async send(method, params) {
        calls.push({ method, params });
        return { result: { value: { ok: true, status: 'mock-ok' } } };
      },
    },
  };
}

// ---------------------------------------------------------------------------
// 1. 后端 Schema v4 与 LRU 64 配方存储
// ---------------------------------------------------------------------------

test('Schema v4: 5 个高级策展开关默认全 true 且支持单开关持久化读取', async () => {
  const tmpDir = mkTempDir('prism-wp-v4-adv-');
  const configPath = path.join(tmpDir, 'obsidian-prism-wallpaper.json');
  const svc1 = createWallpaperService({ configPath });
  try {
    const initState = await svc1.handleRpc('get-state');
    assert.equal(initState.ok, true);
    assert.equal(initState.config.schemaVersion, WALLPAPER_SCHEMA_VERSION);
    for (const slotKey of ['dark', 'light']) {
      for (const advKey of CURATOR_ADVANCED_KEYS) {
        assert.equal(
          initState.config.slots[slotKey].advanced[advKey],
          true,
          `slots.${slotKey}.advanced.${advKey} must default to true`
        );
      }
    }

    const patchRes = await svc1.handleRpc('set-config', {
      slots: {
        dark: { advanced: { brandResonance: false, galleryCurtain: false } },
        light: { advanced: { focusSink: false } },
      },
    });
    assert.equal(patchRes.ok, true);
    assert.equal(patchRes.config.slots.dark.advanced.brandResonance, false);
    assert.equal(patchRes.config.slots.dark.advanced.ambilight, true);
    assert.equal(patchRes.config.slots.dark.advanced.galleryCurtain, false);
    assert.equal(patchRes.config.slots.dark.advanced.focusSink, true);
    assert.equal(patchRes.config.slots.dark.advanced.homePlaque, true);
    assert.equal(patchRes.config.slots.light.advanced.focusSink, false);
    assert.equal(patchRes.config.slots.light.advanced.homePlaque, true);
  } finally {
    await svc1.dispose();
  }

  const svc2 = createWallpaperService({ configPath });
  try {
    const reloaded = await svc2.handleRpc('get-config');
    assert.equal(reloaded.ok, true);
    assert.equal(reloaded.config.slots.dark.advanced.brandResonance, false);
    assert.equal(reloaded.config.slots.dark.advanced.galleryCurtain, false);
    assert.equal(reloaded.config.slots.dark.advanced.ambilight, true);
    assert.equal(reloaded.config.slots.light.advanced.focusSink, false);
    assert.equal(reloaded.config.slots.light.advanced.brandResonance, true);
  } finally {
    await svc2.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('mediaRecipes 防原型污染并按 updatedAt 自动 LRU 淘汰至最多 64 条', async () => {
  const tmpDir = mkTempDir('prism-wp-lru-');
  const configPath = path.join(tmpDir, 'obsidian-prism-wallpaper.json');
  const svc = createWallpaperService({ configPath, baseDir: tmpDir, dlcDir: path.join(tmpDir, 'dlc') });
  try {
    const protoPayload = JSON.parse(
      '{"__proto__":{"polluted":true,"stage":"aperture"},"constructor":{"polluted":true},"prototype":{"polluted":true}}'
    );
    const recipesPatch = { ...protoPayload };
    for (let i = 1; i <= 70; i += 1) {
      recipesPatch[`steam:${1000 + i}`] = {
        stage: i % 2 === 0 ? 'island' : 'aperture',
        exposure: 0.42,
        blurPx: 8,
        focalMode: 'center',
        selectedSwatchIndex: i % 4,
        customized: true,
        updatedAt: 1700000000000 + i * 1000,
      };
    }

    const sanitized = sanitizeStoredConfig({ mediaRecipes: recipesPatch });
    assert.equal(({}).polluted, undefined, 'Object.prototype must never be polluted');
    assert.equal(Object.prototype.hasOwnProperty.call(sanitized.mediaRecipes, '__proto__'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(sanitized.mediaRecipes, 'constructor'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(sanitized.mediaRecipes, 'prototype'), false);
    assert.equal(Object.keys(sanitized.mediaRecipes).length, MAX_MEDIA_RECIPES);
    for (let i = 1; i <= 6; i += 1) {
      assert.equal(sanitized.mediaRecipes[`steam:${1000 + i}`], undefined);
    }
    for (let i = 7; i <= 70; i += 1) {
      assert.ok(sanitized.mediaRecipes[`steam:${1000 + i}`]);
    }

    const saved = await svc.handleRpc('save-config', { mediaRecipes: recipesPatch });
    assert.equal(saved.ok, true);
    assert.equal(({}).polluted, undefined);
    const savedKeys = Object.keys(saved.config.mediaRecipes);
    assert.equal(savedKeys.length, MAX_MEDIA_RECIPES);
    assert.equal(saved.config.mediaRecipes['steam:1001'], undefined);
    assert.equal(saved.config.mediaRecipes['steam:1006'], undefined);
    assert.ok(saved.config.mediaRecipes['steam:1007']);
    assert.ok(saved.config.mediaRecipes['steam:1070']);
  } finally {
    await svc.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('切换壁纸时：已存 customized 配方自动回填，全新未调校壁纸自动重置 blurPx=0，resetRecipeKey+resetSlotValues 零回弹', async () => {
  const tmpDir = mkTempDir('prism-wp-switch-');
  const configPath = path.join(tmpDir, 'obsidian-prism-wallpaper.json');
  const wallA = path.join(tmpDir, 'wall-a.png');
  const wallB = path.join(tmpDir, 'wall-b.png');
  fs.writeFileSync(wallA, makePngBytes());
  fs.writeFileSync(wallB, makePngBytes());

  const svc = createWallpaperService({ configPath, baseDir: tmpDir, dlcDir: path.join(tmpDir, 'dlc') });
  try {
    // 先切到 wallA 并保存专属调校配方
    const firstSwitch = await svc.handleRpc('save-config', {
      enabled: true,
      slot: 'dark',
      mediaPath: wallA,
      stage: 'aperture',
      exposure: 0.62,
      blurPx: 14,
      advanced: { focalMode: 'right', selectedSwatchIndex: 3 },
    });
    assert.equal(firstSwitch.ok, true);
    const keyA = computeMediaKey(firstSwitch.config.slots.dark, 'dark');
    const recipeSaved = await svc.handleRpc('save-config', {
      mediaRecipes: {
        [keyA]: {
          stage: 'aperture',
          exposure: 0.62,
          blurPx: 14,
          focalMode: 'right',
          selectedSwatchIndex: 3,
          customized: true,
          updatedAt: Date.now(),
        },
      },
    });
    assert.equal(recipeSaved.ok, true);

    // 切到全新未调校壁纸 wallB -> 必须自动重置 blurPx = 0
    const toWallB = await svc.handleRpc('save-config', {
      slot: 'dark',
      mediaPath: wallB,
    });
    assert.equal(toWallB.ok, true);
    assert.equal(toWallB.config.slots.dark.blurPx, 0);
    assert.equal(toWallB.config.blurPx, 0);

    // 在 wallB 手动拉高模糊度，然后切回已存 customized 配方 wallA -> 自动回填 wallA 配方
    const dirtyB = await svc.handleRpc('save-config', {
      slot: 'dark',
      blurPx: 19,
      stage: 'island',
      exposure: 0.25,
      advanced: { focalMode: 'left', selectedSwatchIndex: 1 },
    });
    assert.equal(dirtyB.ok, true);

    const backToA = await svc.handleRpc('save-config', {
      slot: 'dark',
      mediaPath: wallA,
    });
    assert.equal(backToA.ok, true);
    assert.equal(backToA.config.slots.dark.stage, 'aperture');
    assert.equal(backToA.config.slots.dark.exposure, 0.62);
    assert.equal(backToA.config.slots.dark.blurPx, 14);
    assert.equal(backToA.config.slots.dark.advanced.focalMode, 'right');
    assert.equal(backToA.config.slots.dark.advanced.selectedSwatchIndex, 3);

    // resetRecipeKey + resetSlotValues 零回弹：删配方并同步清理当前 slot 脏值
    const resetRes = await svc.handleRpc('save-config', {
      resetRecipeKey: keyA,
      resetSlotValues: {
        stage: 'melt',
        exposure: 0.36,
        blurPx: 0,
        focalMode: 'auto',
        selectedSwatchIndex: 0,
      },
    });
    assert.equal(resetRes.ok, true);
    assert.equal(resetRes.config.mediaRecipes[keyA], undefined);
    assert.equal(resetRes.config.slots.dark.stage, 'melt');
    assert.equal(resetRes.config.slots.dark.exposure, 0.36);
    assert.equal(resetRes.config.slots.dark.blurPx, 0);
    assert.equal(resetRes.config.slots.dark.advanced.focalMode, 'auto');
    assert.equal(resetRes.config.slots.dark.advanced.selectedSwatchIndex, 0);

    // 切去 wallB 再切回 wallA，确认不会从旧配方回弹
    await svc.handleRpc('save-config', { slot: 'dark', mediaPath: wallB, blurPx: 9 });
    const reselectA = await svc.handleRpc('save-config', { slot: 'dark', mediaPath: wallA });
    assert.equal(reselectA.ok, true);
    assert.equal(reselectA.config.slots.dark.blurPx, 0);
    assert.equal(reselectA.config.mediaRecipes[keyA], undefined);
  } finally {
    await svc.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('handleRpc 与 handleAction 互为别名且覆盖全部 WALLPAPER_ALLOWED_ACTIONS', async () => {
  const tmpDir = mkTempDir('prism-wp-actions-');
  const configPath = path.join(tmpDir, 'obsidian-prism-wallpaper.json');
  const svc = createWallpaperService({
    configPath,
    platform: 'linux',
    steamRootsOverride: [],
  });
  try {
    assert.equal(svc.handleRpc, svc.handleAction);
    assert.ok(WALLPAPER_ALLOWED_ACTIONS.size >= 17);

    for (const action of WALLPAPER_ALLOWED_ACTIONS) {
      const r = await svc.handleAction(action, {});
      assert.equal(typeof r, 'object');
      assert.notEqual(r.code, 'unknown-action', `Action ${action} must be handled by handleRpc/handleAction`);
    }

    const invalid = await svc.handleRpc('not-a-valid-action', {});
    assert.equal(invalid.ok, false);
    assert.equal(invalid.code, 'unknown-action');
  } finally {
    await svc.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. Windows 0-AV 文件选择器与 Steam 431960 连接器
// ---------------------------------------------------------------------------

test('Windows 0-AV 选择器：watcherExePath 为空返回 manual-input-required 且零进程调用；存在时正确解码中文空格 base64 路径', async () => {
  const tmpDir = mkTempDir('prism-wp-winpicker-');
  const configPath = path.join(tmpDir, 'obsidian-prism-wallpaper.json');

  assert.equal(resolveWindowsWatcherExePath({ watcherExePath: '' }), null);

  let execCalled = 0;
  const svcManual = createWallpaperService({
    configPath,
    platform: 'win32',
    watcherExePath: '',
    execFileImpl: () => {
      execCalled += 1;
      throw new Error('Must never spawn PowerShell or WMI when watcherExePath is empty');
    },
  });
  try {
    const manualRes = await svcManual.handleRpc('pick-media', {});
    assert.equal(manualRes.ok, false);
    assert.equal(manualRes.manualRequired, true);
    assert.equal(manualRes.code, 'manual-input-required');
    assert.equal(execCalled, 0);
  } finally {
    await svcManual.dispose();
  }

  const fakeExe = path.join(tmpDir, 'obsidian-prism-watcher.exe');
  fs.writeFileSync(fakeExe, 'MZ');
  const mediaDir = path.join(tmpDir, '测试 目录');
  fs.mkdirSync(mediaDir, { recursive: true });
  const pickedPng = path.join(mediaDir, '星穹 壁纸 01.png');
  fs.writeFileSync(pickedPng, makePngBytes(32));

  assert.equal(resolveWindowsWatcherExePath({ watcherExePath: fakeExe }), path.resolve(fakeExe));
  const b64Path = Buffer.from(pickedPng, 'utf8').toString('base64');
  assert.equal(decodeBase64Utf8Path(`${b64Path}\r\n`), pickedPng);

  let seenCall = null;
  const svcExe = createWallpaperService({
    configPath,
    platform: 'win32',
    watcherExePath: fakeExe,
    execFileImpl: (file, args, options, cb) => {
      seenCall = { file, args, options };
      cb(null, `${b64Path}\n`, '');
      return { killed: false, kill() {} };
    },
  });
  try {
    const pickRes = await svcExe.handleRpc('pick-media', { slot: 'dark' });
    assert.equal(pickRes.ok, true);
    assert.equal(pickRes.canceled, false);
    assert.equal(pickRes.mediaType, 'image');
    const realPicked = (fs.realpathSync.native || fs.realpathSync)(pickedPng).replace(/^\\\\\?\\/, '');
    assert.equal(path.normalize(pickRes.path), path.normalize(realPicked));
    assert.ok(seenCall);
    assert.equal(path.normalize(seenCall.file), path.normalize(fakeExe));
    assert.ok(seenCall.args.includes('--pick-file'));
    assert.ok(seenCall.args.includes('--base64'));
    assert.equal(seenCall.options.windowsHide, true);
    assert.ok(
      pickRes.config.library.recent.some((item) => path.normalize(item.path) === path.normalize(pickRes.path)),
      'Picked media must be recorded in library.recent'
    );
  } finally {
    await svcExe.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Steam 431960 连接器：VDF 解析、authorize-steam、scan-steam（越权/symlink/类型过滤）、select-steam、favorite 与 recent 闭环', async () => {
  const tmpDir = mkTempDir('prism-wp-steam-');
  const configPath = path.join(tmpDir, 'obsidian-prism-wallpaper.json');
  const workshopRoot = path.join(tmpDir, 'steamapps', 'workshop', 'content', '431960');
  const outsideDir = path.join(tmpDir, 'outside-secret');
  fs.mkdirSync(workshopRoot, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(outsideDir, 'leak.mp4'), makeMp4Bytes());
  fs.writeFileSync(path.join(outsideDir, 'leak.png'), makePngBytes());

  // VDF parser: modern + legacy + deduplication + UNC rejection
  const vdfText = `
    "libraryfolders"
    {
      "0"
      {
        "path" "C:\\\\Program Files (x86)\\\\Steam"
      }
      "1"
      {
        "path" "D:\\\\SteamLibrary"
      }
      "2" "D:\\\\SteamLibrary"
      "3" "\\\\\\\\evil-server\\\\share"
    }
  `;
  const parsedRoots = parseSteamLibraryFoldersVdf(vdfText);
  assert.deepEqual(parsedRoots, ['C:\\Program Files (x86)\\Steam', 'D:\\SteamLibrary']);

  // Item 1001: valid video + preview
  const itemVideoDir = path.join(workshopRoot, '1001');
  fs.mkdirSync(itemVideoDir, { recursive: true });
  fs.writeFileSync(
    path.join(itemVideoDir, 'project.json'),
    JSON.stringify({ title: 'Neon Rain', type: 'video', file: 'loop.mp4', preview: 'preview.jpg' })
  );
  fs.writeFileSync(path.join(itemVideoDir, 'loop.mp4'), makeMp4Bytes());
  fs.writeFileSync(path.join(itemVideoDir, 'preview.jpg'), makeJpegBytes());

  // Item 1002: valid scene (coverOnly)
  const itemSceneDir = path.join(workshopRoot, '1002');
  fs.mkdirSync(itemSceneDir, { recursive: true });
  fs.writeFileSync(
    path.join(itemSceneDir, 'project.json'),
    JSON.stringify({ title: 'Crystal Monolith', type: 'scene', preview: 'preview.png' })
  );
  fs.writeFileSync(path.join(itemSceneDir, 'preview.png'), makePngBytes());

  // Item 1003: application (must be filtered)
  const itemAppDir = path.join(workshopRoot, '1003');
  fs.mkdirSync(itemAppDir, { recursive: true });
  fs.writeFileSync(
    path.join(itemAppDir, 'project.json'),
    JSON.stringify({ title: 'Mini Game App', type: 'application', file: 'app.exe' })
  );

  // Item 1004: path traversal attempt
  const itemEscapeDir = path.join(workshopRoot, '1004');
  fs.mkdirSync(itemEscapeDir, { recursive: true });
  fs.writeFileSync(
    path.join(itemEscapeDir, 'project.json'),
    JSON.stringify({ title: 'Traversal Video', type: 'video', file: '../../../outside-secret/leak.mp4' })
  );

  // Item 1005: symlink / junction directory pointing outside workshopRoot (must be ignored)
  const symItemDir = path.join(workshopRoot, '1005');
  fs.symlinkSync(outsideDir, symItemDir, process.platform === 'win32' ? 'junction' : 'dir');

  // Item 1006: video referencing child junction/symlink escaping item dir
  const itemChildSymDir = path.join(workshopRoot, '1006');
  fs.mkdirSync(itemChildSymDir, { recursive: true });
  fs.symlinkSync(outsideDir, path.join(itemChildSymDir, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  fs.writeFileSync(
    path.join(itemChildSymDir, 'project.json'),
    JSON.stringify({ title: 'Linked Escape', type: 'video', file: 'linked/leak.mp4', preview: 'linked/leak.png' })
  );

  // Local media for recent tests
  const localPng = path.join(tmpDir, 'local-recent.png');
  fs.writeFileSync(localPng, makePngBytes());

  const svc = createWallpaperService({ configPath, baseDir: tmpDir, dlcDir: path.join(tmpDir, 'dlc') });
  try {
    const preScan = await svc.handleRpc('scan-steam');
    assert.equal(preScan.ok, false);
    assert.equal(preScan.code, 'steam-not-authorized');

    const badAuth = await svc.handleRpc('authorize-steam', { path: symItemDir });
    assert.equal(badAuth.ok, false);
    assert.equal(badAuth.code, 'symlink-not-allowed');

    const authOk = await svc.handleRpc('authorize-steam', { path: workshopRoot });
    assert.equal(authOk.ok, true);

    const scanRes = await svc.handleRpc('scan-steam');
    assert.equal(scanRes.ok, true);
    assert.equal(scanRes.stats.video, 3); // 1001 (playable) + 1004 (unplayable traversal) + 1006 (unplayable symlink)
    assert.equal(scanRes.stats.scene, 1);
    assert.equal(scanRes.stats.filtered, 1); // 1003 application

    const item1001 = scanRes.items.find((x) => x.id === '1001');
    const item1002 = scanRes.items.find((x) => x.id === '1002');
    const item1003 = scanRes.items.find((x) => x.id === '1003');
    const item1004 = scanRes.items.find((x) => x.id === '1004');
    const item1005 = scanRes.items.find((x) => x.id === '1005');
    const item1006 = scanRes.items.find((x) => x.id === '1006');
    assert.equal(item1001.playable, true);
    assert.equal(item1002.coverOnly, true);
    assert.equal(item1003, undefined);
    assert.equal(item1004.playable, false);
    assert.equal(item1005, undefined);
    assert.equal(item1006.playable, false);
    assert.equal(item1006.hasPreview, false);

    // Selecting 1004 (unplayable traversal) fails
    const badSel = await svc.handleRpc('select-steam', { workshopId: '1004', slot: 'dark' });
    assert.equal(badSel.ok, false);
    assert.equal(badSel.code, 'steam-item-unplayable');

    // Selecting 1001 activates steam video
    const selVideo = await svc.handleRpc('select-steam', { workshopId: '1001', slot: 'dark' });
    assert.equal(selVideo.ok, true);
    assert.equal(selVideo.steamId, '1001');
    assert.equal(selVideo.coverOnly, false);
    assert.equal(selVideo.config.slots.dark.source.kind, 'steam');
    assert.equal(selVideo.config.slots.dark.source.steamId, '1001');

    // 未安装 Scene Engine DLC 时选中 1002 scene 应准确返回 scene-dlc-required 拦截提示
    assert.equal(item1002.requiresSceneDlc, true);
    assert.equal(item1002.highResource, true);
    const selScene = await svc.handleRpc('select-steam', { workshopId: '1002', slot: 'light' });
    assert.equal(selScene.ok, false);
    assert.equal(selScene.code, 'scene-dlc-required');
    assert.equal(selScene.requiresSceneDlc, true);

    // toggle-favorite
    const favOn = await svc.handleRpc('toggle-favorite', { key: 'steam:1001' });
    assert.equal(favOn.ok, true);
    assert.equal(favOn.favorited, true);
    assert.deepEqual(favOn.favorites, ['steam:1001']);
    const favOff = await svc.handleRpc('toggle-favorite', { key: 'steam:1001' });
    assert.equal(favOff.ok, true);
    assert.equal(favOff.favorited, false);
    assert.deepEqual(favOff.favorites, []);

    // select-recent + remove-recent
    const addLocal = await svc.handleRpc('save-config', { slot: 'dark', mediaPath: localPng, enabled: true });
    assert.equal(addLocal.ok, true);
    assert.equal(addLocal.config.library.recent.length, 1);
    const recentId = addLocal.config.library.recent[0].id;

    await svc.handleRpc('clear-media', { slot: 'dark' });
    const reselected = await svc.handleRpc('select-recent', { id: recentId, slot: 'dark' });
    assert.equal(reselected.ok, true);
    assert.equal(reselected.config.slots.dark.source.kind, 'local');

    const removed = await svc.handleRpc('remove-recent', { id: recentId });
    assert.equal(removed.ok, true);
    assert.equal(removed.removed, true);
    assert.equal(removed.recent.length, 0);
  } finally {
    await svc.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. 原生 Sidecar WallpaperStudioServer 安全边界与媒体流路由
// ---------------------------------------------------------------------------

test('WallpaperStudioServer: 127.0.0.1 绑定、废弃静态路由404+API安全CSP、路径穿越404、Host/Origin 403、API Fail-Closed、媒体流路由与 stop() 清理', async () => {
  const tmpDir = mkTempDir('prism-wp-sidecar-');
  const configPath = path.join(tmpDir, 'obsidian-prism-wallpaper.json');
  const recentPng = path.join(tmpDir, 'studio-recent.png');
  const recentPngBuf = makePngBytes(40);
  fs.writeFileSync(recentPng, recentPngBuf);

  const workshopRoot = path.join(tmpDir, '431960');
  const itemDir = path.join(workshopRoot, '778899');
  fs.mkdirSync(itemDir, { recursive: true });
  const thumbBuf = makePngBytes(28);
  fs.writeFileSync(path.join(itemDir, 'project.json'), JSON.stringify({ title: 'Thumb Item', type: 'scene', preview: 'preview.png' }));
  fs.writeFileSync(path.join(itemDir, 'preview.png'), thumbBuf);

  const svc = createWallpaperService({ configPath, baseDir: tmpDir, dlcDir: path.join(tmpDir, 'dlc') });
  await svc.handleRpc('save-config', { enabled: true, slot: 'dark', mediaPath: recentPng });
  await svc.handleRpc('authorize-steam', { path: workshopRoot });
  await svc.handleRpc('scan-steam');
  const stateAfterSeed = await svc.handleRpc('get-state');
  const recentId = stateAfterSeed.config.library.recent[0].id;

  const rpcCalls = [];
  const token = 'secret-studio-token-v4';
  const prevEnvToken = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN;
  process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN = '';

  const srv = new WallpaperStudioServer({
    rootDir: ROOT,
    studioWebPort: 0,
    studioUiToken: token,
    ensureWallpaperService: async () => svc,
    executeWallpaperRpc: async (action, payload, opts) => {
      rpcCalls.push({ action, payload, opts });
      const res = await svc.handleRpc(action, payload);
      if (action === 'get-state') {
        return { ...res, activeTheme: 'dark', activeSkin: 'prism-obsidian' };
      }
      return res;
    },
  });

  // Fail-closed server with empty token
  const noTokenSrv = new WallpaperStudioServer({
    rootDir: ROOT,
    studioWebPort: 0,
    studioUiToken: '',
    executeWallpaperRpc: async () => ({ ok: true }),
  });

  try {
    const startRes = await srv.start();
    assert.equal(startRes.started, true);
    assert.ok(startRes.port > 0);
    assert.equal(srv.server.address().address, '127.0.0.1');

    await noTokenSrv.start();
    const noTokRes = await httpRequest({
      port: noTokenSrv.getPort(),
      reqPath: '/api/wallpaper/state',
      headers: { 'x-sidecar-token': 'anything' },
    });
    assert.equal(noTokRes.statusCode, 403);

    const port = srv.getPort();

    // 已下架的废弃 Studio 静态页路由全部返回 404 + 严格 API CSP + nosniff
    const expectedApiCsp = "default-src 'none'; base-uri 'none'; form-action 'none'";
    for (const p of ['/', '/index.html', '/preload.js', '/studio-tokens.css', '/studio-app.js']) {
      const res = await httpRequest({ port, reqPath: p });
      assert.equal(res.statusCode, 404, `Retired studio route ${p} must return 404`);
      assert.equal(res.headers['content-security-policy'], expectedApiCsp);
      assert.equal(res.headers['x-content-type-options'], 'nosniff');
      assert.deepEqual(JSON.parse(res.body.toString('utf8')), { ok: false, error: 'not_found' });
    }

    // 路径穿越 -> 404
    for (const trav of ['/../package.json', '/%2e%2e/package.json', '/studio-ui/../package.json']) {
      const travRes = await httpRequest({ port, reqPath: trav });
      assert.equal(travRes.statusCode, 404, `Traversal path ${trav} must return 404`);
    }

    // 非环回 Host & 非法 Origin -> 403
    const badHostRes = await httpRequest({ port, reqPath: '/', headers: { host: 'evil.com' } });
    assert.equal(badHostRes.statusCode, 403);
    const badOriginRes = await httpRequest({ port, reqPath: '/', headers: { origin: 'https://evil.example' } });
    assert.equal(badOriginRes.statusCode, 403);

    // Token 鉴权（缺失 / 错误 -> 403）
    const missingTok = await httpRequest({ port, reqPath: '/api/wallpaper/state' });
    assert.equal(missingTok.statusCode, 403);
    const wrongTok = await httpRequest({
      port,
      reqPath: '/api/wallpaper/state?token=wrong-tok',
      headers: { 'x-sidecar-token': 'wrong-tok' },
    });
    assert.equal(wrongTok.statusCode, 403);

    // 正确 header token GET /api/wallpaper/state -> 含 activeTheme + activeSkin
    const stateRes = await httpRequest({
      port,
      reqPath: '/api/wallpaper/state',
      headers: { 'x-sidecar-token': token },
    });
    assert.equal(stateRes.statusCode, 200);
    const stateJson = JSON.parse(stateRes.body.toString('utf8'));
    assert.equal(stateJson.ok, true);
    assert.equal(stateJson.activeTheme, 'dark');
    assert.equal(stateJson.activeSkin, 'prism-obsidian');

    // 正确 query token 同样放行
    const qStateRes = await httpRequest({
      port,
      reqPath: `/api/wallpaper/state?token=${encodeURIComponent(token)}`,
    });
    assert.equal(qStateRes.statusCode, 200);

    // POST /api/wallpaper: 128 KB 超限 -> 413
    const hugeBody = JSON.stringify({ action: 'set-config', payload: { pad: 'x'.repeat(132 * 1024) } });
    const hugeRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/wallpaper',
      headers: { 'x-sidecar-token': token, 'content-type': 'application/json' },
      body: hugeBody,
    });
    assert.equal(hugeRes.statusCode, 413);

    // POST /api/wallpaper: 未知 action -> 400
    const unkRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/wallpaper',
      headers: { 'x-sidecar-token': token, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'evil-unknown-action' }),
    });
    assert.equal(unkRes.statusCode, 400);

    // POST /api/wallpaper: 合法 set-config 触发 broadcastAll: true
    rpcCalls.length = 0;
    const setRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/wallpaper',
      headers: { 'x-sidecar-token': token, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'set-config', payload: { enabled: true, opacity: 0.52 } }),
    });
    assert.equal(setRes.statusCode, 200);
    assert.equal(rpcCalls.length, 1);
    assert.equal(rpcCalls[0].action, 'set-config');
    assert.equal(rpcCalls[0].opts.broadcastAll, true);

    // 媒体流路由：recent/<id> 与 steam-thumb/<id> 正确透传 (req, res, mediaId, extraHeaders)
    const recentMediaRes = await httpRequest({
      port,
      reqPath: `/api/wallpaper/media/recent/${recentId}?token=${encodeURIComponent(token)}`,
      headers: { origin: 'plugin://obsidian-prism--daemon-1' },
    });
    assert.equal(recentMediaRes.statusCode, 200);
    assert.equal(recentMediaRes.headers['content-type'], 'image/png');
    assert.equal(recentMediaRes.headers['access-control-allow-origin'], 'plugin://obsidian-prism--daemon-1');
    assert.deepEqual(recentMediaRes.body, recentPngBuf);

    const steamThumbRes = await httpRequest({
      port,
      reqPath: `/api/wallpaper/media/steam-thumb/778899`,
      headers: { 'x-sidecar-token': token, origin: 'plugin://obsidian-prism--daemon-1' },
    });
    assert.equal(steamThumbRes.statusCode, 200);
    assert.equal(steamThumbRes.headers['content-type'], 'image/png');
    assert.equal(steamThumbRes.headers['access-control-allow-origin'], 'plugin://obsidian-prism--daemon-1');
    assert.deepEqual(steamThumbRes.body, thumbBuf);

    // stop() 彻底释放端口与 socket
    await srv.stop();
    assert.equal(srv.getPort(), 0);
    assert.equal(srv.server, null);
    assert.equal(srv._sockets.size, 0);
    await assert.rejects(() => httpRequest({ port, reqPath: '/' }));
  } finally {
    if (prevEnvToken === undefined) delete process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN;
    else process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN = prevEnvToken;
    await noTokenSrv.stop();
    await srv.stop();
    await svc.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. 3 端 RPC 同步、按需下发与命令转发
// ---------------------------------------------------------------------------

test('dispatchWallpaperUiCommand: 7 项命令按需下发 L1/L2、非法命令拦截、target=hud 正确传递第 2 参数 opts.autoOpen=true', async () => {
  const hudBuildCalls = [];
  const runtimeBuildCalls = [];
  const entry = createTrustedMockEntry({ id: 'win-main', contextId: 11, runtimeMounted: false, hudMounted: false });
  const sessions = new Map([[entry.id, entry]]);

  const mockCdp = {
    readConfig: () => ({ theme: 'dark', skin: 'prism-obsidian' }),
    buildWallpaperRuntimeExpression: (...args) => {
      runtimeBuildCalls.push(args);
      return '(() => ({ ok: true, status: "mounted-runtime" }))()';
    },
    buildWallpaperHudExpression: (...args) => {
      hudBuildCalls.push(args);
      return `(() => ({ ok: true, autoOpen: ${Boolean(args[1]?.autoOpen)} }))()`;
    },
  };

  const rpc = new RpcDispatcher({
    getCdp: () => mockCdp,
    sessionRegistry: { sessions },
    channelOrchestrator: {},
  });

  // 非法 command -> fail-closed
  const badRes = await dispatchWallpaperUiCommand(rpc, { command: 'rm-rf-everything' });
  assert.equal(badRes.ok, false);
  assert.equal(entry.calls.length, 0);

  // target: 'hud' -> 必须调用 buildWallpaperHudExpression(null, { autoOpen: true })
  const targetHudRes = await dispatchWallpaperUiCommand(rpc, { target: 'hud' });
  assert.equal(targetHudRes.ok, true);
  assert.equal(targetHudRes.target, 'hud');
  assert.equal(hudBuildCalls.length, 1);
  assert.equal(hudBuildCalls[0][0], null);
  assert.deepEqual(hudBuildCalls[0][1], { autoOpen: true });

  // 测试全部 7 项命令（重置挂载标记以验证 L1/L2 按需下发）
  entry.wallpaperRuntimeMounted = false;
  entry.wallpaperHudMounted = false;
  entry.calls.length = 0;

  const commands = [
    { command: 'toggle-hud' },
    { command: 'open-hud' },
    { command: 'close-hud' },
    { command: 'set-peek', active: true },
    { command: 'toggle-split' },
    { command: 'select-swatch', index: 2 },
    { command: 'reset-curator' },
  ];

  // 先验证 toggle-hud 按需触发 L1 + L2(autoOpen:false) 再发命令
  const toggleRes = await dispatchWallpaperUiCommand(rpc, commands[0]);
  assert.equal(toggleRes.ok, true);
  assert.equal(entry.wallpaperRuntimeMounted, true);
  assert.equal(entry.wallpaperHudMounted, true);
  assert.equal(runtimeBuildCalls.length, 1);
  assert.equal(hudBuildCalls.length, 2);
  assert.equal(hudBuildCalls[1][0], null);
  assert.deepEqual(hudBuildCalls[1][1], { autoOpen: false });
  assert.equal(entry.calls.length, 3); // L1 + L2 + command

  // 在 vm 中实际跑每条转发命令表达式，确认全部 7 项命令均可命中 HUD / wallpaper client
  const hudActions = [];
  const clientCommands = [];
  const sb = {
    window: null,
    globalThis: null,
    __agPrismWallpaperHud: {
      toggle: () => { hudActions.push('toggle'); return true; },
      open: () => { hudActions.push('open'); },
      close: () => { hudActions.push('close'); },
    },
    __agPrismWallpaper: {
      handleCommand: (cmd) => { clientCommands.push(cmd); return { handled: true }; },
    },
  };
  sb.window = sb;
  sb.globalThis = sb;

  for (const cmdPayload of commands) {
    entry.calls.length = 0;
    const r = await dispatchWallpaperUiCommand(rpc, cmdPayload);
    assert.equal(r.ok, true);
    assert.equal(entry.calls.length, 1);
    const evalExpr = entry.calls[0].params.expression;
    const execOut = vm.runInNewContext(evalExpr, sb);
    assert.equal(execOut.ok, true, `Command ${cmdPayload.command} must execute cleanly`);
    assert.equal(execOut.command, cmdPayload.command);
  }
  assert.deepEqual(hudActions, ['toggle', 'open', 'close']);
  assert.deepEqual(JSON.parse(JSON.stringify(clientCommands)), [
    { command: 'set-peek', active: true },
    { command: 'toggle-split' },
    { command: 'select-swatch', index: 2 },
    { command: 'reset-curator' },
  ]);
});

test('broadcastWallpaperConfigToWindows: 广播其他信任主窗口 applyConfig 并向 sidecar-iframe 推送 wallpaper-state-sync', async () => {
  const selfEntry = createTrustedMockEntry({ id: 'win-self', contextId: 1, runtimeMounted: true });
  const peerEntry = createTrustedMockEntry({ id: 'win-peer', contextId: 2, runtimeMounted: false });
  const untrustedEntry = createTrustedMockEntry({ id: 'win-untrusted', contextId: 3, runtimeMounted: false });
  untrustedEntry.sidebarHostVerified = false;

  const sessions = new Map([
    [selfEntry.id, selfEntry],
    [peerEntry.id, peerEntry],
    [untrustedEntry.id, untrustedEntry],
  ]);

  let runtimeDelivered = 0;
  const mockCdp = {
    readConfig: () => ({ theme: 'light', skin: 'prism-crystal' }),
    buildWallpaperRuntimeExpression: () => {
      runtimeDelivered += 1;
      return '(() => ({ ok: true }))()';
    },
  };
  const rpc = new RpcDispatcher({
    getCdp: () => mockCdp,
    sessionRegistry: { sessions },
    channelOrchestrator: {},
  });

  assert.equal(resolveTrustedBroadcastContextId(peerEntry).ok, true);
  assert.equal(resolveTrustedBroadcastContextId(untrustedEntry).ok, false);

  const latestCfg = { enabled: true, opacity: 0.48, blurPx: 4, slots: { dark: {}, light: {} } };
  const delivered = await broadcastWallpaperConfigToWindows(rpc, latestCfg, { excludeEntry: selfEntry });

  assert.equal(delivered, 1);
  assert.equal(runtimeDelivered, 1, 'Enabled config must deliver L1 runtime to peer without mounted runtime');
  assert.equal(untrustedEntry.calls.length, 0, 'Untrusted window must never receive broadcast');

  // selfEntry 只收到 iframe postMessage，不重复 applyConfig
  assert.equal(selfEntry.calls.length, 1);
  const selfExpr = selfEntry.calls[0].params.expression;
  assert.equal(selfExpr.includes('applyConfig'), false);
  assert.equal(selfExpr.includes('sidecar-iframe'), true);
  assert.equal(selfExpr.includes('wallpaper-state-sync'), true);

  // peerEntry 收到 L1 下发 + applyConfig + iframe postMessage
  assert.equal(peerEntry.calls.length, 2);
  const peerExpr = peerEntry.calls[1].params.expression;
  assert.equal(peerExpr.includes('window.__agPrismWallpaper?.applyConfig'), true);
  assert.equal(peerExpr.includes('wallpaper-state-sync'), true);

  // 在 vm 沙箱里实际执行 peerExpr 与 selfExpr，校验 applyConfig 与 postMessage 参数
  const appliedConfigs = [];
  const postedMsgs = [];
  const fakeIframe = {
    getAttribute: (attr) => (attr === 'src' ? 'plugin://obsidian-prism--daemon-42/index.html?token=abc' : null),
    src: 'plugin://obsidian-prism--daemon-42/index.html?token=abc',
    contentWindow: {
      postMessage: (msg, origin) => postedMsgs.push({ msg, origin }),
    },
  };
  const sb = {
    window: null,
    document: {
      querySelectorAll: (sel) => (sel.includes('sidecar-iframe') ? [fakeIframe] : []),
    },
    __agPrismWallpaper: {
      applyConfig: (cfg) => appliedConfigs.push(cfg),
    },
  };
  sb.window = sb;

  vm.runInNewContext(peerExpr, sb);
  assert.equal(appliedConfigs.length, 1);
  assert.equal(appliedConfigs[0].opacity, 0.48);
  assert.equal(postedMsgs.length, 1);
  assert.equal(postedMsgs[0].origin, 'plugin://obsidian-prism--daemon-42');
  assert.equal(postedMsgs[0].msg.type, 'wallpaper-state-sync');
  assert.equal(postedMsgs[0].msg.payload.activeTheme, 'light');
  assert.equal(postedMsgs[0].msg.payload.activeSkin, 'prism-crystal');

  vm.runInNewContext(selfExpr, sb);
  assert.equal(appliedConfigs.length, 1, 'selfExpr must not invoke applyConfig on originating window');
  assert.equal(postedMsgs.length, 2, 'selfExpr must sync sidecar-iframe on originating window');
});

test('Ch7 L0/L1/L2 构建器：L0 <= 65,536 B，L1 与 L2 各自独立产出合法可执行表达式', () => {
  const l0Expr = cdp.buildWallpaperExpression();
  assert.equal(typeof l0Expr, 'string');
  const l0Bytes = Buffer.byteLength(l0Expr, 'utf8');
  assert.ok(l0Bytes > 0 && l0Bytes <= 65536, `Ch7 L0 size ${l0Bytes} B must be within 65,536 B`);

  const l1Expr = cdp.buildWallpaperRuntimeExpression();
  assert.equal(typeof l1Expr, 'string');
  assert.ok(Buffer.byteLength(l1Expr, 'utf8') > 0);

  const l2OpenExpr = cdp.buildWallpaperHudExpression(null, { autoOpen: true });
  const l2ClosedExpr = cdp.buildWallpaperHudExpression(null, { autoOpen: false });
  assert.equal(typeof l2OpenExpr, 'string');
  assert.equal(typeof l2ClosedExpr, 'string');
  assert.ok(Buffer.byteLength(l2OpenExpr, 'utf8') > 0);
  assert.notEqual(l2OpenExpr, l2ClosedExpr);

  // 全部通过 vm.Script 语法校验（可执行表达式）
  assert.doesNotThrow(() => new vm.Script(l0Expr, { filename: 'ch7-l0.js' }));
  assert.doesNotThrow(() => new vm.Script(l1Expr, { filename: 'ch7-l1.js' }));
  assert.doesNotThrow(() => new vm.Script(l2OpenExpr, { filename: 'ch7-l2-open.js' }));
  assert.doesNotThrow(() => new vm.Script(l2ClosedExpr, { filename: 'ch7-l2-closed.js' }));
});

test('executeWallpaperRpc: get-state 补充 activeTheme/activeSkin 且 mutating action 自动广播窗口', async () => {
  const tmpDir = mkTempDir('prism-wp-execrpc-');
  const configPath = path.join(tmpDir, 'obsidian-prism-wallpaper.json');
  const svc = createWallpaperService({ configPath, baseDir: tmpDir, dlcDir: path.join(tmpDir, 'dlc') });
  const selfEntry = createTrustedMockEntry({ id: 'win-a', contextId: 1, runtimeMounted: true });
  const peerEntry = createTrustedMockEntry({ id: 'win-b', contextId: 2, runtimeMounted: true });
  const sessions = new Map([
    [selfEntry.id, selfEntry],
    [peerEntry.id, peerEntry],
  ]);

  let useMockSvc = true;
  const mockSvc = {
    handleAction: async () => ({ ok: true, config: { enabled: false } }),
  };
  const rpc = new RpcDispatcher({
    getCdp: () => ({ readConfig: () => ({ theme: 'light', skin: 'prism-alabaster' }) }),
    sessionRegistry: { sessions },
    channelOrchestrator: {
      ensureWallpaperService: async () => (useMockSvc ? mockSvc : svc),
    },
  });

  try {
    const mockStateRes = await executeWallpaperRpc(rpc, 'get-state', {});
    assert.equal(mockStateRes.ok, true);
    assert.equal(mockStateRes.activeTheme, 'light');
    assert.equal(mockStateRes.activeSkin, 'prism-alabaster');

    useMockSvc = false;
    const realStateRes = await executeWallpaperRpc(rpc, 'get-state', {});
    assert.equal(realStateRes.ok, true);
    assert.ok(realStateRes.activeTheme === 'dark' || realStateRes.activeTheme === 'light');
    assert.equal(realStateRes.activeSkin, 'prism-alabaster');

    const mutRes = await executeWallpaperRpc(rpc, 'set-config', { blurPx: 6 }, { entry: selfEntry, broadcastAll: false });
    assert.equal(mutRes.ok, true);
    assert.equal(peerEntry.calls.length, 1);
    assert.equal(peerEntry.calls[0].params.expression.includes('applyConfig'), true);
    assert.equal(selfEntry.calls.length, 1);
    assert.equal(selfEntry.calls[0].params.expression.includes('wallpaper-state-sync'), true);
  } finally {
    await svc.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('media-stream: 允许本地回环跨协议 Origin (https://127.0.0.1:5227) + Sec-Fetch-Site: cross-site 返回 206，严格拒绝外部 Origin 与无 Origin cross-site', async () => {
  const tmpDir = mkTempDir('prism-wp-crosssite-');
  const configPath = path.join(tmpDir, 'obsidian-prism-wallpaper.json');
  const mp4Path = path.join(tmpDir, 'loopback-crosssite.mp4');
  const mp4Buf = makeMp4Bytes(128);
  fs.writeFileSync(mp4Path, mp4Buf);

  const svc = createWallpaperService({ configPath, baseDir: tmpDir, dlcDir: path.join(tmpDir, 'dlc') });
  try {
    const saved = await svc.handleRpc('save-config', { enabled: true, slot: 'dark', mediaPath: mp4Path });
    assert.equal(saved.ok, true);
    const mediaUrl = saved.config?.mediaUrl || saved.config?.slotMediaUrls?.dark || '';
    assert.ok(mediaUrl, 'mediaUrl must be issued for enabled mp4');

    const u = new URL(mediaUrl);
    const port = Number(u.port);
    const reqPath = `${u.pathname}${u.search}`;

    // 1. 真实宿主场景: https://127.0.0.1:5227 -> http://127.0.0.1:<port> (Sec-Fetch-Site: cross-site + Range)
    const okRes = await httpRequest({
      port,
      reqPath,
      headers: {
        Host: u.host,
        Origin: 'https://127.0.0.1:5227',
        'Sec-Fetch-Site': 'cross-site',
        Range: 'bytes=0-63',
      },
    });
    assert.equal(okRes.statusCode, 206);
    assert.equal(okRes.headers['access-control-allow-origin'], 'https://127.0.0.1:5227');
    assert.equal(okRes.headers['content-range'], `bytes 0-63/${mp4Buf.length}`);
    assert.deepEqual(okRes.body, mp4Buf.subarray(0, 64));

    // 2. 外部恶意 Origin + cross-site -> 403
    const evilRes = await httpRequest({
      port,
      reqPath,
      headers: {
        Host: u.host,
        Origin: 'https://evil.example',
        'Sec-Fetch-Site': 'cross-site',
        Range: 'bytes=0-63',
      },
    });
    assert.equal(evilRes.statusCode, 403);
    assert.equal(evilRes.headers['access-control-allow-origin'], undefined);

    // 3. 无 Origin 的 cross-site -> 403
    const noOriginRes = await httpRequest({
      port,
      reqPath,
      headers: {
        Host: u.host,
        'Sec-Fetch-Site': 'cross-site',
        Range: 'bytes=0-63',
      },
    });
    assert.equal(noOriginRes.statusCode, 403);
  } finally {
    await svc.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. Wallpaper v5 后端安全路由、Master 资产、伴生景深与配方零回弹
// ---------------------------------------------------------------------------

test('WallpaperStudioServer: /masters/* 白名单路由 200 + CORP + ACAO + Sec-Fetch-Site: cross-site + 路径穿越 404', async () => {
  const srv = new WallpaperStudioServer({
    rootDir: ROOT,
    studioWebPort: 0,
    studioUiToken: 'master-test-tok',
    executeWallpaperRpc: async () => ({ ok: true }),
  });

  try {
    const startRes = await srv.start();
    assert.equal(startRes.started, true);
    const port = srv.getPort();
    const expectedAvif = fs.readFileSync(path.join(ROOT, 'vendor', 'wallpaper', 'masters', 'daylight-blinds.avif'));
    const expectedDepth = fs.readFileSync(path.join(ROOT, 'vendor', 'wallpaper', 'masters', 'daylight-blinds-depth.png'));

    for (const [reqPath, expectedMime, expectedBody] of [
      ['/masters/daylight-blinds.avif', 'image/avif', expectedAvif],
      ['/masters/daylight-blinds-depth.png', 'image/png', expectedDepth],
    ]) {
      const okRes = await httpRequest({
        port,
        reqPath,
        headers: {
          Host: `127.0.0.1:${port}`,
          Origin: 'https://127.0.0.1:5227',
          'Sec-Fetch-Site': 'cross-site',
        },
      });
      assert.equal(okRes.statusCode, 200, `${reqPath} must return 200`);
      assert.equal(okRes.headers['content-type'], expectedMime);
      assert.equal(okRes.headers['cross-origin-resource-policy'], 'cross-origin');
      assert.equal(okRes.headers['access-control-allow-origin'], 'https://127.0.0.1:5227');
      assert.equal(okRes.headers['x-content-type-options'], 'nosniff');
      assert.deepEqual(okRes.body, expectedBody);

      const pluginOriginRes = await httpRequest({
        port,
        reqPath,
        headers: {
          Host: `127.0.0.1:${port}`,
          Origin: 'plugin://obsidian-prism--daemon-7920',
          'Sec-Fetch-Site': 'cross-site',
        },
      });
      assert.equal(pluginOriginRes.statusCode, 200);
      assert.equal(pluginOriginRes.headers['access-control-allow-origin'], 'plugin://obsidian-prism--daemon-7920');

      const headRes = await httpRequest({ port, method: 'HEAD', reqPath });
      assert.equal(headRes.statusCode, 200);
      assert.equal(headRes.body.length, 0);

      const postRes = await httpRequest({ port, method: 'POST', reqPath });
      assert.equal(postRes.statusCode, 405);

      const noOriginCross = await httpRequest({
        port,
        reqPath,
        headers: { Host: `127.0.0.1:${port}`, 'Sec-Fetch-Site': 'cross-site' },
      });
      assert.equal(noOriginCross.statusCode, 403, `${reqPath} cross-site without Origin must 403`);

      const evilOriginCross = await httpRequest({
        port,
        reqPath,
        headers: {
          Host: `127.0.0.1:${port}`,
          Origin: 'https://evil.example',
          'Sec-Fetch-Site': 'cross-site',
        },
      });
      assert.equal(evilOriginCross.statusCode, 403, `${reqPath} evil Origin must 403`);
    }

    for (const badPath of [
      '/masters/../studio-ui/index.html',
      '/masters/%2e%2e/package.json',
      '/masters/..\\package.json',
      '/masters/not-in-whitelist.png',
    ]) {
      const travRes = await httpRequest({ port, reqPath: badPath });
      assert.equal(travRes.statusCode, 404, `Master traversal/unknown ${badPath} must return 404`);
    }
  } finally {
    await srv.stop();
  }
});

test('get-state 与 get-config 透出 studioBaseUrl 与 masterAssets["daylight-blinds"]', async () => {
  const tmpDir = mkTempDir('prism-wp-master-meta-');
  const configPath = path.join(tmpDir, 'obsidian-prism-wallpaper.json');
  const svc = createWallpaperService({ configPath, baseDir: tmpDir, dlcDir: path.join(tmpDir, 'dlc') });
  const rpc = new RpcDispatcher({
    getCdp: () => ({ readConfig: () => ({ theme: 'light', skin: 'prism-crystal' }) }),
    sessionRegistry: { sessions: new Map() },
    channelOrchestrator: {
      ensureWallpaperService: async () => svc,
      services: { wallpaperStudioServer: { getPort: () => 7920 } },
    },
  });

  const token = 'meta-expose-tok';
  const srv = new WallpaperStudioServer({
    rootDir: ROOT,
    studioWebPort: 0,
    studioUiToken: token,
    ensureWallpaperService: async () => svc,
    executeWallpaperRpc: (action, payload, opts) => executeWallpaperRpc(rpc, action, payload, opts),
  });

  try {
    const rpcState = await executeWallpaperRpc(rpc, 'get-state', {});
    assert.equal(rpcState.ok, true);
    assert.equal(rpcState.studioBaseUrl, 'http://127.0.0.1:7920');
    assert.deepEqual(rpcState.masterAssets['daylight-blinds'], {
      beauty: 'http://127.0.0.1:7920/masters/daylight-blinds.avif',
      depth: 'http://127.0.0.1:7920/masters/daylight-blinds-depth.png',
    });
    assert.equal(rpcState.config.studioBaseUrl, 'http://127.0.0.1:7920');
    assert.deepEqual(rpcState.config.masterAssets['daylight-blinds'], rpcState.masterAssets['daylight-blinds']);

    const rpcCfg = await executeWallpaperRpc(rpc, 'get-config', {});
    assert.equal(rpcCfg.ok, true);
    assert.equal(rpcCfg.studioBaseUrl, 'http://127.0.0.1:7920');
    assert.equal(rpcCfg.masterAssets['daylight-blinds'].beauty, 'http://127.0.0.1:7920/masters/daylight-blinds.avif');
    assert.equal(rpcCfg.masterAssets['daylight-blinds'].depth, 'http://127.0.0.1:7920/masters/daylight-blinds-depth.png');

    await srv.start();
    const port = srv.getPort();
    const httpState = await httpRequest({
      port,
      reqPath: '/api/wallpaper/state',
      headers: { 'x-sidecar-token': token },
    });
    assert.equal(httpState.statusCode, 200);
    const httpStateJson = JSON.parse(httpState.body.toString('utf8'));
    assert.equal(httpStateJson.studioBaseUrl, 'http://127.0.0.1:7920');
    assert.ok(httpStateJson.masterAssets['daylight-blinds'].beauty.endsWith('/masters/daylight-blinds.avif'));
  } finally {
    await srv.stop();
    await svc.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});


test('伴生 .fg.png/.depth.png 安全探测（魔数/8MiB/符号链接）与 /wallpaper/<token>/<rev>/fg|depth 流鉴权', async () => {
  const tmpDir = mkTempDir('prism-wp-companion-');
  const configPath = path.join(tmpDir, 'obsidian-prism-wallpaper.json');
  const heroPath = path.join(tmpDir, 'hero.png');
  const heroFgPath = path.join(tmpDir, 'hero.fg.png');
  const heroDepthPath = path.join(tmpDir, 'hero.depth.png');
  const heroBytes = makePngBytes(32);
  const fgBytes = makePngBytes(48);
  const depthBytes = makePngBytes(64);
  fs.writeFileSync(heroPath, heroBytes);
  fs.writeFileSync(heroFgPath, fgBytes);
  fs.writeFileSync(heroDepthPath, depthBytes);

  // 1) Valid PNG companions accepted
  const validComp = findCompanionDepthAssets(heroPath);
  assert.ok(validComp.fg && validComp.fg.ok);
  assert.ok(validComp.depth && validComp.depth.ok);
  assert.equal(validComp.fg.mimeType, 'image/png');
  assert.equal(validComp.depth.maxBytes, MAX_COMPANION_DEPTH_BYTES);

  // 2) Fake PNG magic bytes rejected
  const fakeMagicWall = path.join(tmpDir, 'fake.png');
  fs.writeFileSync(fakeMagicWall, makePngBytes(16));
  fs.writeFileSync(path.join(tmpDir, 'fake.fg.png'), makeJpegBytes());
  fs.writeFileSync(path.join(tmpDir, 'fake.depth.png'), Buffer.from('not-a-png-at-all'));
  const fakeComp = findCompanionDepthAssets(fakeMagicWall);
  assert.equal(fakeComp.fg, null);
  assert.equal(fakeComp.depth, null);

  // 3) Over 8 MiB rejected
  const hugeWall = path.join(tmpDir, 'huge.png');
  const hugeDepth = path.join(tmpDir, 'huge.depth.png');
  fs.writeFileSync(hugeWall, makePngBytes(16));
  fs.writeFileSync(hugeDepth, makePngBytes(16));
  fs.truncateSync(hugeDepth, MAX_COMPANION_DEPTH_BYTES + 1);
  const hugeComp = findCompanionDepthAssets(hugeWall);
  assert.equal(hugeComp.depth, null, '>8MiB companion depth must be rejected');

  // 4) Symlink companion rejected
  const symWall = path.join(tmpDir, 'sym.png');
  const symFg = path.join(tmpDir, 'sym.fg.png');
  fs.writeFileSync(symWall, makePngBytes(16));
  try {
    fs.symlinkSync(heroFgPath, symFg, 'file');
    const symComp = findCompanionDepthAssets(symWall);
    assert.equal(symComp.fg, null, 'Symlinked companion .fg.png must be rejected');
  } catch (err) {
    if (err?.code !== 'EPERM') throw err;
  }

  // 5) Stream auth on /wallpaper/<token>/<rev>/fg & /depth
  const svc = createWallpaperService({ configPath, baseDir: tmpDir, dlcDir: path.join(tmpDir, 'dlc') });
  try {
    const saved = await svc.handleRpc('save-config', { enabled: true, slot: 'dark', mediaPath: heroPath });
    assert.equal(saved.ok, true);
    const meta = saved.config.slotMediaMeta.dark;
    assert.match(meta.companionFgUrl, /^http:\/\/127\.0\.0\.1:\d+\/wallpaper\/[a-f0-9]+\/\d+\/fg\?slot=dark$/);
    assert.match(meta.companionDepthUrl, /^http:\/\/127\.0\.0\.1:\d+\/wallpaper\/[a-f0-9]+\/\d+\/depth\?slot=dark$/);

    const uFg = new URL(meta.companionFgUrl);
    const uDepth = new URL(meta.companionDepthUrl);
    const port = Number(uFg.port);

    // Valid token + rev + loopback cross-site origin -> 200
    const okFg = await httpRequest({
      port,
      reqPath: `${uFg.pathname}${uFg.search}`,
      headers: { Host: uFg.host, Origin: 'https://127.0.0.1:5227', 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(okFg.statusCode, 200);
    assert.equal(okFg.headers['content-type'], 'image/png');
    assert.deepEqual(okFg.body, fgBytes);

    const okDepth = await httpRequest({
      port,
      reqPath: `${uDepth.pathname}${uDepth.search}`,
      headers: { Host: uDepth.host, Origin: 'plugin://obsidian-prism--daemon-1', 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(okDepth.statusCode, 200);
    assert.equal(okDepth.headers['content-type'], 'image/png');
    assert.deepEqual(okDepth.body, depthBytes);

    // Wrong token & wrong rev -> 403
    const badTokPath = uFg.pathname.replace(/\/wallpaper\/[a-f0-9]+\//, '/wallpaper/deadbeef0000/');
    assert.equal((await httpRequest({ port, reqPath: badTokPath, headers: { Host: uFg.host } })).statusCode, 403);
    const badRevPath = uFg.pathname.replace(/\/\d+\/fg$/, '/999999/fg');
    assert.equal((await httpRequest({ port, reqPath: badRevPath, headers: { Host: uFg.host } })).statusCode, 403);

    // Evil Origin / missing Origin cross-site / bad Host -> 403
    assert.equal((await httpRequest({
      port, reqPath: uFg.pathname, headers: { Host: uFg.host, Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' },
    })).statusCode, 403);
    assert.equal((await httpRequest({
      port, reqPath: uFg.pathname, headers: { Host: uFg.host, 'Sec-Fetch-Site': 'cross-site' },
    })).statusCode, 403);
    assert.equal((await httpRequest({
      port, reqPath: uFg.pathname, headers: { Host: 'evil.example:80' },
    })).statusCode, 403);

    // Path traversal -> 404
    assert.equal((await httpRequest({
      port, reqPath: `${uFg.pathname}/../../secret`, headers: { Host: uFg.host },
    })).statusCode, 404);

    // Switching to fakeMagicWall (which has invalid companions) returns 404 on /fg
    const fakeSaved = await svc.handleRpc('save-config', { enabled: true, slot: 'dark', mediaPath: fakeMagicWall });
    assert.equal(fakeSaved.config.slotMediaMeta.dark.companionFgUrl, null);
    const fakeBase = new URL(fakeSaved.config.slotMediaUrls.dark);
    const missingFgRes = await httpRequest({
      port: Number(fakeBase.port),
      reqPath: `${fakeBase.pathname}/fg`,
      headers: { Host: fakeBase.host },
    });
    assert.equal(missingFgRes.statusCode, 404);
  } finally {
    await svc.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('recipe-store: directorMood & depthSandwich 校验、持久化与 resetRecipeKey 零回弹归 "auto"', async () => {
  // 1) Sanitizer validation
  const sanitized = sanitizeStoredConfig({
    schemaVersion: 2,
    slots: {
      dark: { directorMood: 'FOCUS', advanced: { depthSandwich: false } },
      light: { directorMood: 'invalid-mood', advanced: { depthSandwich: 'bogus' } },
    },
    mediaRecipes: {
      'builtin:obsidian-caustics': { directorMood: 'editorial', depthSandwich: 'off', customized: true, updatedAt: 1000 },
      'builtin:daylight-blinds': { directorMood: 'unknown', depthSandwich: false, customized: true, updatedAt: 2000 },
    },
  });
  assert.equal(sanitized.slots.dark.directorMood, 'focus');
  assert.equal(sanitized.slots.dark.advanced.depthSandwich, 'off');
  assert.equal(sanitized.slots.light.directorMood, 'auto');
  assert.equal(sanitized.slots.light.advanced.depthSandwich, 'auto');
  assert.equal(sanitized.mediaRecipes['builtin:obsidian-caustics'].directorMood, 'editorial');
  assert.equal(sanitized.mediaRecipes['builtin:obsidian-caustics'].depthSandwich, 'off');
  assert.equal(sanitized.mediaRecipes['builtin:daylight-blinds'].directorMood, 'auto');
  assert.equal(sanitized.mediaRecipes['builtin:daylight-blinds'].depthSandwich, 'off');

  // 2) Service persistence + recipe recall + resetRecipeKey zero-rebound to 'auto'
  const tmpDir = mkTempDir('prism-wp-v5-recipe-');
  const configPath = path.join(tmpDir, 'obsidian-prism-wallpaper.json');
  const wallA = path.join(tmpDir, 'wall-a.png');
  const wallB = path.join(tmpDir, 'wall-b.png');
  fs.writeFileSync(wallA, makePngBytes(24));
  fs.writeFileSync(wallB, makePngBytes(24));

  const svc1 = createWallpaperService({ configPath });
  let keyA = '';
  try {
    const rA = await svc1.handleRpc('save-config', {
      enabled: true,
      slot: 'dark',
      mediaPath: wallA,
      directorMood: 'editorial',
      advanced: { depthSandwich: 'off' },
    });
    assert.equal(rA.ok, true);
    assert.equal(rA.config.slots.dark.directorMood, 'editorial');
    assert.equal(rA.config.slots.dark.advanced.depthSandwich, 'off');
    keyA = computeMediaKey(rA.config.slots.dark, 'dark');

    await svc1.handleRpc('save-config', {
      mediaRecipes: {
        [keyA]: {
          stage: 'island',
          directorMood: 'editorial',
          depthSandwich: 'off',
          exposure: 0.45,
          blurPx: 4,
          focalMode: 'auto',
          selectedSwatchIndex: 0,
          customized: true,
          updatedAt: Date.now(),
        },
      },
    });
  } finally {
    await svc1.dispose();
  }

  const svc2 = createWallpaperService({ configPath });
  try {
    const loaded = await svc2.handleRpc('get-config');
    assert.equal(loaded.config.slots.dark.directorMood, 'editorial');
    assert.equal(loaded.config.slots.dark.advanced.depthSandwich, 'off');

    // Switch to wallB and dirty mood/sandwich, then back to wallA -> recalls wallA recipe
    await svc2.handleRpc('save-config', {
      slot: 'dark',
      mediaPath: wallB,
      directorMood: 'immersive',
      advanced: { depthSandwich: 'auto' },
    });
    const backA = await svc2.handleRpc('save-config', { slot: 'dark', mediaPath: wallA });
    assert.equal(backA.config.slots.dark.directorMood, 'editorial');
    assert.equal(backA.config.slots.dark.advanced.depthSandwich, 'off');

    // Reset via resetRecipeKey -> zero-rebound back to 'auto'
    const resetRes = await svc2.handleRpc('save-config', { resetRecipeKey: keyA });
    assert.equal(resetRes.ok, true);
    assert.equal(resetRes.config.mediaRecipes[keyA], undefined);
    assert.equal(resetRes.config.slots.dark.directorMood, 'auto');
    assert.equal(resetRes.config.slots.dark.advanced.depthSandwich, 'auto');

    // Switch away and back to wallA -> remains 'auto' (zero rebound from deleted recipe)
    await svc2.handleRpc('save-config', { slot: 'dark', mediaPath: wallB, blurPx: 9 });
    const reselectA = await svc2.handleRpc('save-config', { slot: 'dark', mediaPath: wallA });
    assert.equal(reselectA.config.slots.dark.directorMood, 'auto');
    assert.equal(reselectA.config.slots.dark.advanced.depthSandwich, 'auto');
    assert.equal(reselectA.config.slots.dark.blurPx, 0);
    assert.equal(reselectA.config.mediaRecipes[keyA], undefined);
  } finally {
    await svc2.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('savePatch: 显式 slots.source 不被遗留 mediaPath 覆写、enabled:false 无条件关闭放行、单槽文件缺失不连坐阻断他槽切换', async () => {
  const tmpDir = mkTempDir('prism-wp-savepatch-guard-');
  const configPath = path.join(tmpDir, 'obsidian-prism-wallpaper.json');
  const darkA = path.join(tmpDir, 'dark-a.png');
  const darkB = path.join(tmpDir, 'dark-b.png');
  const lightDead = path.join(tmpDir, 'light-dead.png');
  fs.writeFileSync(darkA, makePngBytes(24));
  fs.writeFileSync(darkB, makePngBytes(28));
  fs.writeFileSync(lightDead, makePngBytes(24));

  const svc = createWallpaperService({ configPath, baseDir: tmpDir, dlcDir: path.join(tmpDir, 'dlc') });
  try {
    // 1) 显式传 slots.dark.source = builtin(liquid-mica) 且附带旧顶层 mediaPath 时，不得覆写槽位且顶层 mediaPath 自动清空
    const seeded = await svc.handleRpc('save-config', {
      enabled: true,
      slot: 'dark',
      mediaPath: darkA,
    });
    assert.equal(seeded.ok, true);
    assert.equal(seeded.config.slots.dark.source.kind, 'local');
    assert.ok(seeded.config.mediaPath.length > 0);

    const switchToBuiltin = await svc.handleRpc('save-config', {
      enabled: true,
      mediaPath: seeded.config.mediaPath,
      path: seeded.config.mediaPath,
      slots: {
        dark: {
          source: { kind: 'builtin', builtinId: 'liquid-mica' },
        },
      },
    });
    assert.equal(switchToBuiltin.ok, true);
    assert.equal(switchToBuiltin.config.slots.dark.source.kind, 'builtin');
    assert.equal(switchToBuiltin.config.slots.dark.source.builtinId, 'liquid-mica');
    assert.equal(switchToBuiltin.config.slots.dark.source.path, '');
    assert.equal(switchToBuiltin.config.mediaPath, '');
    assert.equal(switchToBuiltin.config.path, '');
    assert.equal(switchToBuiltin.config.mediaType, '');

    // 2) 独立双槽模式下：旧 light 槽文件缺失不阻断 dark 槽切换；未启用 syncLightDarkSlot 时 light 为空，开启后镜像 dark 槽
    const dualSeed = await svc.handleRpc('save-config', {
      enabled: true,
      slots: {
        dark: { source: { kind: 'local', path: darkA } },
        light: { source: { kind: 'local', path: lightDead } },
      },
    });
    assert.equal(dualSeed.ok, true);
    assert.ok(dualSeed.config.slotMediaUrls.dark);

    fs.unlinkSync(lightDead);

    const switchDarkWhileLightDead = await svc.handleRpc('save-config', {
      enabled: true,
      slot: 'dark',
      mediaPath: darkB,
    });
    assert.equal(switchDarkWhileLightDead.ok, true);
    const realDarkB = (fs.realpathSync.native || fs.realpathSync)(darkB).replace(/^\\\\\?\\/, '');
    assert.equal(switchDarkWhileLightDead.config.slots.dark.source.kind, 'local');
    assert.equal(path.normalize(switchDarkWhileLightDead.config.slots.dark.source.path), path.normalize(realDarkB));
    assert.ok(switchDarkWhileLightDead.config.slotMediaUrls.dark);
    assert.equal(switchDarkWhileLightDead.config.slotMediaUrls.light, '');

    const syncedLight = await svc.handleRpc('save-config', { syncLightDarkSlot: true });
    assert.equal(syncedLight.ok, true);
    assert.ok(syncedLight.config.slotMediaUrls.dark);
    assert.equal(syncedLight.config.slotMediaUrls.light, '');

    // 主动传入缺失媒体路径仍须被拦截
    const badExplicitLight = await svc.handleRpc('save-config', {
      enabled: true,
      slot: 'light',
      mediaPath: path.join(tmpDir, 'still-missing.png'),
    });
    assert.equal(badExplicitLight.ok, false);
    assert.equal(badExplicitLight.code, 'file-not-found');

    // 3) savePatch({ enabled: false }) 即使槽位存在已删除外置路径也无条件放行关闭并停流
    fs.unlinkSync(darkB);
    const disableRes = await svc.handleRpc('save-config', { enabled: false });
    assert.equal(disableRes.ok, true);
    assert.equal(disableRes.config.enabled, false);
    assert.equal(disableRes.serverRunning, false);
    assert.equal(disableRes.config.mediaError, '');

    const persisted = await svc.handleRpc('get-config');
    assert.equal(persisted.ok, true);
    assert.equal(persisted.config.enabled, false);
  } finally {
    await svc.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('WallpaperStudioServer: /masters/* 无 Origin 恒带 Vary/ACAO 与 cross-site image 200', async () => {
  const srv = new WallpaperStudioServer({
    rootDir: ROOT,
    studioWebPort: 0,
    studioUiToken: 'master-cors-preload-tok',
    executeWallpaperRpc: async () => ({ ok: true }),
  });

  try {
    const startRes = await srv.start();
    assert.equal(startRes.started, true);
    const port = srv.getPort();
    const expectedAvif = fs.readFileSync(path.join(ROOT, 'vendor', 'wallpaper', 'masters', 'daylight-blinds.avif'));

    // 1) 无 Origin 请求 /masters/daylight-blinds.avif 恒带 Vary: Origin 与 Access-Control-Allow-Origin
    const noOriginMaster = await httpRequest({
      port,
      reqPath: '/masters/daylight-blinds.avif',
      headers: { Host: `127.0.0.1:${port}` },
    });
    assert.equal(noOriginMaster.statusCode, 200);
    assert.equal(noOriginMaster.headers.vary, 'Origin');
    assert.equal(noOriginMaster.headers['access-control-allow-origin'], '*');
    assert.equal(noOriginMaster.headers['cross-origin-resource-policy'], 'cross-origin');
    assert.deepEqual(noOriginMaster.body, expectedAvif);

    // 2) 无 Origin 且带 Sec-Fetch-Site: cross-site + Sec-Fetch-Dest: image 返回 200
    const crossSiteImage = await httpRequest({
      port,
      reqPath: '/masters/daylight-blinds.avif',
      headers: {
        Host: `127.0.0.1:${port}`,
        'Sec-Fetch-Site': 'cross-site',
        'Sec-Fetch-Dest': 'image',
      },
    });
    assert.equal(crossSiteImage.statusCode, 200);
    assert.equal(crossSiteImage.headers.vary, 'Origin');
    assert.equal(crossSiteImage.headers['access-control-allow-origin'], '*');
    assert.deepEqual(crossSiteImage.body, expectedAvif);
  } finally {
    await srv.stop();
  }
});

test('WallpaperStudioServer: clientSessionId + clientMutationSeq 乱序拦截迟到 select-steam(autoEnable:true) 防关闭回弹', async () => {
  const tmpDir = mkTempDir('prism-wp-mutation-seq-');
  const configPath = path.join(tmpDir, 'obsidian-prism-wallpaper.json');
  const svc = createWallpaperService({ configPath, baseDir: tmpDir, dlcDir: path.join(tmpDir, 'dlc') });
  const rpcCalls = [];
  const token = 'mutation-seq-tok';
  const srv = new WallpaperStudioServer({
    rootDir: ROOT,
    studioWebPort: 0,
    studioUiToken: token,
    ensureWallpaperService: async () => svc,
    executeWallpaperRpc: async (action, payload) => {
      rpcCalls.push({ action, payload });
      return svc.handleRpc(action, payload);
    },
  });

  try {
    await srv.start();
    const port = srv.getPort();
    const postAction = (body) => httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/wallpaper',
      headers: {
        Host: `127.0.0.1:${port}`,
        'x-sidecar-token': token,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });

    const enableRes = await postAction({
      action: 'set-config',
      payload: { enabled: true, clientSessionId: 'studio-sess-1', clientMutationSeq: 1 },
    });
    assert.equal(enableRes.statusCode, 200);
    assert.equal(JSON.parse(enableRes.body.toString('utf8')).config.enabled, true);

    const disableRes = await postAction({
      action: 'set-config',
      payload: { enabled: false, clientSessionId: 'studio-sess-1', clientMutationSeq: 3 },
    });
    assert.equal(disableRes.statusCode, 200);
    assert.equal(JSON.parse(disableRes.body.toString('utf8')).config.enabled, false);

    const callsBeforeStale = rpcCalls.length;
    const staleSteamRes = await postAction({
      action: 'select-steam',
      payload: {
        workshopId: '1001',
        autoEnable: true,
        clientSessionId: 'studio-sess-1',
        clientMutationSeq: 2,
      },
    });
    assert.equal(staleSteamRes.statusCode, 200);
    const staleJson = JSON.parse(staleSteamRes.body.toString('utf8'));
    assert.equal(staleJson.ok, true);
    assert.equal(staleJson.stale, true);
    assert.equal(staleJson.config.enabled, false);
    assert.equal(rpcCalls.length, callsBeforeStale, 'Stale mutation must never invoke wallpaper RPC');

    const finalStateRes = await httpRequest({
      port,
      reqPath: '/api/wallpaper/state',
      headers: { Host: `127.0.0.1:${port}`, 'x-sidecar-token': token },
    });
    assert.equal(finalStateRes.statusCode, 200);
    assert.equal(JSON.parse(finalStateRes.body.toString('utf8')).config.enabled, false);
  } finally {
    await srv.stop();
    await svc.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});


// ---------------------------------------------------------------------------
// 6. 治本重构回归：Origin 预检/CORP、_writeQueue 串行保端口与 studio-api 超时熔断
// ---------------------------------------------------------------------------

test('WallpaperStudioServer: daemon-* Origin OPTIONS 预检 204（ACAO/Vary/Allow-Headers）与 steam-thumb/local-thumb CORP + Vary', async () => {
  const tmpDir = mkTempDir('prism-wp-cors-corp-');
  const configPath = path.join(tmpDir, 'obsidian-prism-wallpaper.json');
  const recentPng = path.join(tmpDir, 'local-thumb-sample.png');
  const recentBuf = makePngBytes(44);
  fs.writeFileSync(recentPng, recentBuf);

  const workshopRoot = path.join(tmpDir, '431960');
  const itemDir = path.join(workshopRoot, '991122');
  fs.mkdirSync(itemDir, { recursive: true });
  const steamThumbBuf = makePngBytes(36);
  fs.writeFileSync(path.join(itemDir, 'project.json'), JSON.stringify({ title: 'Thumb Check', type: 'scene', preview: 'preview.png' }));
  fs.writeFileSync(path.join(itemDir, 'preview.png'), steamThumbBuf);

  const svc = createWallpaperService({ configPath, baseDir: tmpDir, dlcDir: path.join(tmpDir, 'dlc') });
  await svc.handleRpc('save-config', { enabled: true, slot: 'dark', mediaPath: recentPng });
  await svc.handleRpc('authorize-steam', { path: workshopRoot });
  await svc.handleRpc('scan-steam');
  const st = await svc.handleRpc('get-state');
  const recentId = st.config.library.recent[0].id;

  const token = 'cors-corp-tok-4861';
  const origin = 'plugin://obsidian-prism--daemon-4861';
  const srv = new WallpaperStudioServer({
    rootDir: ROOT,
    studioWebPort: 0,
    studioUiToken: token,
    ensureWallpaperService: async () => svc,
    executeWallpaperRpc: (action, payload) => svc.handleRpc(action, payload),
  });

  try {
    await srv.start();
    const port = srv.getPort();

    // 1) OPTIONS 预检：204 + ACAO + Vary: Origin + Access-Control-Allow-Headers
    const optRes = await httpRequest({
      port,
      method: 'OPTIONS',
      reqPath: '/api/wallpaper',
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: origin,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'Content-Type, X-Sidecar-Token',
      },
    });
    assert.equal(optRes.statusCode, 204);
    assert.equal(optRes.headers['access-control-allow-origin'], origin);
    assert.equal(optRes.headers.vary, 'Origin');
    const allowHdrs = String(optRes.headers['access-control-allow-headers'] || '').toLowerCase();
    assert.ok(allowHdrs.includes('content-type'));
    assert.ok(allowHdrs.includes('x-sidecar-token'));
    assert.ok(allowHdrs.includes('x-antigravity-token'));

    // 2) /api/wallpaper/steam-thumb 与 /api/wallpaper/local-thumb 返回 CORP: cross-origin + Vary: Origin
    const steamRes = await httpRequest({
      port,
      reqPath: `/api/wallpaper/steam-thumb/991122?token=${encodeURIComponent(token)}`,
      headers: { Host: `127.0.0.1:${port}`, Origin: origin, 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(steamRes.statusCode, 200);
    assert.equal(steamRes.headers['cross-origin-resource-policy'], 'cross-origin');
    assert.equal(steamRes.headers.vary, 'Origin');
    assert.equal(steamRes.headers['access-control-allow-origin'], origin);
    assert.deepEqual(steamRes.body, steamThumbBuf);

    const localRes = await httpRequest({
      port,
      reqPath: `/api/wallpaper/local-thumb/${recentId}?token=${encodeURIComponent(token)}`,
      headers: { Host: `127.0.0.1:${port}`, Origin: origin, 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(localRes.statusCode, 200);
    assert.equal(localRes.headers['cross-origin-resource-policy'], 'cross-origin');
    assert.equal(localRes.headers.vary, 'Origin');
    assert.equal(localRes.headers['access-control-allow-origin'], origin);
    assert.deepEqual(localRes.body, recentBuf);
  } finally {
    await srv.stop();
    await svc.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});


test('WallpaperService: _writeQueue 20 并发 savePatch 严格 FIFO 串行不丢末写，切 builtin 走 deactivateMedia() 保端口且 enabled:false 停服', async () => {
  const tmpDir = mkTempDir('prism-wp-fifo-port-');
  const configPath = path.join(tmpDir, 'obsidian-prism-wallpaper.json');
  const mediaA = path.join(tmpDir, 'fifo-a.png');
  const mediaB = path.join(tmpDir, 'fifo-b.png');
  const bufA = makePngBytes(40);
  const bufB = makePngBytes(56);
  fs.writeFileSync(mediaA, bufA);
  fs.writeFileSync(mediaB, bufB);

  const svc = createWallpaperService({ configPath, baseDir: tmpDir, dlcDir: path.join(tmpDir, 'dlc') });
  try {
    // 1) 20 个并发 savePatch 严格 FIFO 串行，最终落盘与状态不丢失第 20 次写入
    const seed = await svc.handleRpc('save-config', { enabled: true, slot: 'dark', mediaPath: mediaA });
    assert.equal(seed.ok, true);

    const results = await Promise.all(
      Array.from({ length: 20 }, (_, idx) => {
        const seqVal = idx + 1;
        return svc.handleRpc('save-config', {
          slot: 'dark',
          mediaPath: seqVal % 2 === 0 ? mediaB : mediaA,
          blurPx: seqVal,
          exposure: Number((0.20 + seqVal * 0.02).toFixed(2)),
        });
      })
    );
    assert.equal(results.length, 20);
    for (let i = 0; i < 20; i += 1) {
      assert.equal(results[i].ok, true);
      assert.equal(results[i].config.slots.dark.blurPx, i + 1, `FIFO step ${i + 1} must observe exact blurPx`);
    }

    const afterFifo = await svc.handleRpc('get-config');
    assert.equal(afterFifo.ok, true);
    assert.equal(afterFifo.config.slots.dark.blurPx, 20);
    assert.equal(afterFifo.config.slots.dark.exposure, 0.6);
    const diskJson = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.equal(diskJson.slots.dark.blurPx, 20);
    assert.equal(diskJson.slots.dark.exposure, 0.6);

    // 2) 外置图切回 builtin：走 deactivateMedia() 保端口（不粗暴断开），旧流 URL 返回 404，再切回外置图仍复用同一端口
    const activeUrl = new URL(afterFifo.config.slotMediaUrls.dark);
    const boundPort = Number(activeUrl.port);
    assert.ok(boundPort > 0);

    const preBuiltinRes = await httpRequest({
      port: boundPort,
      reqPath: `${activeUrl.pathname}${activeUrl.search}`,
      headers: { Host: activeUrl.host },
    });
    assert.equal(preBuiltinRes.statusCode, 200);
    assert.deepEqual(preBuiltinRes.body, bufB);

    const toBuiltin = await svc.handleRpc('save-config', {
      enabled: true,
      slots: {
        dark: { source: { kind: 'builtin', builtinId: 'obsidian-caustics' } },
      },
    });
    assert.equal(toBuiltin.ok, true);
    assert.equal(toBuiltin.serverRunning, true, 'Switching to builtin must keep media-stream port alive via deactivateMedia()');
    assert.equal(toBuiltin.config.mediaUrl, '');
    assert.equal(toBuiltin.config.slotMediaUrls.dark, '');

    const deactivatedRes = await httpRequest({
      port: boundPort,
      reqPath: `${activeUrl.pathname}${activeUrl.search}`,
      headers: { Host: activeUrl.host },
    });
    assert.equal(deactivatedRes.statusCode, 404, 'Deactivated media must respond 404 without resetting TCP socket');

    const backExternal = await svc.handleRpc('save-config', { enabled: true, slot: 'dark', mediaPath: mediaA });
    assert.equal(backExternal.ok, true);
    assert.equal(Number(new URL(backExternal.config.slotMediaUrls.dark).port), boundPort, 'Port must be preserved across builtin switch');

    // 3) enabled: false 才彻底停服
    const disabled = await svc.handleRpc('save-config', { enabled: false });
    assert.equal(disabled.ok, true);
    assert.equal(disabled.serverRunning, false);
    await assert.rejects(() => httpRequest({ port: boundPort, reqPath: activeUrl.pathname, headers: { Host: activeUrl.host } }));
  } finally {
    await svc.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('WallpaperStudioServer: 无宿主环境变量自举（127.0.0.1:0 + 48位随机token + stop刷新 + get-state透传可直访media/scene/masters）', async () => {
  const prevEnvPort = process.env.ANTIGRAVITY_SIDECAR_WEB_PORT;
  const prevEnvToken = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN;
  delete process.env.ANTIGRAVITY_SIDECAR_WEB_PORT;
  delete process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN;

  const tmpDir = mkTempDir('prism-wp-self-bootstrap-');
  const configPath = path.join(tmpDir, 'obsidian-prism-wallpaper.json');
  const sceneCacheDir = path.join(tmpDir, 'scene-cache');
  const recentPng = path.join(tmpDir, 'recent-self-boot.png');
  const recentBuf = makePngBytes(44);
  fs.writeFileSync(recentPng, recentBuf);

  const workshopRoot = path.join(tmpDir, '431960');
  const itemDir = path.join(workshopRoot, '882244');
  fs.mkdirSync(itemDir, { recursive: true });
  const thumbBuf = makePngBytes(32);
  fs.writeFileSync(path.join(itemDir, 'project.json'), JSON.stringify({ title: 'SelfBoot Scene', type: 'scene', preview: 'preview.png' }));
  fs.writeFileSync(path.join(itemDir, 'preview.png'), thumbBuf);

  const sceneItemDir = path.join(sceneCacheDir, '882244');
  fs.mkdirSync(sceneItemDir, { recursive: true });
  const bundleObj = { workshopId: '882244', schemaVersion: 1, layers: [] };
  fs.writeFileSync(path.join(sceneItemDir, 'scene-bundle.json'), JSON.stringify(bundleObj), 'utf8');

  const svc = createWallpaperService({ configPath, sceneCacheDir });
  let dispatcher;
  const srv = new WallpaperStudioServer({
    rootDir: ROOT,
    ensureWallpaperService: async () => svc,
    executeWallpaperRpc: (action, payload, opts) => executeWallpaperRpc(dispatcher, action, payload, opts),
  });
  dispatcher = new RpcDispatcher({
    getCdp: () => ({ readConfig: () => ({ theme: 'dark', skin: 'prism-obsidian' }) }),
    sessionRegistry: { sessions: new Map() },
    channelOrchestrator: {
      ensureWallpaperService: async () => svc,
      services: { wallpaperStudioServer: srv },
    },
  });

  try {
    await svc.handleRpc('save-config', { enabled: true, slot: 'dark', mediaPath: recentPng });
    await svc.handleRpc('authorize-steam', { path: workshopRoot });
    await svc.handleRpc('scan-steam');
    const seeded = await svc.handleRpc('get-state');
    const recentId = seeded.config.library.recent[0].id;

    // 1) 无 env、无显式端口/令牌 -> 自动绑定 127.0.0.1:<port> 并生成 48 位随机十六进制令牌
    const started1 = await srv.start();
    assert.equal(started1.started, true);
    assert.ok(started1.port > 0);
    assert.equal(srv.server.address().address, '127.0.0.1');

    const tok1 = srv.getToken();
    assert.match(tok1, /^[0-9a-f]{48}$/);
    assert.equal(srv.getToken(), tok1, 'Auto token must stay stable within one run');

    // 2) executeWallpaperRpc(dispatcher, 'get-state') 透出 studioBaseUrl / studioToken / masterAssets
    const rpcState = await executeWallpaperRpc(dispatcher, 'get-state', {});
    assert.equal(rpcState.ok, true);
    assert.equal(rpcState.studioBaseUrl, `http://127.0.0.1:${started1.port}`);
    assert.equal(rpcState.studioToken, tok1);
    assert.equal(rpcState.masterAssets['daylight-blinds'].beauty, `http://127.0.0.1:${started1.port}/masters/daylight-blinds.avif`);

    const port = started1.port;
    const tokQ = encodeURIComponent(rpcState.studioToken);
    const expectedAvif = fs.readFileSync(path.join(ROOT, 'vendor', 'wallpaper', 'masters', 'daylight-blinds.avif'));

    // 3) 透出的 studioBaseUrl + studioToken 可直接鉴权访问 steam-thumb / recent / scene / masters
    const steamThumbRes = await httpRequest({
      port,
      reqPath: `/api/wallpaper/media/steam-thumb/882244?token=${tokQ}`,
      headers: { Host: `127.0.0.1:${port}`, 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Dest': 'image' },
    });
    assert.equal(steamThumbRes.statusCode, 200);
    assert.deepEqual(steamThumbRes.body, thumbBuf);

    const recentRes = await httpRequest({
      port,
      reqPath: `/api/wallpaper/media/recent/${recentId}?token=${tokQ}`,
      headers: { Host: `127.0.0.1:${port}`, 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Dest': 'image' },
    });
    assert.equal(recentRes.statusCode, 200);
    assert.deepEqual(recentRes.body, recentBuf);

    // 旧版 Ch21 /api/wallpaper/scene/... 端点已从核心彻底剥离，返回 404
    const sceneRes = await httpRequest({
      port,
      reqPath: `/api/wallpaper/scene/882244/bundle.json?token=${tokQ}`,
      headers: { Host: `127.0.0.1:${port}` },
    });
    assert.equal(sceneRes.statusCode, 404);

    const masterRes = await httpRequest({
      port,
      reqPath: '/masters/daylight-blinds.avif',
      headers: { Host: `127.0.0.1:${port}` },
    });
    assert.equal(masterRes.statusCode, 200);
    assert.deepEqual(masterRes.body, expectedAvif);

    // 缺 token 访问 API/媒体仍 403
    assert.equal((await httpRequest({ port, reqPath: '/api/wallpaper/media/steam-thumb/882244' })).statusCode, 403);

    // 4) stop() 重置自举令牌，下次 start() 生成全新的 48 位随机 token
    await srv.stop();
    assert.equal(srv.getPort(), 0);
    const started2 = await srv.start();
    assert.equal(started2.started, true);
    assert.ok(started2.port > 0);
    const tok2 = srv.getToken();
    assert.match(tok2, /^[0-9a-f]{48}$/);
    assert.notEqual(tok2, tok1, 'stop() must reset auto token so next start() rotates it');
  } finally {
    await srv.stop();
    await svc.dispose();
    if (prevEnvPort === undefined) delete process.env.ANTIGRAVITY_SIDECAR_WEB_PORT;
    else process.env.ANTIGRAVITY_SIDECAR_WEB_PORT = prevEnvPort;
    if (prevEnvToken === undefined) delete process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN;
    else process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN = prevEnvToken;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('dispatchWallpaperUiCommand(target=settings) 优先打开 Prism Dock wallpaper Tab，且 HUD/设置卡片 9 语种无 Wallpaper Studio 残留', async () => {
  const entry = createTrustedMockEntry({ id: 'win-dock-open', contextId: 21 });
  const openedTabs = [];
  entry.session.send = async (method, params) => {
    entry.calls.push({ method, params });
    const sb = {
      window: null,
      globalThis: null,
      document: { querySelector: () => null, getElementById: () => null },
      __agPrismDock: { open: (opts) => openedTabs.push(opts) },
    };
    sb.window = sb.globalThis = sb;
    return { result: { value: vm.runInNewContext(params.expression, sb) } };
  };
  const rpc = new RpcDispatcher({
    getCdp: () => ({ readConfig: () => ({ theme: 'dark' }) }),
    sessionRegistry: { sessions: new Map([[entry.id, entry]]) },
    channelOrchestrator: {},
  });

  const res = await dispatchWallpaperUiCommand(rpc, { target: 'settings' });
  assert.equal(res.ok, true);
  assert.equal(res.target, 'settings');
  assert.equal(res.via, 'prism-dock');
  assert.deepEqual(JSON.parse(JSON.stringify(openedTabs)), [{ tab: 'wallpaper' }]);

  // 校验 9 语种 hud-i18n 与 settings-ui-i18n 无 "Wallpaper Studio" 残留且非 CJK 0 汉字
  const hudI18n = require(path.join(ROOT, 'vendor', 'wallpaper', 'hud-i18n.js'));
  const setI18n = require(path.join(ROOT, 'vendor', 'wallpaper', 'settings-ui-i18n.js'));
  const locales = ['zh-CN', 'zh-TW', 'en', 'ja', 'ko', 'es', 'fr', 'de', 'tr', 'vi', 'pt-BR'];
  const nonCjk = ['en', 'ko', 'es', 'fr', 'de', 'tr', 'vi', 'pt-BR'];
  for (const [name, dict] of [['hud-i18n', hudI18n.HUD_I18N], ['settings-ui-i18n', setI18n.WALLPAPER_I18N]]) {
    assert.deepEqual(Object.keys(dict).sort(), [...locales].sort(), `${name} must cover exact 11 locales`);
    for (const loc of locales) {
      for (const [k, v] of Object.entries(dict[loc])) {
        assert.ok(typeof v === 'string' && v.trim().length > 0, `${name}[${loc}].${k} must be non-empty`);
        assert.equal(/Wallpaper Studio/i.test(v), false, `${name}[${loc}].${k} must not mention retired Wallpaper Studio`);
        if (nonCjk.includes(loc)) {
          assert.equal(/[\u4e00-\u9fff]/.test(v), false, `${name}[${loc}].${k} must contain 0 Han characters`);
        }
      }
    }
  }
});

test('Phase 1: POST /api/wallpaper set-theme 与 GET /api/wallpaper/state 返回 themeOverride/hostTheme', async () => {
  const tmpDir = mkTempDir('prism-wp-p1-theme-http-');
  const configPath = path.join(tmpDir, 'obsidian-prism-wallpaper.json');
  const svc = createWallpaperService({ configPath, baseDir: tmpDir, dlcDir: path.join(tmpDir, 'dlc') });

  const cfgState = { theme: 'dark', skin: 'prism-obsidian', themeOverride: 'auto' };
  const entry = createTrustedMockEntry({ id: 'win-p1-theme', contextId: 101, runtimeMounted: true });
  entry.session.send = async (method, params) => {
    entry.calls.push({ method, params });
    const expr = String(params?.expression || '');
    if (expr.includes('__agPrismToggleTheme')) {
      const m = /"([a-z]+)"/.exec(expr);
      const reqMode = m ? m[1] : 'toggle';
      const nextOv = reqMode === 'toggle' ? (cfgState.themeOverride === 'light' ? 'dark' : 'light') : reqMode;
      const effTheme = nextOv === 'auto' ? 'dark' : nextOv;
      return { result: { value: { ok: true, themeOverride: nextOv, effectiveTheme: effTheme } } };
    }
    return { result: { value: { ok: true } } };
  };

  const mockCdp = {
    readConfig: () => ({ ...cfgState }),
    writeConfig: (next) => {
      if (next && typeof next.themeOverride === 'string') cfgState.themeOverride = next.themeOverride;
      return true;
    },
  };
  const rpc = new RpcDispatcher({
    getCdp: () => mockCdp,
    sessionRegistry: { sessions: new Map([[entry.id, entry]]) },
    channelOrchestrator: {
      ensureWallpaperService: async () => svc,
      updateConfigSetting: (k, v) => {
        if (k === 'themeOverride') cfgState.themeOverride = v;
      },
    },
  });

  const token = 'p1-theme-http-tok';
  const srv = new WallpaperStudioServer({
    rootDir: ROOT,
    studioWebPort: 0,
    studioUiToken: token,
    cdp: mockCdp,
    ensureWallpaperService: async () => svc,
    executeWallpaperRpc: (action, payload, opts) => executeWallpaperRpc(rpc, action, payload, opts),
  });
  rpc.channelOrchestrator.wallpaperStudioServer = srv;

  try {
    await srv.start();
    const port = srv.getPort();
    const headers = { Host: `127.0.0.1:${port}`, 'x-sidecar-token': token };

    const initStateRes = await httpRequest({ port, reqPath: '/api/wallpaper/state', headers });
    assert.equal(initStateRes.statusCode, 200);
    const initJson = JSON.parse(initStateRes.body.toString('utf8'));
    assert.equal(initJson.ok, true);
    assert.equal(initJson.themeOverride, 'auto');
    assert.equal(initJson.hostTheme, 'dark');

    const lightRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/wallpaper',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'set-theme', payload: { mode: 'light' } }),
    });
    assert.equal(lightRes.statusCode, 200);
    const lightJson = JSON.parse(lightRes.body.toString('utf8'));
    assert.equal(lightJson.ok, true);
    assert.equal(lightJson.themeOverride, 'light');
    assert.equal(lightJson.hostTheme, 'light');
    assert.equal(cfgState.themeOverride, 'light');

    const afterLightStateRes = await httpRequest({ port, reqPath: '/api/wallpaper/state', headers });
    assert.equal(afterLightStateRes.statusCode, 200);
    const afterLightJson = JSON.parse(afterLightStateRes.body.toString('utf8'));
    assert.equal(afterLightJson.themeOverride, 'light');
    assert.equal(afterLightJson.hostTheme, 'light');

    const autoRes = await httpRequest({
      port,
      method: 'POST',
      reqPath: '/api/wallpaper',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'set-theme', payload: { mode: 'auto' } }),
    });
    assert.equal(autoRes.statusCode, 200);
    const autoJson = JSON.parse(autoRes.body.toString('utf8'));
    assert.equal(autoJson.ok, true);
    assert.equal(autoJson.themeOverride, 'auto');
    assert.equal(autoJson.hostTheme, 'dark');
    assert.equal(cfgState.themeOverride, 'auto');

    const afterAutoStateRes = await httpRequest({ port, reqPath: '/api/wallpaper/state', headers });
    assert.equal(afterAutoStateRes.statusCode, 200);
    const afterAutoJson = JSON.parse(afterAutoStateRes.body.toString('utf8'));
    assert.equal(afterAutoJson.themeOverride, 'auto');
    assert.equal(afterAutoJson.hostTheme, 'dark');
  } finally {
    await srv.stop();
    await svc.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});


test('P0-1: WallpaperStudioServer 自举监听后 get-state 返回 diagnostics.serverRunning: true 且惰性扫描已授权 Steam 壁纸', async () => {
  const tmpDir = mkTempDir('prism-wp-p01-autostate-');
  const configPath = path.join(tmpDir, 'obsidian-prism-wallpaper.json');
  const workshopRoot = path.join(tmpDir, '431960');
  const itemDir = path.join(workshopRoot, '334455');
  fs.mkdirSync(itemDir, { recursive: true });
  fs.writeFileSync(path.join(itemDir, 'project.json'), JSON.stringify({ title: 'Lazy Auto Item', type: 'scene', preview: 'preview.png' }));
  fs.writeFileSync(path.join(itemDir, 'preview.png'), makePngBytes(24));

  const seedSvc = createWallpaperService({ configPath });
  await seedSvc.handleRpc('authorize-steam', { path: workshopRoot });
  await seedSvc.dispose();

  // Simulate daemon restart: fresh createWallpaperService with empty in-memory steamCache & enabled=false
  const svc = createWallpaperService({ configPath, baseDir: tmpDir, dlcDir: path.join(tmpDir, 'dlc') });
  const rpc = new RpcDispatcher({
    getCdp: () => ({ readConfig: () => ({ theme: 'dark', skin: 'prism-obsidian' }) }),
    sessionRegistry: { sessions: new Map() },
    channelOrchestrator: { ensureWallpaperService: async () => svc },
  });
  const token = 'p01-autostate-tok';
  const srv = new WallpaperStudioServer({
    rootDir: ROOT,
    studioWebPort: 0,
    studioUiToken: token,
    ensureWallpaperService: async () => svc,
    executeWallpaperRpc: (action, payload, opts) => executeWallpaperRpc(rpc, action, payload, opts),
  });
  rpc.channelOrchestrator.wallpaperStudioServer = srv;

  try {
    await srv.start();
    const port = srv.getPort();
    assert.ok(port > 0);
    const stateRes = await httpRequest({
      port,
      reqPath: '/api/wallpaper/state',
      headers: { Host: `127.0.0.1:${port}`, 'x-sidecar-token': token },
    });
    assert.equal(stateRes.statusCode, 200);
    const json = JSON.parse(stateRes.body.toString('utf8'));
    assert.equal(json.ok, true);
    assert.equal(json.serverRunning, true);
    assert.equal(json.diagnostics?.serverRunning, true);
    assert.equal(json.steam?.authorized, true);
    assert.equal(json.steam?.scanned, true);
    assert.equal(json.steam?.items?.length, 1);
    assert.equal(json.steam?.items?.[0]?.id, '334455');
  } finally {
    await srv.stop();
    await svc.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Ch1 CSS anchor order before Ch7, Ch10 mascot hot-off cleanup, wallpaperRuntimeHash remount, syncWp broadcast & cleanupWallpaper', async () => {
  const wpHash = cdp.getWallpaperRuntimeHash();
  assert.ok(typeof wpHash === 'string' && wpHash.length >= 4);
  const wpOffExpr = cdp.buildWallpaperExpression({ enabled: false });
  assert.ok(wpOffExpr.includes('__agPrismWallpaperRuntimeFactory'));
  assert.ok(wpOffExpr.includes('__agPrismWallpaperProcedural'));
  assert.ok(wpOffExpr.includes('ag-prism-wp-vars-css'));

  const evals = [];
  const fakeEntry = createTrustedMockEntry({ id: 'w1', contextId: 1, runtimeMounted: true });
  fakeEntry.wallpaperRuntimeHash = 'old-hash';
  const origSend = fakeEntry.session.send;
  fakeEntry.session.send = async (method, params) => {
    if (method === 'Runtime.evaluate') evals.push(params.expression);
    const r = await origSend(method, params);
    return r?.result?.value ? r : { result: { value: { ok: true, status: 'mounted-runtime' } } };
  };
  const rpc = new RpcDispatcher({
    getCdp: () => cdp,
    sessionRegistry: { sessions: new Map([['t1', fakeEntry]]), getEntry: () => fakeEntry },
    channelOrchestrator: { ensureWallpaperService: async () => ({ getConfig: () => ({ enabled: true }) }) },
  });
  await rpc.deliverWallpaperRuntimeToEntry(fakeEntry, 1);
  assert.equal(fakeEntry.wallpaperRuntimeMounted, true);
  assert.equal(fakeEntry.wallpaperRuntimeHash, wpHash, 'Hash mismatch must refresh wallpaperRuntimeHash');
  assert.ok(evals.some((e) => e.includes('__agPrismWallpaperRuntimeFactory')), 'Hash change must deliver fresh L1 bundle');

  evals.length = 0;
  await broadcastWallpaperConfigToWindows(rpc, { enabled: true, rev: 7 });
  assert.ok(evals.some((e) => e.includes('__agPrismDock?.syncWp?.')), 'Wallpaper broadcast must notify __agPrismDock.syncWp');

  // Ch1 <style> anchors before Ch7 wallpaper CSS, Ch1 adoptedStyleSheets stays before __agWpSheet, configRefresh mascot=off cleans MascotHop
  const ch1Expr = cdp.buildInjectExpression(cdp.DEFAULT_CONFIG, { noDiskCache: true });
  const headChildren = [];
  const makeFakeEl = (tag) => {
    const attrs = new Map();
    const el = {
      tagName: String(tag).toUpperCase(),
      id: '',
      textContent: '',
      parentNode: null,
      style: { setProperty() {}, removeProperty() {}, getPropertyValue: () => '' },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      hasAttribute(k) { return attrs.has(k); },
      removeAttribute(k) { attrs.delete(k); },
      remove() {
        const idx = headChildren.indexOf(el);
        if (idx >= 0) headChildren.splice(idx, 1);
        el.parentNode = null;
      },
      querySelectorAll: () => [],
      closest: () => null,
    };
    return el;
  };
  const ch7Style = makeFakeEl('style');
  ch7Style.id = 'ag-prism-wallpaper-css';
  headChildren.push(ch7Style);
  const wpSheet = { __agWpSheet: 1, replaceSync() {} };
  const fakeHead = {
    get children() { return headChildren; },
    get lastElementChild() { return headChildren.at(-1) || null; },
    appendChild(n) {
      const idx = headChildren.indexOf(n);
      if (idx >= 0) headChildren.splice(idx, 1);
      headChildren.push(n);
      n.parentNode = fakeHead;
    },
    insertBefore(n, ref) {
      const old = headChildren.indexOf(n);
      if (old >= 0) headChildren.splice(old, 1);
      const ri = headChildren.indexOf(ref);
      if (ri >= 0) headChildren.splice(ri, 0, n);
      else headChildren.push(n);
      n.parentNode = fakeHead;
    },
  };
  ch7Style.parentNode = fakeHead;
  const hopStyle = makeFakeEl('style');
  hopStyle.id = 'ag-prism-mascot-hop-style';
  headChildren.push(hopStyle);
  hopStyle.parentNode = fakeHead;
  const fakeHtml = makeFakeEl('html');
  let hopDisposed = 0;
  let ch1StyleNode = null;
  class FakeSheet { replaceSync(t) { this.css = t; } }
  const fakeDoc = {
    readyState: 'complete',
    documentElement: fakeHtml,
    head: fakeHead,
    body: makeFakeEl('body'),
    adoptedStyleSheets: [wpSheet],
    createElement: (t) => new Proxy(makeFakeEl(t), {
      set(target, prop, val) {
        target[prop] = val;
        if (prop === 'id' && val === 'ag-prism-css') ch1StyleNode = target;
        return true;
      },
    }),
    getElementById: (id) => (id === 'ag-prism-css' ? ch1StyleNode : headChildren.find((c) => c.id === id) || null),
    querySelector: () => fakeHtml,
    querySelectorAll: (s) => (String(s).includes('ag-prism-mascot-hop-style') && headChildren.includes(hopStyle) ? [hopStyle] : []),
    addEventListener() {},
    removeEventListener() {},
  };
  const sb = {
    window: null,
    globalThis: null,
    document: fakeDoc,
    CSSStyleSheet: FakeSheet,
    location: { href: 'http://127.0.0.1/', pathname: '/' },
    navigator: { language: 'en' },
    localStorage: { _m: {}, getItem(k) { return this._m[k] || null; }, setItem(k, v) { this._m[k] = String(v); } },
    addEventListener() {},
    removeEventListener() {},
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    matchMedia: () => ({ matches: false }),
    MutationObserver: class { observe() {} disconnect() {} },
    __agPrismMascotHop: { dispose() { hopDisposed += 1; } },
    setTimeout: () => 1,
    clearTimeout() {},
    setInterval: () => 1,
    clearInterval() {},
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    performance: { now: () => 0 },
    Math, Date, JSON, Map, Set, Array, Object, String, Number, Boolean, Promise, RegExp, Event: class {},
  };
  sb.window = sb;
  sb.globalThis = sb;
  vm.runInNewContext(ch1Expr, sb);
  assert.equal(fakeDoc.adoptedStyleSheets[0] === wpSheet, false, 'Ch1 adoptedStyleSheets must be inserted BEFORE __agWpSheet');
  assert.equal(fakeDoc.adoptedStyleSheets[1], wpSheet);
  delete sb.CSSStyleSheet;
  sb.__agPrismCssMgr.sync();
  assert.ok(headChildren.indexOf(ch1StyleNode) < headChildren.indexOf(ch7Style), 'Ch1 <style> fallback must stay before ag-prism-wallpaper-css');

  const refOff = cdp.buildConfigRefreshExpression({ ...cdp.DEFAULT_CONFIG, mascot: 'off' });
  vm.runInNewContext(refOff, sb);
  assert.equal(hopDisposed, 1, 'configRefresh mascot=off must dispose __agPrismMascotHop');
  assert.equal(sb.__agPrismMascotHop, undefined, 'configRefresh mascot=off must delete __agPrismMascotHop');
  assert.equal(headChildren.includes(hopStyle), false, 'configRefresh mascot=off must remove #ag-prism-mascot-hop-style');

  // P1-WP-Fallback & P1-WP-HotSwap: attachRuntimeModules rolls back cleanly to L0 on throw and hot-swaps L1 on hash change
  const wpClientMod = require(path.join(ROOT, 'vendor', 'wallpaper', 'wallpaper-client.js'));
  const prevWpRtFactory = globalThis.__agPrismWallpaperRuntimeFactory;
  delete globalThis.__agPrismWallpaperRuntimeFactory;
  try {
    const wpAttrs = new Map();
    const wpHead = [];
    const wpBody = [];
    const makeWpEl = (t) => ({
      nodeType: 1, tagName: String(t).toUpperCase(), style: { setProperty() {}, removeProperty() {} },
      attrs: new Map(), children: [], dataset: {}, addEventListener() {}, removeEventListener() {},
      setAttribute(k, v) { this.attrs.set(k, String(v)); }, getAttribute(k) { return this.attrs.get(k) ?? null; },
      removeAttribute(k) { this.attrs.delete(k); }, appendChild(n) { this.children.push(n); n.parentElement = this; return n; },
      insertBefore(n) { return this.appendChild(n); }, remove() {}, querySelectorAll: () => [],
    });
    const wpDoc = {
      hidden: false,
      documentElement: { setAttribute(k, v) { wpAttrs.set(k, String(v)); }, getAttribute(k) { return wpAttrs.get(k) ?? null; }, removeAttribute(k) { wpAttrs.delete(k); }, style: { setProperty() {}, removeProperty() {} } },
      head: { appendChild(n) { wpHead.push(n); return n; } },
      body: { firstChild: null, appendChild(n) { wpBody.push(n); return n; }, insertBefore(n) { wpBody.unshift(n); return n; }, style: { setProperty() {}, removeProperty() {} } },
      createElement: makeWpEl, getElementById: () => null, querySelectorAll: () => [],
    };
    const wpWin = { document: wpDoc, console: { warn() {} }, dispatchEvent() {}, CustomEvent: class {} };
    const wpCli = wpClientMod.createWallpaperClient({ window: wpWin, document: wpDoc, bridge: { isOnline: () => false, dispose() {}, call: async () => ({ ok: false }) } });
    wpCli.applyConfig({ enabled: true, mediaUrl: 'http://127.0.0.1:45555/a.png', mediaType: 'image' });
    const badFactory = Object.assign(() => { throw new Error('boom-l1'); }, { __prismRuntimeHash: 'bad1' });
    assert.equal(wpCli.attachRuntimeModules(badFactory), false, 'Throwing L1 factory must return false');
    assert.equal(wpCli.getDebugState().lastError, 'boom-l1');
    assert.equal(wpAttrs.get('data-ag-prism-wallpaper'), 'on', 'Throwing L1 factory must keep L0 fallback active');

    let l1Destroys = 0, l1Mounts = 0;
    const makeL1 = (tag) => Object.assign(() => {
      l1Mounts += 1;
      return {
        applyConfig: () => wpCli.getState(), previewVisualVars() {}, handleCommand: () => ({ ok: true }),
        setLastError() {}, syncHoleAvoidance: () => false, syncVideoPlayback() {}, shouldPauseVideo: () => false,
        setPeek: () => false, setSplit: () => false, attachProceduralEngine() {}, getEnvironmentTone: () => ({ active: true }),
        getState: () => ({ enabled: true, stage: tag, runtimeMounted: true }),
        getDebugState: () => ({ destroyed: false, runtimeMounted: true, stage: tag }),
        destroy() { l1Destroys += 1; },
      };
    }, { __prismRuntimeHash: tag });
    assert.equal(wpCli.attachRuntimeModules(makeL1('h1')), true);
    assert.equal(wpCli.getDebugState().stage, 'h1');
    assert.equal(wpCli.attachRuntimeModules(makeL1('h2')), true, 'New runtime hash must hot-swap L1 instance');
    assert.equal(l1Destroys, 1, 'Hot-swap must destroy previous L1 instance');
    assert.equal(l1Mounts, 2, 'Hot-swap must mount new L1 instance');
    assert.equal(wpCli.getDebugState().stage, 'h2');

    // P2-1: mounted L1 throwing inside applyConfig falls back smoothly to L0
    let throwOnApply = true;
    const errL1 = Object.assign(() => ({
      applyConfig: () => { if (throwOnApply) throw new Error('apply-boom'); return wpCli.getState(); },
      previewVisualVars() {}, handleCommand: () => ({ ok: true }), setLastError() {},
      syncHoleAvoidance: () => false, syncVideoPlayback() {}, shouldPauseVideo: () => false,
      setPeek: () => false, setSplit: () => false, attachProceduralEngine() {},
      getEnvironmentTone: () => ({ active: true }),
      getState: () => ({ enabled: true, runtimeMounted: true }),
      getDebugState: () => ({ destroyed: false, runtimeMounted: true }),
      destroy() {},
    }), { __prismRuntimeHash: 'h3' });
    wpWin.__agPrismWallpaperRuntimeFactory = errL1;
    assert.equal(wpCli.attachRuntimeModules(errL1), false, 'Initial applyConfig throw during attach must roll back');
    throwOnApply = false;
    assert.equal(wpCli.attachRuntimeModules(errL1), true);
    throwOnApply = true;
    wpCli.applyConfig({ enabled: true, mediaUrl: 'http://127.0.0.1:45555/b.png', mediaType: 'image' });
    assert.equal(wpCli.getDebugState().runtimeMounted, false, 'Mounted L1 applyConfig throw must roll back to L0');
    assert.equal(wpCli.getDebugState().lastError, 'apply-boom');
    assert.equal(wpAttrs.get('data-ag-prism-wallpaper'), 'on');
    wpCli.destroy();

    // P2-2 & P2-3: builders-wallpaper returns missing-client when client absent; request-runtime-bundle skips L1 compile when disabled
    const noClientExpr = cdp.buildWallpaperRuntimeExpression({ enabled: true });
    assert.ok(noClientExpr.includes("'missing-client'"), 'builders-wallpaper must report missing-client when client is absent');
    let disabledBuilds = 0;
    const rpcDis = new RpcDispatcher({
      getCdp: () => ({ readConfig: () => ({ wallpaper: { enabled: false } }), buildWallpaperRuntimeExpression: () => { disabledBuilds += 1; return ''; } }),
      sessionRegistry: { sessions: new Map([['t1', fakeEntry]]), getEntry: () => fakeEntry },
      channelOrchestrator: { services: { wallpaperService: { getConfigSync: () => ({ enabled: false }) } } },
    });
    const skipRes = await executeWallpaperRpc(rpcDis, 'request-runtime-bundle', {}, { entry: fakeEntry, executionContextId: 1 });
    assert.equal(skipRes.skipped, true);
    assert.equal(skipRes.reason, 'wallpaper_disabled');
    assert.equal(disabledBuilds, 0, 'request-runtime-bundle must not compile L1 when wallpaper is disabled');
    const rpcFeatOff = new RpcDispatcher({
      getCdp: () => ({ readConfig: () => ({ features: { wallpaper: false }, wallpaper: { enabled: true } }), buildWallpaperRuntimeExpression: () => { disabledBuilds += 1; return ''; } }),
      sessionRegistry: { sessions: new Map([['t1', fakeEntry]]), getEntry: () => fakeEntry },
      channelOrchestrator: { services: { wallpaperService: { getConfigSync: () => ({ enabled: true }) } } },
    });
    const featSkip = await executeWallpaperRpc(rpcFeatOff, 'request-runtime-bundle', {}, { entry: fakeEntry, executionContextId: 1 });
    assert.equal(featSkip.skipped, true);
    assert.equal(disabledBuilds, 0, 'features.wallpaper=false must also suppress L1 compile even if sidecar enabled=true');
  } finally {
    if (prevWpRtFactory !== undefined) globalThis.__agPrismWallpaperRuntimeFactory = prevWpRtFactory;
  }
});

test('WallpaperStudioServer: /api/wallpaper/media/slot-preview/(dark|light) serves validated local media even when wallpaper is disabled and rejects unauthorized/invalid paths', async () => {
  const tmpDir = mkTempDir('prism-wp-slot-preview-');
  const configPath = path.join(tmpDir, 'obsidian-prism-wallpaper.json');
  const localWall = path.join(tmpDir, 'remembered-cover.png');
  const wallBuf = makePngBytes(64);
  fs.writeFileSync(localWall, wallBuf);

  const svc = createWallpaperService({ configPath, baseDir: tmpDir, dlcDir: path.join(tmpDir, 'dlc') });
  const token = 'slot-preview-tok-7788';
  const srv = new WallpaperStudioServer({
    rootDir: ROOT,
    studioWebPort: 0,
    studioUiToken: token,
    ensureWallpaperService: async () => svc,
    executeWallpaperRpc: (action, payload) => svc.handleRpc(action, payload),
  });

  try {
    // 1) Set local wallpaper, clear recent list, then disable wallpaper (stops streamCtrl!)
    const seeded = await svc.handleRpc('save-config', { enabled: true, slot: 'dark', mediaPath: localWall });
    assert.equal(seeded.ok, true);
    const recId = seeded.config.library.recent[0]?.id;
    if (recId) await svc.handleRpc('remove-recent', { id: recId });
    const disabled = await svc.handleRpc('save-config', { enabled: false });
    assert.equal(disabled.ok, true);
    assert.equal(disabled.serverRunning, false, 'media-stream server must be stopped while wallpaper is disabled');
    assert.equal(disabled.config.slotMediaUrls.dark, '');

    await srv.start();
    const port = srv.getPort();
    const tokQ = encodeURIComponent(token);

    // 2) Valid token serves real local file bytes even while disabled + supports 206 Range
    const fullRes = await httpRequest({
      port,
      reqPath: `/api/wallpaper/media/slot-preview/dark?token=${tokQ}`,
      headers: { Host: `127.0.0.1:${port}`, 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Dest': 'image' },
    });
    assert.equal(fullRes.statusCode, 200);
    assert.equal(fullRes.headers['cross-origin-resource-policy'], 'cross-origin');
    assert.deepEqual(fullRes.body, wallBuf);

    const rangeRes = await httpRequest({
      port,
      reqPath: `/api/wallpaper/media/slot-preview/dark?token=${tokQ}`,
      headers: { Host: `127.0.0.1:${port}`, Range: 'bytes=0-15', 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Dest': 'video' },
    });
    assert.equal(rangeRes.statusCode, 206);
    assert.deepEqual(rangeRes.body, wallBuf.subarray(0, 16));

    // 3) Security checks: missing token -> 403, invalid slot -> 400, builtin slot -> 404
    const noTok = await httpRequest({ port, reqPath: '/api/wallpaper/media/slot-preview/dark', headers: { Host: `127.0.0.1:${port}` } });
    assert.equal(noTok.statusCode, 403);
    const badSlot = await httpRequest({ port, reqPath: `/api/wallpaper/media/slot-preview/bogus?token=${tokQ}`, headers: { Host: `127.0.0.1:${port}` } });
    assert.equal(badSlot.statusCode, 400);
    const builtinLight = await httpRequest({ port, reqPath: `/api/wallpaper/media/slot-preview/light?token=${tokQ}`, headers: { Host: `127.0.0.1:${port}` } });
    assert.equal(builtinLight.statusCode, 404);
  } finally {
    await srv.stop();
    await svc.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('wallpaper reconnect: configMutEpoch & sync({ resetMutSeq: true }) prevent stale lastConfigMutSeq from dropping post-restart config', async () => {
  const wpDir = path.join(ROOT, 'vendor', 'wallpaper');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-wp-epoch-'));
  const cfgPath = path.join(tmpDir, 'obsidian-prism-wallpaper.json');

  // 1) Distinct service instances (daemon restart) emit distinct configMutEpoch values
  const svc1 = createWallpaperService({ configPath: cfgPath, baseDir: tmpDir });
  const svc2 = createWallpaperService({ configPath: cfgPath, baseDir: tmpDir });
  try {
    const s1 = svc1.getStateSync();
    const s2 = svc2.getStateSync();
    assert.equal(typeof s1.configMutEpoch, 'string');
    assert.ok(s1.configMutEpoch.length >= 8, 'configMutEpoch must be non-empty');
    assert.equal(s1.config.configMutEpoch, s1.configMutEpoch);
    assert.equal(s2.config.configMutEpoch, s2.configMutEpoch);
    assert.notEqual(s1.configMutEpoch, s2.configMutEpoch, 'restarted service instance must emit a new configMutEpoch');
  } finally {
    await svc1.dispose();
    await svc2.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 2) L0 wallpaper-client: reject same-epoch stale seq, accept seq=0 on new epoch & resetMutSeq
  const makeClientEnv = (onRpc) => {
    const nodes = new Map();
    const makeEl = (tag) => ({
      tagName: String(tag).toUpperCase(),
      id: '',
      className: '',
      textContent: '',
      attrs: new Map(),
      children: [],
      parentElement: null,
      style: { setProperty() {}, removeProperty() {} },
      setAttribute(k, v) { this.attrs.set(k, String(v)); if (k === 'id') { this.id = String(v); nodes.set(this.id, this); } },
      getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; },
      removeAttribute(k) { this.attrs.delete(k); },
      appendChild(c) { c.parentElement = this; this.children.push(c); if (c.id) nodes.set(c.id, c); return c; },
      remove() {
        if (this.id) nodes.delete(this.id);
        if (this.parentElement) {
          const i = this.parentElement.children.indexOf(this);
          if (i >= 0) this.parentElement.children.splice(i, 1);
          this.parentElement = null;
        }
      },
      querySelector() { return null; },
      addEventListener() {},
      removeEventListener() {},
    });
    const doc = {
      documentElement: makeEl('html'),
      head: makeEl('head'),
      body: makeEl('body'),
      getElementById: (id) => nodes.get(id) || null,
      createElement: (tag) => makeEl(tag),
      querySelector: () => null,
      addEventListener() {},
      removeEventListener() {},
    };
    const win = {
      document: doc,
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {},
      setTimeout,
      clearTimeout,
      requestAnimationFrame: (fn) => setTimeout(fn, 0),
      cancelAnimationFrame: clearTimeout,
    };
    win.window = win;
    win.globalThis = win;
    if (typeof onRpc === 'function') {
      win.__agPrismWallpaperCall = (raw) => {
        const req = JSON.parse(raw);
        Promise.resolve(onRpc(req.action, req.payload)).then((res) => {
          win.__agPrismWallpaperResolve?.(req.id, res);
        });
      };
    }
    vm.runInNewContext(fs.readFileSync(path.join(wpDir, 'wallpaper-client.js'), 'utf8'), win, { filename: 'wallpaper-client.js' });
    return win.__agPrismWallpaperFactory({ window: win, document: doc });
  };

  let daemonCfg = { enabled: false, mediaPath: '', mediaType: '', configMutSeq: 3, configMutEpoch: 'epoch-old' };
  const client = makeClientEnv((action) => (
    action === 'get-config' || action === 'get-state' ? { ok: true, config: { ...daemonCfg } } : { ok: true }
  ));
  try {
    client.applyConfig({ ...daemonCfg });
    assert.equal(client.getState().enabled, false);

    // Same-epoch stale update must remain blocked
    client.applyConfig({ enabled: true, mediaPath: '/tmp/stale.jpg', mediaType: 'image', configMutSeq: 1, configMutEpoch: 'epoch-old' });
    assert.equal(client.getState().enabled, false, 'stale same-epoch config must be rejected');

    // Restarted daemon sends new configMutEpoch with seq=0 -> must apply
    daemonCfg = { enabled: true, mediaPath: '/tmp/reconnected.jpg', mediaType: 'image', configMutSeq: 0, configMutEpoch: 'epoch-new' };
    await client.refresh();
    assert.equal(client.getState().enabled, true, 'new configMutEpoch with seq=0 must reset lastConfigMutSeq');
    assert.equal(client.getState().mediaPath, '/tmp/reconnected.jpg');

    // Advance within epoch-new, then verify legacy/epoch-less reconnect via sync({ resetMutSeq: true })
    client.applyConfig({ ...daemonCfg, mediaPath: '/tmp/reconnected-v2.jpg', configMutSeq: 4 });
    assert.equal(client.getState().mediaPath, '/tmp/reconnected-v2.jpg');

    daemonCfg = { enabled: true, mediaPath: '/tmp/reconnected-v3.jpg', mediaType: 'image', configMutSeq: 0 };
    client.sync({ resetMutSeq: true });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(client.getState().mediaPath, '/tmp/reconnected-v3.jpg', 'sync({ resetMutSeq: true }) must allow seq=0 after daemon re-attach');

    // 3) Mounted L1 runtime receives epoch-reset configs & resetMutSeq()
    const applied = [];
    let l1Seq = -1, l1Epoch = '', resetCalls = 0;
    const fakeL1 = ({ initialState }) => {
      let st = { ...initialState };
      return {
        applyConfig(nextCfg) {
          const re = typeof nextCfg.configMutEpoch === 'string' ? nextCfg.configMutEpoch.trim() : '';
          if (re && re !== l1Epoch) { l1Seq = -1; l1Epoch = re; }
          const sq = Number(nextCfg.configMutSeq);
          if (Number.isFinite(sq)) { if (sq < l1Seq) return st; l1Seq = sq; }
          st = { ...st, ...nextCfg };
          applied.push(st.mediaPath);
          return st;
        },
        resetMutSeq() { l1Seq = -1; l1Epoch = ''; resetCalls += 1; },
        syncHoleAvoidance() {},
        syncVideoPlayback() {},
        setLastError() {},
        getState: () => st,
        getDebugState: () => ({ destroyed: false }),
        destroy() {},
      };
    };
    assert.equal(client.attachRuntimeModules(fakeL1), true);
    client.applyConfig({ enabled: true, mediaPath: '/tmp/l1-a.jpg', configMutSeq: 5, configMutEpoch: 'ep-1' });
    client.applyConfig({ enabled: true, mediaPath: '/tmp/l1-stale.jpg', configMutSeq: 2, configMutEpoch: 'ep-1' });
    client.applyConfig({ enabled: true, mediaPath: '/tmp/l1-b.jpg', configMutSeq: 0, configMutEpoch: 'ep-2' });
    assert.deepEqual(applied.slice(-2), ['/tmp/l1-a.jpg', '/tmp/l1-b.jpg']);
    client.sync({ resetMutSeq: true });
    assert.equal(resetCalls, 1);
  } finally {
    client.destroy();
  }

  // 4) Reuse path & L1 runtime invariants
  const buildersSrc = fs.readFileSync(path.join(ROOT, 'src', 'channels', 'builders-wallpaper.cjs'), 'utf8');
  assert.ok(buildersSrc.includes('existing.sync?.({ resetMutSeq: true })'), 'builders-wallpaper reuse path must pass { resetMutSeq: true }');
  const rtSrc = fs.readFileSync(path.join(wpDir, 'wallpaper-runtime.js'), 'utf8');
  assert.ok(rtSrc.includes('lastConfigMutEpoch') && rtSrc.includes('resetMutSeq()'), 'wallpaper-runtime must handle configMutEpoch and resetMutSeq()');
});

test('Slice 3 A4 backend: we-scene-env { force: true } bypasses 30s cachedEnv via { forceRefresh: true }', async () => {
  const { createWeBridgeService } = await import('../src/daemon/wallpaper-we-bridge.mjs');
  const { createWeSceneRpcHelper } = await import('../src/daemon/wallpaper-we-scene-rpc.mjs');
  const tmpDir = mkTempDir('prism-wp-a4-');
  try {
    let probeCalls = 0;
    const seenOpts = [];
    const bridge = createWeBridgeService({
      baseDir: tmpDir,
      detectEnvironmentImpl: async (opts) => {
        probeCalls += 1;
        seenOpts.push(opts);
        return {
          supported: true,
          platform: 'win32',
          weFound: true,
          ffmpegFound: true,
          readyToRender: probeCalls >= 2,
          preferredEncoder: probeCalls >= 2 ? 'libx264' : null,
          encoders: { h264_nvenc: false, libx264: probeCalls >= 2 },
          captureModes: { gdigrab: true, liveWgc: false },
          probeSeq: probeCalls,
        };
      },
    });

    const helper = createWeSceneRpcHelper({
      baseDir: tmpDir,
      dlcDir: path.join(tmpDir, 'dlc'),
      renderedCacheDir: path.join(tmpDir, 'rendered-cache'),
      platform: 'win32',
      weBridge: bridge,
      getConfig: () => ({}),
      getConfigSync: () => ({}),
      getSteamCache: () => ({}),
      scanSteamLibrary: async () => ({ items: [] }),
      normalizeSlotName: () => 'dark',
      savePatch: async () => ({ ok: true }),
      isDisposed: () => false,
    });

    const r1 = await helper.handleAction('we-scene-env', {});
    assert.equal(r1.ok, true);
    assert.equal(r1.readyToRender, false);
    assert.equal(probeCalls, 1);

    // Without force, 30s cache returns cachedEnv without re-probing
    const rCached = await helper.handleAction('we-scene-env', {});
    assert.equal(rCached.readyToRender, false);
    assert.equal(probeCalls, 1, 'cached we-scene-env must not re-probe within TTL');

    // With { force: true }, RPC passes { forceRefresh: true } to bypass cachedEnv
    const rForced = await helper.handleAction('we-scene-env', { force: true });
    assert.equal(rForced.ok, true);
    assert.equal(rForced.readyToRender, true);
    assert.equal(probeCalls, 2, 'we-scene-env { force: true } must bypass cachedEnv');
    assert.equal(seenOpts[1]?.forceRefresh, true);

    // Direct bridge call with { force: true } also bypasses cache
    const rDirect = await bridge.detectEnvironment({ force: true });
    assert.equal(rDirect.probeSeq, 3);
    assert.equal(probeCalls, 3);
    assert.equal(seenOpts[2]?.forceRefresh, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
