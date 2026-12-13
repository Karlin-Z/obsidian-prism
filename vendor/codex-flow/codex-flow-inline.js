// Obsidian Prism -- Ch27 Contextual Inline Media & Zero-Intrusion Pill Thumbnails (vendor/codex-flow/codex-flow-inline.js)
// Strictly React-safe: never wraps/moves native <p>/<li>/.inline-pill, mounts only after block settles, 0 innerHTML.
(function (root) {
  'use strict';
  const G = root || (typeof globalThis !== 'undefined' ? globalThis : typeof window !== 'undefined' ? window : null);
  if (!G) return;

  const NO_TR = [['translate', 'no'], ['data-no-translate', 'true'], ['data-ag-localization-skip', 'true'], ['data-agy-no-translate', 'true'], ['data-antigravity-zh-skip', '1'], ['data-ag-no-i18n', ''], ['data-agi18n-ignore', 'true'], ['data-ag-owned', '1'], ['data-ag-cf-inline', '1']];
  const USER_EXCL = '[data-testid="user-message-media-scroll"],[data-testid="user-message"],[data-testid="user-message-bubble"]';
  const PILL_SEL = '.inline-pill[data-uri],.inline-pill[title],button.inline-pill,[data-testid="entity-pill"],a[href]';
  const STEP_PILL_SEL = '[data-testid="view-file-step"],[data-testid="tool-call-row"],[data-ag-tool-row="1"],[data-testid="entity-pill"],button.inline-pill,.inline-pill[data-uri],.inline-pill[title],a[href]';
  const COLLAPSIBLE_PROSE_SEL = '[data-testid="worked-for-collapsible"],[data-testid="tool-group-collapsible"],[data-testid="planner-response-text"],[data-testid="agent-response"]';
  const MD_ROOT_SEL = '[data-markdown-root]';
  const PROSE_FALLBACK_SEL = '[data-testid="planner-response-text"],[data-testid="agent-response"]';
  const BLOCK_TAGS = new Set(['P', 'LI', 'BLOCKQUOTE']);
  const IMG_ICON = ['M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z', 'M8.5 10a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Z', 'M21 15l-5-5L5 21'];
  const CHEV_ICON = ['M6 9l6 6 6-6'];
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const AUTO_EXPAND_TURNS = 2;

  const isFn = (v) => typeof v === 'function';
  const isStr = (v) => typeof v === 'string';
  const stopEv = (e) => { e?.preventDefault?.(); e?.stopPropagation?.(); };
  const markOwned = (el) => { if (isFn(el?.setAttribute)) for (let i = 0; i < NO_TR.length; i++) el.setAttribute(NO_TR[i][0], NO_TR[i][1]); return el; };

  function mkSvg(doc, paths, sz = 13) {
    if (!isFn(doc?.createElementNS)) return doc.createElement('span');
    const svg = doc.createElementNS(SVG_NS, 'svg');
    for (const [k, v] of [['width', sz], ['height', sz], ['viewBox', '0 0 24 24'], ['fill', 'none'], ['stroke', 'currentColor'], ['stroke-width', '1.65'], ['stroke-linecap', 'round'], ['stroke-linejoin', 'round'], ['aria-hidden', 'true']]) svg.setAttribute(k, String(v));
    for (let i = 0; i < paths.length; i++) { const p = doc.createElementNS(SVG_NS, 'path'); p.setAttribute('d', paths[i]); svg.appendChild(p); }
    return svg;
  }

  function createCodexFlowInline(opts = {}) {
    const win = opts.win || opts.window || (typeof window !== 'undefined' ? window : G);
    const doc = opts.doc || opts.document || win?.document || (typeof document !== 'undefined' ? document : null);
    const i18n = opts.i18n || G.__agPrismCodexFlowI18n || (typeof module === 'object' && typeof require === 'function' ? require('./codex-flow-i18n.js') : null);
    const galMod = opts.galleryMod || G.__agPrismCodexFlowGallery || (typeof module === 'object' && typeof require === 'function' ? require('./codex-flow-gallery.js') : null);
    const gallery = opts.gallery || null;
    const getLang = isFn(opts.getLang) ? opts.getLang : () => (i18n ? i18n.resolveLang(doc, win, opts.config) : 'en');
    const tr = (k, v) => (i18n ? i18n.t(getLang(), k, v) : k);

    const safeBase = galMod?.safeBasename || ((s) => String(s || '').split(/[\\/]/).pop() || 'image');
    const isLocalImg = galMod?.isLocalImagePath || ((s) => /\.(?:png|jpe?g|webp|gif|bmp|avif|svg)(?:$|[?#])/i.test(String(s || '')));
    const isStaticUrl = galMod?.isDirectStaticUrl || ((s) => /^(?:https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?)?\/static\/artifacts\//i.test(String(s || '').trim()));
    const normPath = galMod?.normalizePathUri || ((s) => String(s || '').trim());
    const canonPath = galMod?.canonPathKey || ((s) => String(s || '').replace(/\\/g, '/'));
    const bareRe = galMod?.BARE_IMG_RE || /(?:[A-Za-z]:[\\/][^\s<>"'|?*:\r\n]+\.(?:png|jpe?g|webp|gif|bmp|avif|svg))/gi;
    const extractMeta = galMod?.extractMetaCandidates || null;

    let dead = false, hoverTimer = 0, hideTimer = 0, hoverPop = null, hoverTarget = null, hoverHost = null, activeHoverPill = null;
    const blockCards = new WeakMap(), mountedCards = new Set(), pillItems = new WeakMap(), settledTurns = new WeakMap();
    const ioImgSrc = new WeakMap(), ioCardMap = new WeakMap(), ioLazyTasks = new WeakMap(), stepStrips = new WeakMap();

    const IO = win?.IntersectionObserver || (typeof IntersectionObserver === 'function' ? IntersectionObserver : null);
    const io = IO ? new IO((entries) => {
      for (let i = 0; i < entries.length; i++) {
        const en = entries[i], card = en?.target;
        if (!card || dead) continue;
        const lazy = ioLazyTasks.get(card);
        if (lazy) {
          if (en.isIntersecting) { ioLazyTasks.delete(card); try { io.unobserve(card); } catch {} lazy(); }
          continue;
        }
        const imgs = card.querySelectorAll?.('img') || [];
        for (let j = 0; j < imgs.length; j++) {
          const im = imgs[j];
          if (en.isIntersecting) {
            const saved = ioImgSrc.get(im);
            if (saved && im.getAttribute?.('src') !== saved) { im.setAttribute?.('src', saved); im.src = saved; }
            im.removeAttribute?.('data-ag-cf-blob');
          } else {
            const cur = im.getAttribute?.('src') || im.src || '';
            if (cur && (cur.startsWith('blob:') || cur.startsWith('http://127.0.0.1'))) {
              ioImgSrc.set(im, cur);
              if (cur.startsWith('blob:')) im.setAttribute?.('data-ag-cf-blob', cur);
              im.removeAttribute?.('src');
            }
          }
        }
      }
    }, { rootMargin: '800px 0px' }) : null;

    const mk = (tag, cls, txt) => {
      const el = doc.createElement(tag);
      if (cls) el.className = cls;
      if (txt != null) el.textContent = String(txt);
      return el;
    };

    function getTurnCid(turnEl) {
      let cid = '';
      try { cid = String(win?.__agPrismHostLsBridge?.readTurnMeta?.(turnEl)?.cascadeId || '').trim(); } catch {}
      if (!cid) try { cid = String(win?.__agPrismHostLsBridge?.readCascadeId?.() || '').trim(); } catch {}
      if (!cid) try { cid = String(doc?.querySelector?.('[data-cascade-id]')?.getAttribute?.('data-cascade-id') || '').trim(); } catch {}
      return cid;
    }

    function getWsRoot(turnEl) {
      if (isFn(gallery?.resolveFallbackWsRoot)) return gallery.resolveFallbackWsRoot(turnEl);
      let ws = '';
      try { ws = String(win?.__agPrismHostLsBridge?.readTurnMeta?.(turnEl)?.workspaceRoot || '').trim(); } catch {}
      if (!ws) ws = String(doc?.documentElement?.getAttribute?.('data-workspace-root') || '').trim();
      if (!ws) try { ws = String(win?.__agPrismOmni?.getState?.()?.workspaceRoot || '').trim(); } catch {}
      return ws;
    }

    function makeItem(rawPath, wsRoot, sourceEl, cid) {
      const s = String(rawPath || '').trim();
      if (isStaticUrl(s)) {
        return { kind: 'direct', canonKey: 'src:' + s.slice(0, 96) + ':' + s.length, directUrl: s, displayName: safeBase(s), isSvg: /\.svg(?:$|[?#])/i.test(s), sourceEl };
      }
      if (!isLocalImg(rawPath)) return null;
      const p = normPath(rawPath);
      const ck = 'p:' + canonPath(p);
      return { kind: 'path', path: p, canonKey: ck, workspaceRoot: wsRoot || '', cascadeId: cid || '', displayName: safeBase(p), isSvg: /\.svg(?:$|[?#])/i.test(p), sourceEl };
    }

    function isLinkImageHref(href) {
      return /^(?:file|vscode-file|antigravity-ide):/i.test(href) || (isStaticUrl(href) && /\.(?:png|jpe?g|webp|gif|bmp|avif|svg)(?:$|[?#])/i.test(href));
    }

    function isPillNode(el) {
      if (!el) return false;
      if (el.tagName === 'A') return isLinkImageHref(String(el.getAttribute?.('href') || ''));
      if (el.getAttribute?.('data-testid') === 'entity-pill') return true;
      const cls = String(el.className || '');
      return /\binline-pill\b/.test(cls) && (el.tagName === 'BUTTON' || el.hasAttribute?.('data-uri') || el.hasAttribute?.('title'));
    }

    function extractNodeItems(el, turnCid, wsRoot, bridge) {
      const out = [];
      let stepCid = turnCid;
      if (isFn(bridge?.readStepMeta)) {
        let meta = null;
        try { meta = bridge.readStepMeta(el); } catch {}
        if (isStr(meta?.cascadeId) && meta.cascadeId) stepCid = meta.cascadeId;
        const mWs = isStr(meta?.workspaceRoot) ? meta.workspaceRoot : wsRoot;
        if (meta) {
          if (isFn(extractMeta)) {
            for (const c of extractMeta(meta)) {
              if (c.kind === 'path') {
                const it = makeItem(c.path, c.workspaceRoot || mWs, el, c.cascadeId || stepCid);
                if (it) out.push(it);
              } else if (c.kind === 'inline') {
                out.push({ kind: 'inline', canonKey: 'inl:' + c.data.slice(0, 32) + ':' + c.data.length, mimeType: c.mimeType, data: c.data, displayName: safeBase(c.name), isSvg: /svg/i.test(c.mimeType), sourceEl: el });
              }
            }
          } else {
            for (const k of ['absolutePathUri', 'uri', 'filePath', 'path']) { const it = makeItem(meta[k], mWs, el, stepCid); if (it) out.push(it); }
            if (Array.isArray(meta.uris)) for (const u of meta.uris) { const it = makeItem(u, mWs, el, stepCid); if (it) out.push(it); }
          }
        }
      }
      const raw = el.getAttribute?.('data-uri') || el.getAttribute?.('data-path') || el.getAttribute?.('href') || el.getAttribute?.('title') || '';
      const rawIt = makeItem(raw, wsRoot, el, stepCid);
      if (rawIt) out.push(rawIt);
      return { items: out, stepCid };
    }

    function scanElImages(rootEl, turnEl, turnCid, wsRoot, eager = true, nodeItemsMap = null, candPush = null) {
      const out = [], seen = new Set();
      const push = (it) => { if (it && !seen.has(it.canonKey)) { seen.add(it.canonKey); out.push(it); if (candPush) candPush(it); } };
      const bridge = win?.__agPrismHostLsBridge;
      const nodes = rootEl.querySelectorAll?.(PILL_SEL) || [];
      for (let i = 0; i < nodes.length; i++) {
        const el = nodes[i];
        if (!el || el.closest?.('[data-ag-owned="1"]') || el.closest?.(USER_EXCL)) continue;
        if (el.tagName === 'A' && !isLinkImageHref(String(el.getAttribute?.('href') || ''))) continue;
        const cached = nodeItemsMap?.get(el);
        const res = cached || extractNodeItems(el, turnCid, wsRoot, bridge);
        for (let j = 0; j < res.items.length; j++) push(res.items[j]);
        if (res.items.length && !cached) bindPillMiniAndHover(el, res.items[res.items.length - 1], res.stepCid, eager);
      }
      const txt = String(rootEl.textContent || '');
      if (txt && txt.length <= 16000 && /\.(?:png|jpe?g|webp|gif|bmp|avif|svg)\b/i.test(txt)) {
        bareRe.lastIndex = 0;
        let m;
        while ((m = bareRe.exec(txt)) !== null) push(makeItem(m[0], wsRoot, rootEl, turnCid));
      }
      return out;
    }

    function clearHoverTimers() {
      if (hoverTimer) { clearTimeout(hoverTimer); hoverTimer = 0; }
      if (hideTimer) { clearTimeout(hideTimer); hideTimer = 0; }
    }

    function hideHoverPopover() {
      if (hoverPop) { try { hoverPop.remove(); } catch {} hoverPop = null; }
      hoverTarget = null;
    }

    function scheduleHidePopover() {
      if (hideTimer) clearTimeout(hideTimer);
      hideTimer = setTimeout(() => { hideTimer = 0; hideHoverPopover(); }, 120);
    }

    function showHoverPopover(pillEl, item) {
      if (dead || !doc || !gallery) return;
      const src = item?.thumbUrl || item?.fullUrl || '';
      if (!src) return;
      hideHoverPopover();
      const portal = isFn(gallery.ensurePortal) ? gallery.ensurePortal() : doc.body;
      if (!portal) return;
      const pop = markOwned(mk('div', 'ag-cf-hover-pop'));
      const im = mk('img', '');
      im.src = src; im.alt = item.displayName || 'image';
      gallery?.bindNode?.(im, item);
      const foot = mk('div', 'ag-cf-hover-foot');
      foot.appendChild(mk('span', '', item.displayName || 'image'));
      foot.appendChild(mk('span', '', tr('viewFull') + ' \u2197'));
      pop.appendChild(im); pop.appendChild(foot);
      const r = pillEl.getBoundingClientRect?.() || { left: 24, top: 80, bottom: 100 };
      const vw = Number(win?.innerWidth || 1280), vh = Number(win?.innerHeight || 800);
      const left = Math.max(12, Math.min(vw - 396, Math.round(r.left || 24)));
      const placeAbove = (r.top || 80) > 260 && (vh - (r.bottom || 100)) < 260;
      pop.style.left = left + 'px';
      if (placeAbove) pop.style.bottom = Math.max(12, vh - (r.top || 80) + 8) + 'px';
      else pop.style.top = Math.min(vh - 260, Math.round((r.bottom || 100) + 8)) + 'px';
      pop.addEventListener('mouseenter', () => { if (hideTimer) { clearTimeout(hideTimer); hideTimer = 0; } });
      pop.addEventListener('mouseleave', scheduleHidePopover);
      pop.addEventListener('click', (ev) => { stopEv(ev); hideHoverPopover(); gallery.openLightbox([item], 0); });
      portal.appendChild(pop);
      hoverPop = pop; hoverTarget = pillEl;
    }

    function findTrackedPill(startEl) {
      for (let cur = startEl; cur && cur !== hoverHost && cur !== doc?.documentElement; cur = cur.parentElement || cur.parentNode) {
        if (pillItems.has(cur)) return cur;
      }
      return null;
    }

    function onDelegatedOver(ev) {
      if (dead) return;
      const pillEl = findTrackedPill(ev?.target);
      if (!pillEl || pillEl === activeHoverPill) return;
      activeHoverPill = pillEl;
      if (hideTimer) { clearTimeout(hideTimer); hideTimer = 0; }
      if (hoverTimer) clearTimeout(hoverTimer);
      const entry = pillItems.get(pillEl);
      if (!entry?.item) return;
      hoverTimer = setTimeout(async () => {
        hoverTimer = 0;
        if (dead || !gallery || activeHoverPill !== pillEl) return;
        const cur = pillItems.get(pillEl);
        if (!cur?.item) return;
        await gallery.hydrateItem(cur.item, cur.item.cascadeId || cur.cid);
        if (!dead && activeHoverPill === pillEl && !cur.item.failed && (cur.item.thumbUrl || cur.item.fullUrl)) showHoverPopover(pillEl, cur.item);
      }, 160);
    }

    function onDelegatedOut(ev) {
      const pillEl = findTrackedPill(ev?.target);
      if (!pillEl) return;
      if (ev?.relatedTarget && pillEl.contains?.(ev.relatedTarget)) return;
      if (activeHoverPill === pillEl) activeHoverPill = null;
      if (hoverTimer) { clearTimeout(hoverTimer); hoverTimer = 0; }
      if (hoverTarget === pillEl) scheduleHidePopover();
    }

    function detachHoverDelegation() {
      if (hoverHost) {
        try { hoverHost.removeEventListener?.('mouseover', onDelegatedOver); } catch {}
        try { hoverHost.removeEventListener?.('mouseout', onDelegatedOut); } catch {}
      }
      hoverHost = null;
      activeHoverPill = null;
    }

    function ensureHoverDelegation() {
      if (dead || !doc) return;
      const targetHost = doc.querySelector?.('[data-testid="conversation-view"]') || doc.body || null;
      if (!targetHost || targetHost === hoverHost) return;
      detachHoverDelegation();
      hoverHost = targetHost;
      try { hoverHost.addEventListener?.('mouseover', onDelegatedOver); } catch {}
      try { hoverHost.addEventListener?.('mouseout', onDelegatedOut); } catch {}
    }

    function bindPillMiniAndHover(pillEl, item, cid, eager = true) {
      if (!pillEl || pillEl.closest?.(USER_EXCL)) return;
      ensureHoverDelegation();
      pillItems.set(pillEl, { item, cid });
      if ((eager || item.hydrated) && isFn(gallery?.hydrateItem)) {
        gallery.hydrateItem(item, cid).then(() => {
          if (dead || item.failed || pillEl.isConnected === false) return;
          const u = item.thumbUrl || item.fullUrl || '';
          if (u && !/["'()\r\n]/.test(u)) {
            pillEl.setAttribute?.('data-ag-cf-mini', '1');
            try { pillEl.style?.setProperty?.('--ag-cf-mini-thumb', `url("${u}")`); } catch {}
          }
        });
      }
    }

    function collectMarkdownBlocks(turnEl) {
      const roots = [];
      const mdRoots = turnEl.querySelectorAll?.(MD_ROOT_SEL) || [];
      if (mdRoots.length) for (let i = 0; i < mdRoots.length; i++) roots.push(mdRoots[i]);
      else {
        const fb = turnEl.querySelectorAll?.(PROSE_FALLBACK_SEL) || [];
        for (let i = 0; i < fb.length; i++) roots.push(fb[i]);
      }
      const blocks = [], seen = new Set();
      for (let r = 0; r < roots.length; r++) {
        const rootNode = roots[r];
        if (!rootNode || rootNode.closest?.(USER_EXCL)) continue;
        const walk = (node) => {
          const kids = node.children || [];
          for (let i = 0; i < kids.length; i++) {
            const ch = kids[i];
            if (!ch || ch.getAttribute?.('data-ag-owned') === '1' || ch.closest?.(USER_EXCL)) continue;
            const tag = String(ch.tagName || '').toUpperCase();
            if (BLOCK_TAGS.has(tag)) { if (!seen.has(ch)) { seen.add(ch); blocks.push(ch); } continue; }
            if (tag === 'UL' || tag === 'OL' || tag === 'DIV') walk(ch);
          }
        };
        walk(rootNode);
      }
      return blocks;
    }

    function mountCardForBlock(block, card) {
      const tag = String(block.tagName || '').toUpperCase();
      if (tag === 'LI') {
        if (card.parentElement !== block) block.appendChild(card);
        return;
      }
      const parent = block.parentNode;
      if (!parent) return;
      if (card.parentNode !== parent || block.nextSibling !== card) parent.insertBefore(card, block.nextSibling);
    }

    function renderInlineCard(block, state, cid) {
      if (dead || !doc || !block || block.isConnected === false) return;
      const items = state.items;
      if (!items.length) return;
      let card = state.card;
      if (!card || card.isConnected === false) {
        card = markOwned(mk('div', 'ag-cf-inline-card'));
        state.card = card;
        mountedCards.add(card);
        if (io && !ioCardMap.has(card)) { ioCardMap.set(card, true); try { io.observe(card); } catch {} }
      }
      mountCardForBlock(block, card);
      while (card.firstChild) card.removeChild(card.firstChild);

      const alive = items.filter((it) => !it.failed);
      if (!alive.length && items.every((it) => it.hydrated)) { card.hidden = true; return; }
      card.hidden = false;

      if (!state.expanded) {
        const colBtn = mk('button', 'ag-cf-inline-collapsed');
        colBtn.type = 'button';
        colBtn.appendChild(mkSvg(doc, IMG_ICON, 13));
        const label = alive.length === 1 ? `${alive[0].displayName} · ${tr('inlineExpand')}` : `${tr('inlineCount', { n: alive.length })} · ${tr('inlineExpand')}`;
        colBtn.appendChild(mk('span', '', label));
        colBtn.appendChild(mkSvg(doc, CHEV_ICON, 13));
        colBtn.addEventListener('click', (ev) => { stopEv(ev); state.expanded = true; state.userTouched = true; renderInlineCard(block, state, cid); });
        card.appendChild(colBtn);
        return;
      }

      const syncEmpty = () => {
        const left = items.filter((it) => !it.failed);
        if (!left.length && items.every((it) => it.hydrated)) card.hidden = true;
      };
      const openItem = (targetItem) => {
        Promise.all(items.map((it) => gallery.hydrateItem(it, it.cascadeId || cid))).then(() => {
          if (dead) return;
          const valid = items.filter((it) => !it.failed && (it.fullUrl || it.thumbUrl));
          if (valid.length) gallery.openLightbox(valid, Math.max(0, valid.indexOf(targetItem)));
        });
      };

      const attachRecoveryError = (im, item, btn, onDrop) => {
        im.addEventListener?.('error', () => {
          if (!im.getAttribute?.('src')) return;
          if (!item._errRetried && isFn(gallery?.rehydrateItem) && (item.kind === 'path' || item.kind === 'direct')) {
            item._errRetried = true;
            gallery.rehydrateItem(item, item.cascadeId || cid).then(() => {
              if (dead || btn.isConnected === false) return;
              const ns = item.thumbUrl || item.fullUrl;
              if (!item.failed && ns) {
                im.setAttribute?.('src', ns); im.src = ns; ioImgSrc.set(im, ns);
                im.removeAttribute?.('data-ag-cf-blob');
                gallery?.bindNode?.(im, item); gallery?.bindNode?.(btn, item);
                return;
              }
              onDrop();
            });
            return;
          }
          onDrop();
        });
      };

      const renderSlot = (item, hostBtn, capFn) => {
        const mount = () => {
          while (hostBtn.firstChild) hostBtn.removeChild(hostBtn.firstChild);
          if (item.failed || !(item.thumbUrl || item.fullUrl)) { try { hostBtn.remove(); } catch {} item.failed = true; syncEmpty(); return; }
          const im = mk('img', '');
          const src = item.thumbUrl || item.fullUrl;
          im.setAttribute?.('src', src); im.src = src; im.alt = item.displayName || 'image'; im.setAttribute('decoding', 'async');
          ioImgSrc.set(im, src);
          gallery?.bindNode?.(im, item);
          gallery?.bindNode?.(hostBtn, item);
          im.addEventListener?.('load', () => {
            if (im.naturalWidth && im.naturalHeight && hostBtn.style && !hostBtn.classList?.contains?.('is-hero')) {
              if (items.length === 1) hostBtn.style.aspectRatio = `${im.naturalWidth} / ${im.naturalHeight}`;
            }
          });
          attachRecoveryError(im, item, hostBtn, () => { item.failed = true; if (item._errRetried) gallery?.markFailed?.(item, item.cascadeId || cid); try { hostBtn.remove(); } catch {} syncEmpty(); });
          hostBtn.appendChild(im);
          capFn(hostBtn);
          syncEmpty();
        };
        if (item.hydrated) mount();
        else if (isFn(gallery?.hydrateItem)) gallery.hydrateItem(item, item.cascadeId || cid).then(() => { if (!dead && hostBtn.isConnected !== false) mount(); });
      };

      if (alive.length === 1) {
        const it = alive[0];
        const btn = mk('button', 'ag-cf-inline-single');
        btn.type = 'button'; btn.title = it.displayName || 'image';
        btn.style.aspectRatio = '16 / 9';
        btn.addEventListener('click', (ev) => { stopEv(ev); openItem(it); });
        renderSlot(it, btn, () => {});
        card.appendChild(btn);
        return;
      }

      const showN = Math.min(4, alive.length);
      const gridCls = showN === 2 ? 'is-2' : showN === 3 ? 'is-3' : 'is-4';
      const grid = mk('div', `ag-cf-inline-grid ${gridCls}`);
      for (let i = 0; i < showN; i++) {
        const it = alive[i];
        const cell = mk('button', 'ag-cf-inline-cell' + (showN === 3 && i === 0 ? ' is-hero' : ''));
        cell.type = 'button'; cell.title = it.displayName || 'image';
        cell.addEventListener('click', (ev) => { stopEv(ev); openItem(it); });
        const rem = i === 3 ? alive.length - 4 : 0;
        renderSlot(it, cell, (c) => {
          if (rem > 0) c.appendChild(mk('span', 'ag-cf-inline-more', '+' + rem));
        });
        grid.appendChild(cell);
      }
      card.appendChild(grid);
    }

    function syncStepMiniThumbs(turnEl, cid, wsRoot, eager = true, nodeItemsMap = null, candPush = null) {
      const steps = turnEl.querySelectorAll?.('[data-testid="view-file-step"],[data-step-index]') || [];
      for (let i = 0; i < steps.length; i++) {
        const step = steps[i];
        if (!step || step.closest?.('[data-ag-owned="1"]') || step.closest?.(USER_EXCL)) continue;
        if (step.querySelector?.(MD_ROOT_SEL) || step.querySelector?.(PROSE_FALLBACK_SEL)) continue;
        const found = scanElImages(step, turnEl, cid, wsRoot, eager, nodeItemsMap, candPush);
        const prev = stepStrips.get(step);
        if (!found.length) {
          if (prev?.strip) { try { prev.strip.remove(); } catch {} mountedCards.delete(prev.strip); stepStrips.delete(step); }
          continue;
        }
        const sig = found.map((c) => c.canonKey).join('|');
        if (prev && prev.sig === sig && prev.strip?.isConnected !== false) continue;
        const strip = prev?.strip && prev.strip.isConnected !== false ? prev.strip : markOwned(mk('div', 'ag-cf-step-thumbs'));
        strip.setAttribute('data-ag-cf-step-thumbs', '1');
        if (strip.parentElement !== step) step.appendChild(strip);
        mountedCards.add(strip);
        stepStrips.set(step, { strip, sig });
        while (strip.firstChild) strip.removeChild(strip.firstChild);
        const syncStripVis = () => {
          strip.hidden = Boolean(found.every((it) => it.hydrated) && !found.some((it) => !it.failed && (it.thumbUrl || it.fullUrl)));
        };
        const lazyItems = [];
        for (let k = 0; k < found.length && k < 6; k++) {
          const item = found[k], btn = mk('button', 'ag-cf-step-thumb');
          btn.type = 'button'; btn.title = item.displayName || 'image';
          ensureHoverDelegation();
          pillItems.set(btn, { item, cid: item.cascadeId || cid });
          btn.addEventListener('click', (ev) => {
            stopEv(ev);
            Promise.all(found.map((it) => gallery.hydrateItem(it, it.cascadeId || cid))).then(() => {
              if (dead) return;
              const valid = found.filter((it) => !it.failed && (it.fullUrl || it.thumbUrl));
              if (valid.length) gallery.openLightbox(valid, Math.max(0, valid.indexOf(item)));
            });
          });
          const mountStepImg = () => {
            while (btn.firstChild) btn.removeChild(btn.firstChild);
            if (item.failed || !(item.thumbUrl || item.fullUrl)) { try { btn.remove(); } catch {} syncStripVis(); return; }
            const im = mk('img', '');
            const src = item.thumbUrl || item.fullUrl;
            im.setAttribute?.('src', src); im.src = src; im.alt = item.displayName || 'image'; im.setAttribute('decoding', 'async');
            gallery?.bindNode?.(im, item);
            gallery?.bindNode?.(btn, item);
            im.addEventListener?.('error', () => {
              if (!im.getAttribute?.('src')) return;
              if (!item._errRetried && isFn(gallery?.rehydrateItem) && (item.kind === 'path' || item.kind === 'direct')) {
                item._errRetried = true;
                gallery.rehydrateItem(item, item.cascadeId || cid).then(() => {
                  if (dead || btn.isConnected === false) return;
                  const ns = item.thumbUrl || item.fullUrl;
                  if (!item.failed && ns) {
                    im.setAttribute?.('src', ns); im.src = ns;
                    gallery?.bindNode?.(im, item); gallery?.bindNode?.(btn, item);
                    return;
                  }
                  item.failed = true; gallery?.markFailed?.(item, item.cascadeId || cid); try { btn.remove(); } catch {} syncStripVis();
                });
                return;
              }
              item.failed = true; if (item._errRetried) gallery?.markFailed?.(item, item.cascadeId || cid); try { btn.remove(); } catch {} syncStripVis();
            });
            btn.appendChild(im);
            syncStripVis();
          };
          if (item.hydrated) mountStepImg();
          else if (eager) gallery?.hydrateItem?.(item, item.cascadeId || cid)?.then(() => { if (!dead && btn.isConnected !== false) mountStepImg(); });
          else lazyItems.push({ item, btn, mount: mountStepImg });
          strip.appendChild(btn);
        }
        if (lazyItems.length && io) {
          ioLazyTasks.set(strip, () => {
            for (let m = 0; m < lazyItems.length; m++) {
              const li = lazyItems[m];
              if (!li.item.hydrated && !dead) gallery?.hydrateItem?.(li.item, li.item.cascadeId || cid)?.then(() => { if (!dead && li.btn.isConnected !== false) li.mount(); });
            }
          });
          try { io.observe(strip); } catch {}
        }
        if (!eager) syncStripVis();
      }
    }

    function resolveActiveTurn(turns, opts) {
      if (opts && 'activeTurnEl' in opts) return opts.activeTurnEl || null;
      const run = doc?.querySelector?.('[data-testid="status-loading-spinner"],[data-ag-turn-running="1"]');
      if (!run) return null;
      const set = new Set(turns);
      for (let c = run; c; c = c.parentElement || c.parentNode) if (set.has(c)) return c;
      return null;
    }

    function collectDirectImgs(turnEl, pushCand) {
      const imgs = turnEl.querySelectorAll?.('img') || [];
      for (let i = 0; i < imgs.length; i++) {
        const img = imgs[i];
        if (!img || img.closest?.('[data-ag-owned="1"]') || img.closest?.('.ag-cf-gallery') || img.closest?.(USER_EXCL)) continue;
        const src = String(img.getAttribute?.('src') || img.src || '').trim(), isStatic = isStaticUrl(src);
        if (!src || (!isStatic && !src.startsWith('data:image/') && !src.startsWith('blob:') && !src.startsWith('http://127.0.0.1'))) continue;
        let inTarget = isStatic;
        for (let cur = img.parentElement, d = 0; !inTarget && cur && cur !== turnEl && d < 10; cur = cur.parentElement, d++) {
          const tid = String(cur.getAttribute?.('data-testid') || '').toLowerCase();
          if (/generate|media|browser|subagent|screenshot|view-file/.test(tid)) inTarget = true;
        }
        if (inTarget) {
          pushCand({ kind: 'direct', canonKey: 'src:' + src.slice(0, 96) + ':' + src.length, directUrl: src, displayName: safeBase(img.getAttribute?.('alt') || (isStatic ? src : 'screenshot.png')), isSvg: /^data:image\/svg/i.test(src) || /\.svg(?:$|[?#])/i.test(src), sourceEl: img });
        }
      }
    }

    const turnCacheKey = (turnEl, langKey, eager) => langKey + ':' + (eager ? 1 : 0) + ':' + (turnEl.children?.length || 0) + ':' + (turnEl.getElementsByTagName?.('a')?.length || 0) + ':' + (turnEl.getElementsByTagName?.('button')?.length || 0);

    function syncTurns(turns, opts = {}) {
      const excludeMap = new Map();
      const preScannedMap = opts?.preScannedMap instanceof Map ? opts.preScannedMap : new Map();
      excludeMap.preScannedMap = preScannedMap;
      if (dead || !Array.isArray(turns)) return excludeMap;
      ensureHoverDelegation();
      const langKey = String(getLang() || 'en');
      const activeTurn = resolveActiveTurn(turns, opts);
      const dirtyTurns = opts?.dirtyTurns || null;
      const bridge = win?.__agPrismHostLsBridge;
      for (let t = 0; t < turns.length; t++) {
        const turnEl = turns[t], fromEnd = turns.length - 1 - t, eager = fromEnd < AUTO_EXPAND_TURNS;
        if (!turnEl || turnEl.closest?.(USER_EXCL)) continue;
        const isStreaming = Boolean(turnEl === activeTurn || turnEl.getAttribute?.('data-ag-turn-running') === '1');
        const isDirty = Boolean(dirtyTurns && dirtyTurns.has(turnEl));
        const sKey = turnCacheKey(turnEl, langKey, eager);
        const settled = settledTurns.get(turnEl);
        if (!isStreaming && !isDirty && settled && settled.key === sKey) {
          excludeMap.set(turnEl, settled.excludeSet);
          if (settled.preScanned) preScannedMap.set(turnEl, settled.preScanned);
          continue;
        }
        if (isStreaming) settledTurns.delete(turnEl);
        const cid = getTurnCid(turnEl), wsRoot = getWsRoot(turnEl), turnSeen = new Set();
        const turnCandidates = [], candSeen = new Set(), nodeItemsMap = new Map();
        const pushCand = (it) => { if (it && it.canonKey && !candSeen.has(it.canonKey)) { candSeen.add(it.canonKey); turnCandidates.push(it); } };
        excludeMap.set(turnEl, turnSeen);

        // Single-pass extraction for step rows, pills, and links (shared with gallery via preScannedMap)
        const stepAndPillNodes = turnEl.querySelectorAll?.(STEP_PILL_SEL) || [];
        for (let i = 0; i < stepAndPillNodes.length; i++) {
          const el = stepAndPillNodes[i];
          if (!el || el.closest?.('[data-ag-owned="1"]') || el.closest?.('.ag-cf-gallery') || el.closest?.(USER_EXCL)) continue;
          if (el.tagName === 'A' && !isLinkImageHref(String(el.getAttribute?.('href') || ''))) continue;
          const res = extractNodeItems(el, cid, wsRoot, bridge);
          nodeItemsMap.set(el, res);
          for (let j = 0; j < res.items.length; j++) pushCand(res.items[j]);
          if (res.items.length && isPillNode(el)) bindPillMiniAndHover(el, res.items[res.items.length - 1], res.stepCid, eager);
        }

        const blocks = collectMarkdownBlocks(turnEl);
        const coveredProse = new Set();
        for (let b = 0; b < blocks.length; b++) {
          const blk = blocks[b], isLiveTail = isStreaming && b === blocks.length - 1;
          const found = scanElImages(blk, turnEl, cid, wsRoot, eager, nodeItemsMap, pushCand);
          const pr = blk.closest?.(PROSE_FALLBACK_SEL);
          if (pr) coveredProse.add(pr);
          if (isLiveTail) continue; // Active typing tail: rely on 0-intrusion pill mini-thumb + popover until settled
          const uniqueForBlock = [];
          for (let j = 0; j < found.length; j++) {
            const it = found[j];
            if (!turnSeen.has(it.canonKey)) { turnSeen.add(it.canonKey); uniqueForBlock.push(it); }
          }
          const prev = blockCards.get(blk);
          if (!uniqueForBlock.length) {
            if (prev?.card) { try { prev.card.remove(); } catch {} mountedCards.delete(prev.card); blockCards.delete(blk); }
            continue;
          }
          const sig = langKey + '::' + uniqueForBlock.map((c) => c.canonKey).join('|');
          const defExp = fromEnd < AUTO_EXPAND_TURNS;
          if (prev && prev.sig === sig && prev.card?.isConnected !== false) {
            if (!prev.userTouched && prev.expanded !== defExp) { prev.expanded = defExp; renderInlineCard(blk, prev, cid); }
            continue;
          }
          const next = { card: prev?.card || null, sig, items: uniqueForBlock, expanded: prev?.userTouched ? prev.expanded : defExp, userTouched: Boolean(prev?.userTouched) };
          blockCards.set(blk, next);
          renderInlineCard(blk, next, cid);
        }
        const extraProse = turnEl.querySelectorAll?.(COLLAPSIBLE_PROSE_SEL) || [];
        for (let i = 0; i < extraProse.length; i++) {
          const box = extraProse[i];
          if (!box || coveredProse.has(box) || box.closest?.('[data-ag-owned="1"]') || box.closest?.('.ag-cf-gallery') || box.closest?.(USER_EXCL)) continue;
          const txt = String(box.textContent || '');
          if (!txt || txt.length > 32000 || !/\.(?:png|jpe?g|webp|gif|bmp|avif|svg)\b/i.test(txt)) continue;
          bareRe.lastIndex = 0;
          let m;
          while ((m = bareRe.exec(txt)) !== null) pushCand(makeItem(m[0], wsRoot, box, cid));
        }
        collectDirectImgs(turnEl, pushCand);
        syncStepMiniThumbs(turnEl, cid, wsRoot, eager, nodeItemsMap, pushCand);
        preScannedMap.set(turnEl, turnCandidates);
        if (!isStreaming) settledTurns.set(turnEl, { key: turnCacheKey(turnEl, langKey, eager), excludeSet: turnSeen, preScanned: turnCandidates });
      }
      return excludeMap;
    }

    function destroy() {
      if (dead) return;
      dead = true;
      clearHoverTimers(); hideHoverPopover(); detachHoverDelegation();
      if (io) { try { io.disconnect(); } catch {} }
      try {
        doc?.querySelectorAll?.('[data-ag-cf-mini="1"]')?.forEach?.((el) => {
          el.removeAttribute?.('data-ag-cf-mini');
          try { el.style?.removeProperty?.('--ag-cf-mini-thumb'); } catch {}
        });
      } catch {}
      for (const c of mountedCards) try { c.remove(); } catch {}
      mountedCards.clear();
      try { doc?.querySelectorAll?.('[data-ag-cf-inline="1"],.ag-cf-hover-pop')?.forEach?.((n) => n.remove()); } catch {}
    }

    return {
      syncTurns, destroy,
      getStats: () => ({ mountedCards: mountedCards.size, hoverOpen: Boolean(hoverPop) }),
    };
  }

  const api = { createCodexFlowInline };
  G.__agPrismCodexFlowInline = api;
  if (typeof window !== 'undefined' && window && window !== G) window.__agPrismCodexFlowInline = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : typeof window !== 'undefined' ? window : this);
