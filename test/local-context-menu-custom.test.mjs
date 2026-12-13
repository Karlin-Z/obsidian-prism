import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..');
require(path.join(ROOT, 'vendor', 'context-menu', 'context-menu-i18n.js'));
const ctxMenuMod = require(path.join(ROOT, 'context-menu-btw.js'));

const NO_TR_ATTRS = [
  ['translate', 'no'],
  ['data-no-translate', 'true'],
  ['data-ag-localization-skip', 'true'],
  ['data-agy-no-translate', 'true'],
  ['data-antigravity-zh-skip', '1'],
  ['data-ag-no-i18n', '1'],
];

function assertNoTranslateAttrs(el, label) {
  assert.ok(el, `${label} must exist`);
  for (const [k, v] of NO_TR_ATTRS) {
    assert.equal(el.getAttribute(k), v, `${label} must have ${k}="${v}"`);
  }
}

// ── Lightweight Deterministic DOM Harness ───────────────────────────────────
function matchesSingle(el, rawSel) {
  if (!el || el.nodeType !== 1) return false;
  const sel = rawSel.trim();
  if (!sel) return false;
  if (sel.includes(' ')) {
    const parts = sel.split(/\s+/).filter(Boolean);
    if (!matchesSingle(el, parts[parts.length - 1])) return false;
    let cur = el.parentElement;
    for (let i = parts.length - 2; i >= 0; i--) {
      while (cur && !matchesSingle(cur, parts[i])) cur = cur.parentElement;
      if (!cur) return false;
      cur = cur.parentElement;
    }
    return true;
  }
  let rem = sel;
  const tagM = rem.match(/^[a-zA-Z0-9-]+/);
  if (tagM) {
    if (el.tagName.toLowerCase() !== tagM[0].toLowerCase()) return false;
    rem = rem.slice(tagM[0].length);
  }
  const idM = rem.match(/#([a-zA-Z0-9_\\.-]+)/);
  if (idM) {
    if (el.id !== idM[1].replace(/\\/g, '')) return false;
    rem = rem.replace(idM[0], '');
  }
  for (const cm of rem.matchAll(/\.([a-zA-Z0-9_-]+)/g)) {
    if (!el.classList.contains(cm[1])) return false;
  }
  rem = rem.replace(/\.[a-zA-Z0-9_-]+/g, '');
  for (const am of rem.matchAll(/\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/g)) {
    if (!el.hasAttribute(am[1])) return false;
    if (am[2] !== undefined && el.getAttribute(am[1]) !== am[2]) return false;
  }
  return true;
}

function matchesAny(el, selList) {
  for (const part of String(selList || '').split(',')) {
    if (part.trim() && matchesSingle(el, part.trim())) return true;
  }
  return false;
}

function createMockEnv(opts = {}) {
  const docListeners = new Map();
  const winListeners = new Map();
  const execCalls = [];
  const pendingTimers = new Map();
  const pendingRafs = new Map();
  let timerSeq = 1;
  let rafSeq = 1;
  let activeFocus = null;
  let selectionState = { text: '', isCollapsed: true, anchorNode: null };
  let execCommandHandler = opts.execCommand || null;

  const trackAdd = (map, type, fn, cap = false) => {
    const key = `${type}:${cap ? 1 : 0}`;
    if (!map.has(key)) map.set(key, []);
    const arr = map.get(key);
    if (!arr.includes(fn)) arr.push(fn);
  };
  const trackDel = (map, type, fn, cap = false) => {
    const key = `${type}:${cap ? 1 : 0}`;
    const arr = map.get(key);
    if (!arr) return;
    const idx = arr.indexOf(fn);
    if (idx >= 0) arr.splice(idx, 1);
  };
  const countListeners = (map) => {
    let n = 0;
    for (const arr of map.values()) n += arr.length;
    return n;
  };
  const fireMap = (map, type, ev) => {
    for (const cap of [1, 0]) {
      const list = [...(map.get(`${type}:${cap}`) || [])];
      for (const fn of list) fn(ev);
    }
  };

  function makeEl(tag, init = {}) {
    const attrs = new Map();
    const classes = new Set();
    const elListeners = new Map();
    const children = [];
    let _text = init.text || '';
    const el = {
      nodeType: 1,
      tagName: String(tag || 'div').toUpperCase(),
      parentElement: null,
      parentNode: null,
      children,
      childNodes: children,
      isConnected: false,
      disabled: Boolean(init.disabled),
      value: init.value || '',
      isContentEditable: Boolean(init.isContentEditable),
      offsetWidth: init.width || 0,
      offsetHeight: init.height || 0,
      _rect: init.rect || { left: 0, top: 0, width: init.width || 0, height: init.height || 0 },
      _dispatched: [],
      style: {
        cssText: '',
        setProperty(k, v) { this[k] = String(v); },
        removeProperty(k) { delete this[k]; },
      },
      classList: {
        contains: (c) => classes.has(c),
        add: (...cs) => { cs.forEach((c) => c && classes.add(c)); attrs.set('class', [...classes].join(' ')); },
        remove: (...cs) => { cs.forEach((c) => classes.delete(c)); attrs.set('class', [...classes].join(' ')); },
      },
      get id() { return attrs.get('id') || ''; },
      set id(v) { if (v) attrs.set('id', String(v)); else attrs.delete('id'); },
      get className() { return [...classes].join(' '); },
      set className(v) {
        classes.clear();
        String(v || '').split(/\s+/).filter(Boolean).forEach((c) => classes.add(c));
        if (classes.size) attrs.set('class', [...classes].join(' '));
        else attrs.delete('class');
      },
      get firstElementChild() { return children[0] || null; },
      get textContent() {
        if (children.length && !_text) return children.map((c) => c.textContent).join('');
        return _text;
      },
      set textContent(v) {
        children.length = 0;
        _text = String(v ?? '');
      },
      setAttribute(k, v) {
        const sv = String(v);
        attrs.set(k, sv);
        if (k === 'class') this.className = sv;
        if (k === 'contenteditable' && sv === 'true') this.isContentEditable = true;
      },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      hasAttribute(k) { return attrs.has(k); },
      removeAttribute(k) { attrs.delete(k); },
      appendChild(ch) {
        if (ch.parentElement) ch.parentElement.removeChild(ch);
        ch.parentElement = el;
        ch.parentNode = el;
        children.push(ch);
        const markConn = (n, val) => { n.isConnected = val; for (const c of n.children || []) markConn(c, val); };
        if (el.isConnected) markConn(ch, true);
        return ch;
      },
      removeChild(ch) {
        const idx = children.indexOf(ch);
        if (idx >= 0) children.splice(idx, 1);
        ch.parentElement = null;
        ch.parentNode = null;
        const markConn = (n) => { n.isConnected = false; for (const c of n.children || []) markConn(c); };
        markConn(ch);
        return ch;
      },
      remove() {
        if (el.parentElement) el.parentElement.removeChild(el);
        else el.isConnected = false;
      },
      contains(target) {
        let cur = target;
        while (cur) {
          if (cur === el) return true;
          cur = cur.parentElement;
        }
        return false;
      },
      closest(sel) {
        let cur = el;
        while (cur) {
          if (matchesAny(cur, sel)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      querySelectorAll(sel) {
        const out = [];
        const walk = (n) => {
          for (const c of n.children) {
            if (matchesAny(c, sel)) out.push(c);
            walk(c);
          }
        };
        walk(el);
        return out;
      },
      querySelector(sel) { return el.querySelectorAll(sel)[0] || null; },
      addEventListener(type, fn) {
        if (!elListeners.has(type)) elListeners.set(type, []);
        elListeners.get(type).push(fn);
      },
      removeEventListener(type, fn) {
        const arr = elListeners.get(type);
        if (!arr) return;
        const idx = arr.indexOf(fn);
        if (idx >= 0) arr.splice(idx, 1);
      },
      dispatchEvent(ev) {
        el._dispatched.push(ev);
        const list = [...(elListeners.get(ev.type) || [])];
        for (const fn of list) fn(ev);
        return true;
      },
      click() {
        const ev = { type: 'click', target: el, preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.stopped = true; } };
        el.dispatchEvent(ev);
      },
      focus() { activeFocus = el; el._focused = (el._focused || 0) + 1; },
      select() { el._selected = true; },
      getBoundingClientRect() { return { ...el._rect }; },
    };
    if (init.id) el.id = init.id;
    if (init.className) el.className = init.className;
    if (init.attrs) for (const [k, v] of Object.entries(init.attrs)) el.setAttribute(k, v);
    return el;
  }

  const documentElement = makeEl('html', { attrs: { 'data-ag-cs-lang': opts.docLang || 'zh-CN', 'data-ag-cs-motion': opts.motionLevel || 'ultra' } });
  documentElement.isConnected = true;
  documentElement.clientWidth = opts.innerWidth || 1280;
  documentElement.clientHeight = opts.innerHeight || 800;

  const body = makeEl('body');
  documentElement.appendChild(body);

  const rootEl = makeEl('div', { id: 'root' });
  body.appendChild(rootEl);

  const convView = makeEl('div', { attrs: { 'data-testid': 'conversation-view' } });
  const msgPara = makeEl('p', { text: 'Hello from assistant message' });
  convView.appendChild(msgPara);
  rootEl.appendChild(convView);

  const doc = {
    documentElement,
    body,
    createElement: (tag) => makeEl(tag),
    createElementNS: (_ns, tag) => makeEl(tag),
    getElementById: (id) => documentElement.querySelector(`#${id}`),
    querySelector: (sel) => documentElement.querySelector(sel),
    querySelectorAll: (sel) => documentElement.querySelectorAll(sel),
    addEventListener: (t, fn, cap) => trackAdd(docListeners, t, fn, Boolean(cap)),
    removeEventListener: (t, fn, cap) => trackDel(docListeners, t, fn, Boolean(cap)),
    dispatchDocEvent: (type, ev) => fireMap(docListeners, type, ev),
    getSelection: () => ({
      isCollapsed: selectionState.isCollapsed,
      anchorNode: selectionState.anchorNode,
      toString: () => selectionState.text,
      removeAllRanges() { selectionState.rangesCleared = true; },
      addRange(r) { selectionState.lastRange = r; },
    }),
    createRange: () => ({
      selectNodeContents(n) { this.target = n; },
      collapse(toStart) { this.collapsed = true; this.toStart = toStart; },
    }),
    execCommand(cmd, ui, val) {
      execCalls.push({ cmd, ui, val });
      if (execCommandHandler) return execCommandHandler(cmd, val, activeFocus);
      return false;
    },
  };

  const clipboardWrites = [];
  let clipboardFail = false;
  const nav = {
    language: opts.navLang || 'zh-CN',
    clipboard: {
      async writeText(text) {
        if (clipboardFail) throw new Error('clipboard denied');
        clipboardWrites.push(text);
      },
    },
  };

  const loc = { pathname: opts.pathname !== undefined ? opts.pathname : '/c/cascade-alpha-001' };

  const win = {
    innerWidth: opts.innerWidth || 1280,
    innerHeight: opts.innerHeight || 800,
    navigator: nav,
    location: loc,
    getSelection: doc.getSelection,
    addEventListener: (t, fn, cap) => trackAdd(winListeners, t, fn, Boolean(cap)),
    removeEventListener: (t, fn, cap) => trackDel(winListeners, t, fn, Boolean(cap)),
    dispatchWinEvent: (type, ev = {}) => fireMap(winListeners, type, ev),
    setTimeout: (fn, ms) => {
      const id = timerSeq++;
      const handle = setTimeout(() => {
        pendingTimers.delete(id);
        fn();
      }, ms);
      pendingTimers.set(id, { handle, fn, ms });
      return id;
    },
    clearTimeout: (id) => {
      const rec = pendingTimers.get(id);
      if (rec) {
        clearTimeout(rec.handle);
        pendingTimers.delete(id);
      }
    },
    requestAnimationFrame: (fn) => {
      const id = rafSeq++;
      pendingRafs.set(id, fn);
      return id;
    },
    cancelAnimationFrame: (id) => {
      pendingRafs.delete(id);
    },
  };

  function flushRafs() {
    const entries = [...pendingRafs.entries()];
    pendingRafs.clear();
    for (const [, fn] of entries) fn();
  }

  function makeContextMenuEvent(target, extra = {}) {
    const ev = {
      type: 'contextmenu',
      target,
      clientX: extra.clientX ?? 200,
      clientY: extra.clientY ?? 180,
      shiftKey: Boolean(extra.shiftKey),
      defaultPrevented: false,
      stopped: false,
      preventDefault() { this.defaultPrevented = true; },
      stopImmediatePropagation() { this.stopped = true; },
      stopPropagation() { this.stopped = true; },
    };
    win.dispatchWinEvent('contextmenu', ev);
    return ev;
  }

  return {
    doc,
    win,
    nav,
    loc,
    body,
    rootEl,
    convView,
    msgPara,
    makeEl,
    execCalls,
    clipboardWrites,
    pendingTimers,
    pendingRafs,
    flushRafs,
    makeContextMenuEvent,
    setSelection(text, anchorNode = msgPara) {
      selectionState = { text: String(text || ''), isCollapsed: !text, anchorNode };
    },
    setClipboardFail(v) { clipboardFail = Boolean(v); },
    setExecCommandHandler(fn) { execCommandHandler = fn; },
    getActiveFocus: () => activeFocus,
    getDocListenerCount: () => countListeners(docListeners),
    getWinListenerCount: () => countListeners(winListeners),
  };
}

// ── 本地外置自定义右键菜单（v1.1.0-beta.1 Ch16 四区菜单适配）回归 ──────────────
const CUSTOM_ITEMS = [
  {
    id: 'claude-review',
    command: '/claude-review',
    labels: { 'zh-CN': 'Claude 评审', en: 'Claude review' },
    icon: 'M8 1.8l4.6 2v4.1c0 2.9-2 5.2-4.6 6.1-2.6-.9-4.6-3.2-4.6-6.1V3.8zM5.9 8.1l1.7 1.7 3-3.2',
    passSelection: true,
    children: [
      { id: 'claude-review-single', command: '/claude-review', label: '单次评审' },
      { id: 'claude-review-cross', command: '/cross-review', label: '交叉评审' },
    ],
  },
  {
    id: 'pro-review',
    command: '/pro-review',
    labels: { 'zh-CN': '内置模型评审', en: 'Pro model review' },
    children: [
      { id: 'pro-review-pro', args: 'pro', label: 'Pro 最高档' },
      { id: 'pro-review-flash', args: 'flash', label: 'Flash 均衡档' },
    ],
  },
];

const OPEN_SPEC = { zone: 'conversation', items: [{ id: 'btw', icon: 'btw', label: 'Open side chat', run() {} }], quickActions: [], totalRows: 1, hasShiftFooter: false };

const tick = (n = 3) => new Promise((res) => {
  let i = 0;
  const step = () => { if (++i >= n) return res(); setTimeout(step, 0); };
  setTimeout(step, 0);
});

function makeComposer(env) {
  const box = env.makeEl('div', { attrs: { 'data-testid': 'agent-input-box' } });
  const ed = env.makeEl('div', { attrs: { contenteditable: 'true' }, text: '' });
  const send = env.makeEl('button', { attrs: { 'data-testid': 'input-send-button' } });
  let sends = 0;
  send.addEventListener('click', () => { sends++; });
  box.appendChild(ed);
  box.appendChild(send);
  env.rootEl.appendChild(box);
  const listbox = env.makeEl('div', { attrs: { role: 'listbox' } });
  env.rootEl.appendChild(listbox);
  return { box, ed, send, listbox, getSends: () => sends };
}

test('1. 外置 claude-review：16x16 裸 SVG 图标、二级子菜单展开与 /cross-review 派发', async () => {
  const env = createMockEnv();
  const io = makeComposer(env);
  const ctl = ctxMenuMod.createContextMenuController({ doc: env.doc, win: env.win, nav: env.nav, loc: env.loc, stepDelayMs: 0, customItems: CUSTOM_ITEMS });

  ctl.openAt(220, 180, { selectedText: 'const a = 1;', spec: OPEN_SPEC });

  const row = env.doc.querySelector('.ag-cs-ctx-menu [data-ctx-action="claude-review"]');
  assert.ok(row, '主菜单必须出现外置 claude-review 项');
  assert.equal(row.querySelector('.ag-cs-ctx-lbl').textContent, 'Claude 评审');
  const icon = row.querySelector('svg');
  assert.ok(icon, '外置项必须渲染图标');
  assert.equal(icon.getAttribute('viewBox'), '0 0 16 16', '裸 SVG path 走 16x16 坐标系');
  assert.equal(row.getAttribute('aria-haspopup'), 'menu', '含子项的项必须声明 aria-haspopup');

  row.click();
  const sub = env.doc.querySelector('.ag-cs-ctx-submenu');
  assert.ok(sub, '点击外置项必须展开二级子菜单');
  assert.ok(sub.querySelector('[data-ctx-action="claude-review-single"]'));
  const cross = sub.querySelector('[data-ctx-action="claude-review-cross"]');
  assert.equal(cross.querySelector('.ag-cs-ctx-lbl').textContent, '交叉评审');

  // 原生斜杠菜单提供 /cross-review，验证「先命中斜杠项再追加选区引用」
  const opt = env.makeEl('div', { attrs: { role: 'option' }, text: '/cross-review 交叉评审' });
  opt.addEventListener('click', () => { io.ed.textContent = '[CHIP:/cross-review]'; });
  io.listbox.appendChild(opt);

  cross.click();
  await tick(40);
  assert.equal(io.ed.textContent, '[CHIP:/cross-review]\nconst a = 1;', '必须追加选区引用');
  assert.equal(io.getSends(), 1, '必须提交一次');
  assert.equal(env.doc.querySelector('.ag-cs-ctx-menu'), null, '点击后菜单必须关闭');
  ctl.destroy();
});

test('2. 外置 pro-review：子项省略 command 继承父项 + 参数后缀 args 拼接', async () => {
  const env = createMockEnv();
  const io = makeComposer(env);
  const ctl = ctxMenuMod.createContextMenuController({ doc: env.doc, win: env.win, nav: env.nav, loc: env.loc, stepDelayMs: 0, customItems: CUSTOM_ITEMS });

  ctl.openAt(220, 180, { selectedText: 'review this diff', spec: OPEN_SPEC });
  const row = env.doc.querySelector('.ag-cs-ctx-menu [data-ctx-action="pro-review"]');
  assert.ok(row, '主菜单必须出现 pro-review 项');
  row.click();
  const pro = env.doc.querySelector('.ag-cs-ctx-submenu [data-ctx-action="pro-review-pro"]');
  assert.ok(pro, '参数档位子项必须渲染');
  assert.equal(pro.querySelector('.ag-cs-ctx-lbl').textContent, 'Pro 最高档');

  const opt = env.makeEl('div', { attrs: { role: 'option' }, text: '/pro-review 内置模型评审' });
  opt.addEventListener('click', () => { io.ed.textContent = '[CHIP:/pro-review]'; });
  io.listbox.appendChild(opt);

  pro.click();
  await tick(40);
  assert.equal(io.ed.textContent, '[CHIP:/pro-review] pro\nreview this diff', '参数后缀必须在选区引用之前');
  assert.equal(io.getSends(), 1);
  ctl.destroy();
});

test('3. 边界：selectionOnly 隐藏、passSelection=false 不带选区、非法/冲突 id 过滤、sync 热更新', async () => {
  const env = createMockEnv();
  const io = makeComposer(env);
  const items = [
    { id: 'btw', command: '/btw', label: 'duplicate builtin' },
    { id: 'BAD ID!', command: '/plan', label: 'invalid id' },
    { id: 'no-command', children: [] },
    { id: 'only-sel', command: '/claude-review', label: 'Only selection', selectionOnly: true },
    { id: 'no-sel', command: '/learn', label: 'No selection', passSelection: false },
  ];
  const ctl = ctxMenuMod.createContextMenuController({ doc: env.doc, win: env.win, nav: env.nav, loc: env.loc, stepDelayMs: 0, customItems: items });

  // 无选区：selectionOnly 项隐藏、冲突/非法项被丢弃
  ctl.openAt(200, 160, { selectedText: '', spec: OPEN_SPEC });
  assert.equal(env.doc.querySelectorAll('.ag-cs-ctx-menu [data-ctx-action="only-sel"]').length, 0);
  assert.ok(env.doc.querySelector('.ag-cs-ctx-menu [data-ctx-action="no-sel"]'));
  assert.equal(env.doc.querySelectorAll('.ag-cs-ctx-menu [data-ctx-action="btw"]').length, 1, '不得重复内置 btw');
  assert.equal(env.doc.querySelectorAll('[data-ctx-action="BAD ID!"]').length, 0);
  assert.equal(env.doc.querySelectorAll('.ag-cs-ctx-menu [data-ctx-action="no-command"]').length, 0);
  assert.deepEqual(ctl.getState().customActions, ['only-sel', 'no-sel']);

  // 有选区：selectionOnly 项出现
  ctl.close(true);
  ctl.openAt(200, 160, { selectedText: 'selected text', spec: OPEN_SPEC });
  assert.ok(env.doc.querySelector('.ag-cs-ctx-menu [data-ctx-action="only-sel"]'));

  // passSelection: false -> 只写命令，不追加选区
  env.doc.querySelector('.ag-cs-ctx-menu [data-ctx-action="no-sel"]').click();
  await tick(40);
  assert.equal(io.ed.textContent, '/learn', 'passSelection=false 必须不附带选区');
  assert.equal(io.getSends(), 1);

  // 热更新：sync 注入新列表后菜单立即重绘
  ctl.openAt(200, 160, { selectedText: 'x', spec: OPEN_SPEC });
  ctl.sync({ customItems: [{ id: 'hot-item', command: '/plan', label: 'Hot item' }] });
  const hot = env.doc.querySelector('.ag-cs-ctx-menu [data-ctx-action="hot-item"]');
  assert.ok(hot, '热更新后必须出现新外置项');
  assert.equal(env.doc.querySelectorAll('.ag-cs-ctx-menu [data-ctx-action="no-sel"]').length, 0, '旧外置项必须移除');
  assert.deepEqual(ctl.getState().customActions, ['hot-item']);
  ctl.destroy();
});

test('4. 范围收窄：外置项只出现在普通消息气泡与代码块，其它区域/元素菜单不追加', async () => {
  const env = createMockEnv();
  makeComposer(env);
  const items = [{ id: 'custom-x', command: '/plan', label: '自定义项' }];
  const ctl = ctxMenuMod.createContextMenuController({ doc: env.doc, win: env.win, nav: env.nav, loc: env.loc, stepDelayMs: 0, customItems: items });
  const mkSpec = (zone, kind) => ({
    zone, kind,
    items: [{ id: 'btw', icon: 'btw', label: 'Open side chat', run() {} }],
    quickActions: [], totalRows: 1, hasShiftFooter: false,
  });
  const hasCustom = () => env.doc.querySelectorAll('.ag-cs-ctx-menu [data-ctx-action="custom-x"]').length;

  for (const kind of ['message-bubble', 'code-block']) {
    ctl.openAt(200, 160, { selectedText: 'x', spec: mkSpec('conversation', kind) });
    assert.equal(hasCustom(), 1, `conversation/${kind} 必须出现外置项`);
    ctl.close(true);
  }

  for (const kind of ['image', 'link', 'file-chip', 'diff-chip']) {
    ctl.openAt(200, 160, { selectedText: 'x', spec: mkSpec('conversation', kind) });
    assert.equal(hasCustom(), 0, `conversation/${kind} 不得出现外置项`);
    ctl.close(true);
  }

  for (const zone of ['composer', 'aux']) {
    ctl.openAt(200, 160, { selectedText: 'x', spec: mkSpec(zone, `${zone}-preview`) });
    assert.equal(hasCustom(), 0, `${zone} 区域不得出现外置项`);
    ctl.close(true);
  }

  // 无 zones 模块时的降级 spec（无 kind）仍需保留外置项
  ctl.openAt(200, 160, { selectedText: 'x', spec: OPEN_SPEC });
  assert.equal(hasCustom(), 1, '降级 spec 必须保留外置项');
  ctl.destroy();
});

test('5. 斜杠命令优先 execCommand 写入，并等待发送按钮可用后自动发送', async () => {
  const env = createMockEnv();
  const box = env.makeEl('div', { attrs: { 'data-testid': 'agent-input-box' } });
  const ed = env.makeEl('div', { attrs: { contenteditable: 'true' }, text: '' });
  const send = env.makeEl('button', { attrs: { 'data-testid': 'input-send-button' } });
  send.disabled = true;
  let sends = 0;
  send.addEventListener('click', () => { if (!send.disabled) sends++; });
  box.appendChild(ed);
  box.appendChild(send);
  env.rootEl.appendChild(box);

  // 模拟原生 execCommand('insertText')：写入当前聚焦编辑器并返回 true
  env.setExecCommandHandler((cmd, val, focus) => {
    if (cmd !== 'insertText' || !focus) return false;
    focus.textContent = String(focus.textContent || '') + String(val);
    return true;
  });

  const appended = [];
  const draftDom = {
    readEditorPlainText: (el) => el.textContent || '',
    appendEditorPlainText: (_w, _d, el, txt) => { appended.push(txt); el.textContent = String(el.textContent || '') + txt; return true; },
  };

  const ctl = ctxMenuMod.createContextMenuController({
    doc: env.doc, win: env.win, nav: env.nav, loc: env.loc,
    stepDelayMs: 40, draftDom,
    customItems: [{ id: 'one-shot', command: '/claude-review', label: '单次评审' }],
  });

  ctl.openAt(220, 180, { selectedText: 'review me', spec: OPEN_SPEC });
  const row = env.doc.querySelector('.ag-cs-ctx-menu [data-ctx-action="one-shot"]');
  assert.ok(row, '单次评审外置项必须渲染');
  row.click();

  // 发送按钮在 3 帧后才由 disabled 变为可用（模拟宿主 React 状态刷新延迟）
  setTimeout(() => { send.disabled = false; }, 120);
  await new Promise((r) => setTimeout(r, 600));

  assert.deepEqual(appended, [], '必须优先 execCommand 写入，不得走 appendEditorPlainText');
  assert.ok(String(ed.textContent || '').startsWith('/claude-review'), '命令必须写入输入框');
  assert.equal(sends, 1, '发送按钮可用后必须自动点击发送');
  ctl.destroy();
});

test('6. 会话守卫以编辑器所在会话为准，不因无参 gCid() 指向其它后台会话而误判 session-changed', async () => {
  const mkEnv = () => {
    const env = createMockEnv();
    const box = env.makeEl('div', { attrs: { 'data-testid': 'agent-input-box' } });
    const ed = env.makeEl('div', { attrs: { contenteditable: 'true' }, text: '' });
    const send = env.makeEl('button', { attrs: { 'data-testid': 'input-send-button' } });
    send.disabled = true;
    let sends = 0;
    send.addEventListener('click', () => { if (!send.disabled) sends++; });
    box.appendChild(ed);
    box.appendChild(send);
    env.rootEl.appendChild(box);
    env.setExecCommandHandler((cmd, val, focus) => {
      if (cmd !== 'insertText' || !focus) return false;
      focus.textContent = String(focus.textContent || '') + String(val);
      return true;
    });
    return { env, ed, send, sent: () => sends };
  };

  // 1) 无参 gCid()（bridge.readCascadeId()）指向另一个后台会话时，仍须正常发送
  {
    const { env, send, sent } = mkEnv();
    const ctl = ctxMenuMod.createContextMenuController({
      doc: env.doc, win: env.win, nav: env.nav, loc: env.loc,
      stepDelayMs: 20,
      draftDom: { readEditorPlainText: (el) => el.textContent || '' },
      bridge: { readCascadeId: (el) => (el ? 'cid-active-editor' : 'cid-other-background') },
    });
    setTimeout(() => { send.disabled = false; }, 60);
    const res = await ctl.triggerSlashCommand('/compact');
    assert.equal(res.ok, true, `不得被会话守卫误杀（reason=${res.reason || ''}）`);
    assert.equal(res.submitMethod, 'click-send-button', '必须点击发送按钮');
    assert.equal(sent(), 1, '发送按钮必须被点击一次');
    ctl.destroy();
  }

  // 2) 编辑器真的切到另一个会话时，仍必须中止
  {
    const { env, send, sent } = mkEnv();
    let cid = 'cid-active-editor';
    const ctl = ctxMenuMod.createContextMenuController({
      doc: env.doc, win: env.win, nav: env.nav, loc: env.loc,
      stepDelayMs: 20,
      draftDom: { readEditorPlainText: (el) => el.textContent || '' },
      bridge: { readCascadeId: (el) => (el ? cid : 'cid-other-background') },
    });
    setTimeout(() => { cid = 'cid-switched'; }, 70);
    send.disabled = false;
    const res = await ctl.triggerSlashCommand('/compact');
    assert.equal(res.ok, false, '会话切换后必须中止');
    assert.equal(res.reason, 'session-changed');
    assert.equal(sent(), 0, '中止后不得发送');
    ctl.destroy();
  }
});
