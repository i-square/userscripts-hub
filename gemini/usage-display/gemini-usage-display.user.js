// ==UserScript==
// @name         Gemini 实时用量与模型记忆
// @namespace    https://github.com/i-square/userscripts-hub
// @version      0.1.0
// @author       https://github.com/i-square
// @description  在 Gemini 网页显示 5h/7d 实时用量进度条，支持模型与思考等级记忆切换、多通道自动降级取数与手动刷新
// @license      MIT
// @updateURL    https://raw.githubusercontent.com/i-square/userscripts-hub/main/gemini/usage-display/gemini-usage-display.user.js
// @downloadURL  https://raw.githubusercontent.com/i-square/userscripts-hub/main/gemini/usage-display/gemini-usage-display.user.js
// @match        https://gemini.google.com/*
// @run-at       document-idle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addValueChangeListener
// @grant        GM_removeValueChangeListener
// @grant        GM_xmlhttpRequest
// @grant        GM_registerMenuCommand
// @grant        GM_unregisterMenuCommand
// @grant        unsafeWindow
// @connect      gemini.google.com
// @connect      oxygen.pa.clients6.google.com
// @noframes
// ==/UserScript==

(() => {
  'use strict';
  if (window.top !== window.self) return;

  const INTERVAL_OPTIONS = [30, 60, 180, 300];
  const CFG_PREFIX = 'gq2:cfg:';
  const getCfg = (name, def) => GM_getValue(CFG_PREFIX + name, def);
  const setCfg = (name, val) => GM_setValue(CFG_PREFIX + name, val);
  const refreshPeriod = () => (Number(getCfg('intervalSec', 30)) || 30) * 1000;
  const RPC_ID = 'jSf9Qc';
  const USAGE_TOKEN_TTL_MS = 5 * 60 * 1000;
  const IFRAME_SCRAPE_MAX_MS = 6000;

  const prefix = () => location.pathname.match(/^\/u\/\d+/)?.[0] || '';
  const key = name => `gq2:${prefix()}:${name}`;
  const url = () => `${location.origin}${prefix()}/usage`;
  const $ = (s, r = document) => r.querySelector(s);
  const all = (s, r = document) => [...r.querySelectorAll(s)];
  const txt = e => (e?.textContent || '').replace(/\s+/g, ' ').trim();
  const shown = e => !!e?.isConnected && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden' && e.getAttribute('data-visible') !== 'false';
  const enabled = e => !!e && !e.disabled && e.getAttribute('aria-disabled') !== 'true';
  const picker = () => all('button[data-test-id="bard-mode-menu-button"],button[aria-label*="模式选择器"],button[aria-label*="mode picker" i],button[aria-label*="model picker" i]').find(shown);
  function rootMenu() {
    const button = shown(anchor) ? anchor : picker();
    const linked = document.getElementById(button?.getAttribute('aria-controls') || '');
    if (shown(linked) && linked.matches('[role="menu"]')) return linked;
    return all('[data-test-id="gem-mode-menu"], [role="menu"]').find(m =>
      shown(m) && (m.matches('[data-test-id="gem-mode-menu"]') ||
        (button?.id && m.getAttribute('aria-labelledby') === button.id) ||
        m.querySelector('[data-test-id^="bard-mode-option-"]')));
  }

  function menuLines(e) {
    return (e.innerText || '').split(/\n+/).map(t => t.trim())
      .filter(t => t && !/^(check(?:_small)?|已选中|selected|keyboard_arrow_\w+)$/i.test(t));
  }
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const clamp = (v, min, max) => Math.min(max, Math.max(min, v));

  function label(e) {
    const primary = $('.label', e);
    if (primary) return txt(primary);
    const lines = menuLines(e);
    if (lines.length > 1 || /^check_small/.test(txt(e))) return lines[0] || '';
    return txt(e).replace(/^(已选中|Selected|check)\s*/i, '').trim();
  }

  // 优先精确命中原生属性（不加 shown 限制，兼容 display:contents 包装节点），再语义降级
  function thinkTrigger() {
    const menu = rootMenu();
    if (!menu) return null;
    const direct = menu.querySelector('[value="thinking_level"], [data-test-id*="thinking_level"], [data-test-id*="thinking-level"]');
    if (direct) return direct;
    return all('[aria-controls], [aria-haspopup], [role="menuitem"]', menu).find(e => {
      if (!shown(e)) return false;
      const meta = `${txt(e)} ${e.getAttribute('aria-label') || ''} ${e.getAttribute('value') || ''} ${e.getAttribute('data-test-id') || ''}`;
      return /(思考等级|思考深度|推理等级|thinking[_\s-]*(level|effort|budget)|reasoning[_\s-]*effort)/i.test(meta);
    }) || null;
  }

  // 仅匹配真正的选项角色，绝不匹配 [role="menuitem"] 以防误把触发器当选项
  function thinkingOptions() {
    const trigger = thinkTrigger();
    if (!trigger) return [];
    const linked = document.getElementById(trigger.getAttribute('aria-controls') || '');
    const scope = linked && shown(linked) ? linked : trigger;
    const radios = all('[role="menuitemradio"]', scope).filter(e => shown(e) && e !== trigger);
    if (radios.length) return radios;
    return all('[role="option"]', scope).filter(e => shown(e) && e !== trigger);
  }

  // 提取选项元数据：优先用原生唯一属性作为稳定 key，退化为标准化文案
  function extractThinkingMeta(options) {
    const rawKeys = options.map(e =>
      (e.getAttribute('value') || e.dataset?.value || e.dataset?.level || e.dataset?.thinkingLevel || e.getAttribute('data-test-id') || '').trim().toLowerCase()
    );
    const hasUniqueAttr = rawKeys.every(Boolean) && new Set(rawKeys).size === options.length;
    return options.map((e, i) => {
      const name = label(e);
      const code = levelCode(name);
      const stableKey = hasUniqueAttr ? rawKeys[i] : code;
      const checked = e.getAttribute('aria-checked') === 'true' || e.getAttribute('aria-selected') === 'true' || e.getAttribute('aria-pressed') === 'true';
      return {
        el: e,
        key: stableKey,
        code,
        name,
        description: txt($('.sublabel, .description, .mode-desc', e)) || menuLines(e).slice(1).join(' ') || name,
        enabled: enabled(e),
        checked
      };
    });
  }

  // 提取原生模型菜单中的模型选项（排除思考等级触发器及其子菜单）
  function modelOptions() {
    const menu = rootMenu();
    if (!menu) return [];
    const trigger = thinkTrigger();
    const linked = trigger ? document.getElementById(trigger.getAttribute('aria-controls') || '') : null;
    const isThinkingEl = e => e === trigger || trigger?.contains(e) || linked?.contains(e);
    const candidates = all('[role="menuitemradio"], [role="menuitem"], button[data-test-id*="mode-option"]', menu)
      .filter(e => shown(e) && !isThinkingEl(e));
    return candidates.filter(e => !candidates.some(other => other !== e && other.contains(e)));
  }

  function normalizeModeName(raw) {
    let s = String(raw || '').trim()
      .replace(/^(?:已选(?:中)?模型|selected model|model selected)\s*[:：]\s*/i, '')
      .replace(/^(?:Gemini\s*)?\d+(?:\.\d+)*\s+(?=[a-z])/i, '')
      .replace(/^(已选中|Selected|check)\s*/i, '')
      .replace(/^Gemini\s*/i, '')
      .trim();
    if (anchor) {
      for (const badge of all('.picker-secondary-text', anchor).map(txt).filter(Boolean)) {
        const escaped = badge.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        s = s.replace(new RegExp(`\\s+${escaped}$`, 'i'), '');
      }
    }
    return s
      .replace(/\s+(极低|低|中|高|极高|标准|深度|自动|关闭|Minimal|Low|Medium|High|Max|Auto|Off|Standard|Extended|Deep Think)$/i, '')
      .trim()
      .toLowerCase();
  }

  function modelOptionName(e) {
    const primary = $('.mode-title, .label, .title, [data-test-id*="title"]', e);
    if (primary) return normalizeModeName(txt(primary));
    const lines = menuLines(e);
    const versioned = lines.find(t => /^(?:Gemini\s*)?\d+(?:\.\d+)*\s+[a-z]/i.test(t));
    if (versioned) return normalizeModeName(versioned);
    if (lines.length && e.matches('[data-test-id^="bard-mode-option-"]')) return normalizeModeName(lines[0]);
    const clone = e.cloneNode(true);
    all('.sublabel, .mode-desc, .description, mat-icon, svg', clone).forEach(n => n.remove());
    return normalizeModeName(txt(clone));
  }

  function levelCode(name) {
    const value = String(name || '').trim().toLowerCase();
    const map = {
      '关闭': 'off', '关': 'off', 'off': 'off', 'none': 'off',
      '自动': 'auto', 'auto': 'auto',
      '极低': 'minimal', 'minimal': 'minimal',
      '低': 'low', 'low': 'low',
      '中': 'medium', '标准': 'medium', 'medium': 'medium', 'standard': 'medium',
      '高': 'high', 'high': 'high',
      '极高': 'max', '最高': 'max', 'max': 'max', 'extended': 'extended',
      '深度思考': 'deep think', 'deep think': 'deep think'
    };
    return map[value] || value;
  }

  function normalizeSavedLevel(saved) {
    if (!saved) return null;
    if (typeof saved === 'string') return { key: levelCode(saved), code: levelCode(saved), name: saved };
    if (typeof saved === 'object' && (saved.key || saved.name)) {
      const code = saved.code || levelCode(saved.name || saved.key);
      return { key: String(saved.key || code).toLowerCase(), code, name: saved.name || saved.key };
    }
    return null;
  }

  function matchesLevel(item, target) {
    const t = normalizeSavedLevel(target);
    if (!item || !t) return false;
    const itemKey = String(item.key || levelCode(item.name)).toLowerCase();
    const itemCode = item.code || levelCode(item.name);
    return itemKey === t.key || itemCode === t.code || levelCode(item.name) === levelCode(t.name);
  }

  function getCachedLevels(mode) {
    if (!mode) return null;
    const raw = GM_getValue(key(`levels:${mode}`), null);
    if (!raw) return null;
    const arr = Array.isArray(raw) ? raw : Array.isArray(raw.items) ? raw.items : [];
    const items = arr.filter(x => typeof x?.name === 'string' && x.name.length < 40)
      .map(x => ({
        key: x.key || levelCode(x.name),
        code: x.code || levelCode(x.name),
        name: x.name,
        description: x.description || '',
        enabled: x.enabled !== false
      }));
    return items.length ? items : null;
  }

  function saveCachedLevels(mode, items) {
    if (!mode || !items?.length) return;
    GM_setValue(key(`levels:${mode}`), {
      items: items.map(({ key: k, code, name, description, enabled: en }) => ({ key: k, code, name, description, enabled: en })),
      updatedAt: Date.now()
    });
  }

  // 解析 /usage 页面 DOM
  function parseQuota(doc) {
    const result = {};
    for (const [name, id] of [['current', 'current-usage'], ['weekly', 'weekly-usage']]) {
      const row = doc.querySelector(`[data-testid="${id}"],[data-test-id="${id}"]`);
      if (!row) return null;
      const valueNode = all('strong', row).find(e => /\d+(?:[.,]\d+)?\s*[%％]/.test(txt(e)));
      const raw = txt(valueNode).match(/(\d+(?:[.,]\d+)?)\s*[%％]/)?.[1];
      if (raw == null) return null;
      const used = Number(raw.replace(',', '.'));
      if (!Number.isFinite(used) || used < 0 || used > 100) return null;
      const reset = all('span', row).map(txt).filter(t => /重置|reset/i.test(t)).sort((a, b) => a.length - b.length)[0] || '';
      result[name] = { used, reset };
    }
    return { ...result, time: Date.now(), source: 'dom-parse' };
  }

  function scrapeQuotaFuzzy(doc) {
    if (!doc) return null;
    const extractPct = node => {
      if (!node) return null;
      const m = (node.innerText || node.textContent || '').replace(/\u00a0/g, ' ').match(/(\d{1,3})\s*[%％]/);
      if (!m) return null;
      const n = Number(m[1]);
      return Number.isFinite(n) && n >= 0 && n <= 100 ? n : null;
    };
    const findNear = (text, regexes) => {
      const norm = text.replace(/\u00a0/g, ' ');
      for (const re of regexes) {
        const flags = re.flags.includes('i') ? 'i' : '';
        const fm = norm.match(new RegExp(re.source + '[\\s\\S]{0,120}?(\\d{1,3})\\s*[%％]', flags));
        if (fm && Number(fm[1]) <= 100) return Number(fm[1]);
        const rm = norm.match(new RegExp('(\\d{1,3})\\s*[%％][\\s\\S]{0,120}?' + re.source, flags));
        if (rm && Number(rm[1]) <= 100) return Number(rm[1]);
      }
      return null;
    };

    let shortPct = null, weeklyPct = null;
    for (const sel of ['[data-test-id="gxu-currently"]', '.gxu-currently', '[data-testid="gxu-currently"]']) {
      const node = doc.querySelector(sel);
      if (node) {
        shortPct = extractPct(node) ?? extractPct(node.parentElement) ?? extractPct(node.nextElementSibling);
        if (shortPct != null) break;
      }
    }
    for (const sel of ['[data-test-id="gxu-weekly"]', '.gxu-weekly', '[data-testid="gxu-weekly"]']) {
      const node = doc.querySelector(sel);
      if (node) {
        weeklyPct = extractPct(node) ?? extractPct(node.parentElement) ?? extractPct(node.nextElementSibling);
        if (weeklyPct != null) break;
      }
    }
    if (shortPct == null || weeklyPct == null) {
      const plain = (doc.body?.innerText || doc.documentElement?.innerText || '');
      if (shortPct == null) shortPct = findNear(plain, [/currently/i, /5[-\s]?hour/i, /5\s*小时/, /当前/, /目前/]);
      if (weeklyPct == null) weeklyPct = findNear(plain, [/weekly/i, /本周/, /每周/, /\bweek\b/i]);
    }
    if (shortPct == null && weeklyPct == null) return null;
    const out = { time: Date.now(), source: 'iframe-scrape' };
    if (shortPct != null) out.current = { used: shortPct, reset: '' };
    if (weeklyPct != null) out.weekly = { used: weeklyPct, reset: '' };
    return out;
  }

  if (document.getElementById('gq2-host')) return;

  let anchor, host, shadow, levelBox, status, quotaBox, quotaHost, composer, refreshBtn;
  let quotaCards = [];
  let composerStyle;
  let busy = false, signature = '', mountTimer, lastLaunch = 0;
  let activeAbort = null, requesting = false, nextFetch = 0, failures = 0;
  let account = prefix(), listeners = [];
  let suppressPickerHint = false;
  let pendingModelSaveUntil = 0;
  let statusTimer = 0, sendRefreshTimers = [];
  let menuCmdIds = [];

  const restoredModelAccounts = new Set();
  const restoredModes = new Set();
  const usageTokenCacheMap = new Map();
  const hiddenPickerHints = new Map();
  let controller = new AbortController();
  const active = () => !controller.signal.aborted;

  const operationStyle = document.createElement('style');
  operationStyle.id = 'gq2-operation-style';
  operationStyle.textContent = `
    html[data-gq-model-operation] [role="menu"]:has([data-test-id^="bard-mode-option-"]),
    html[data-gq-model-operation] [role="menu"][aria-labelledby^="base-ui-"]:has([role="menuitemradio"]),
    html[data-gq-model-operation] [data-test-id="gem-mode-menu"],
    html[data-gq-model-operation] [data-test-id="gem-mode-menu"] [role="menu"],
    html[data-gq-model-operation] gem-popover:has([data-test-id="gem-mode-menu"]),
    html[data-gq-model-operation] [popover]:has([data-test-id="gem-mode-menu"]) {
      opacity:0!important;pointer-events:none!important;transition:none!important;animation:none!important;
    }
  `;
  document.head.append(operationStyle);

  function makeButton(name, fn, title = '') {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = name;
    b.title = title;
    b.addEventListener('click', e => {
      e.preventDefault();
      e.stopPropagation();
      setTimeout(fn, 0);
    });
    return b;
  }

  function showStatus(text, duration = 8000) {
    if (!status) return;
    clearTimeout(statusTimer);
    status.textContent = text || '';
    if (text && duration > 0) statusTimer = setTimeout(() => { status.textContent = ''; }, duration);
  }

  function panel() {
    host = document.createElement('div');
    host.id = 'gq2-host';
    host.style.cssText = 'display:block;position:relative;box-sizing:border-box;max-width:100%;min-width:0;flex-shrink:0;';
    shadow = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = `
      :host {font:13px/1.4 "Google Sans",Arial,sans-serif;color:var(--gem-sys-color--on-surface,#444746);color-scheme:light dark}
      .wrap {display:flex;flex-direction:column;align-items:center;gap:0;padding:0;box-sizing:border-box;max-width:100%}
      .levels {display:inline-flex;align-items:center;flex-wrap:nowrap;gap:0;padding:2px;border:1px solid color-mix(in srgb,currentColor 12%,transparent);border-radius:9px;background:color-mix(in srgb,currentColor 4%,transparent);box-sizing:border-box;min-height:30px}
      .caption {display:none}
      button {appearance:none;font:inherit;color:inherit;border:0;background:transparent;border-radius:6px;padding:0 9px;min-width:32px;height:24px;cursor:pointer;line-height:24px;white-space:nowrap;box-sizing:border-box}
      button:hover {background:color-mix(in srgb,currentColor 8%,transparent)}
      button:focus-visible {outline:2px solid #4285f4;outline-offset:1px}
      button[aria-pressed="true"] {font-weight:600;background:color-mix(in srgb,currentColor 12%,transparent);box-shadow:0 1px 2px #0001}
      button:disabled {opacity:.45;cursor:wait}
      .footer {display:flex;flex-direction:column;align-items:flex-end;box-sizing:border-box;padding:2px 12px 0;gap:0;min-height:24px}
      .quota {display:inline-flex;align-items:center;gap:5px;height:22px;max-width:100%;font-variant-numeric:tabular-nums;white-space:nowrap}
      .quota .quota-card {display:inline-flex;align-items:center;flex-direction:row;gap:7px;height:20px;min-height:0;min-width:0;width:auto;padding:0;border:0;border-radius:0;background:none;text-align:left;line-height:20px;--bar-color:#67a76f}
      .quota .quota-card:hover {background:none}
      .quota .quota-card[data-period="weekly"] {margin-left:5px;padding-left:10px;border-left:1px solid color-mix(in srgb,currentColor 22%,transparent)}
      .quota .quota-card[data-state="warning"] {--bar-color:#b66c0d}
      .quota .quota-card[data-state="critical"] {--bar-color:#cb5058}
      .quota-heading {display:contents}
      .quota-label {order:1;font-size:13px;font-weight:400;opacity:.65}
      .quota-value {order:3;font-size:13px;font-weight:500;color:var(--bar-color);flex-shrink:0}
      .quota-track {order:2;display:block;width:36px;flex:0 0 36px;height:2px;border-radius:2px;overflow:hidden;background:color-mix(in srgb,currentColor 22%,transparent)}
      .quota-fill {display:block;height:100%;width:0;border-radius:inherit;background:var(--bar-color);transition:width .3s ease}
      .quota .quota-card[data-state="pending"] .quota-value {opacity:.55;color:inherit}
      .quota .quota-refresh {order:4;padding:0 4px;min-width:22px;width:22px;height:20px;line-height:20px;font-size:14px;opacity:.6;margin-left:2px}
      .quota .quota-refresh:hover {opacity:1}
      .quota .quota-refresh.busy {animation:gq2-spin 1.2s linear infinite;pointer-events:none}
      @keyframes gq2-spin {from {transform:rotate(0deg)} to {transform:rotate(360deg)}}
      @media(prefers-reduced-motion:reduce) {.quota .quota-refresh.busy {animation:none}}
      .status {font-size:11px;max-width:100%;opacity:.8;line-height:16px}
      .status:empty {display:none}
      .stale {color:var(--gem-sys-color--error,#b3261e)}
      @media(prefers-color-scheme:dark) {
        :host {color:var(--gem-sys-color--on-surface,#c4c7c5)}
        .quota .quota-card {--bar-color:#80c58a}
        .quota .quota-card[data-state="warning"] {--bar-color:#f1bd68}
        .quota .quota-card[data-state="critical"] {--bar-color:#f28b82}
      }
      @media(max-width:440px) {.quota {gap:4px}.quota .quota-card {gap:5px}.quota-track {width:28px;flex-basis:28px}.quota .quota-card[data-period="weekly"] {padding-left:7px;margin-left:2px}.footer {padding-left:8px;padding-right:8px}}
      @media(prefers-reduced-motion:reduce) {.quota-fill {transition:none}}
    `;
    const wrap = document.createElement('div');
    wrap.className = 'wrap';
    levelBox = document.createElement('div');
    levelBox.className = 'levels';
    levelBox.setAttribute('role', 'group');
    levelBox.setAttribute('aria-label', '思考等级');

    const q = document.createElement('div');
    q.className = 'quota';
    quotaCards = [['current', '当前周期'], ['weekly', '本周']].map(([period, name]) => {
      const button = makeButton('', () => window.open(url(), '_blank', 'noopener'), '在新标签页查看官方用量详情');
      button.className = 'quota-card';
      button.dataset.period = period;
      button.dataset.state = 'pending';
      const heading = document.createElement('span');
      heading.className = 'quota-heading';
      const caption = document.createElement('span');
      caption.className = 'quota-label';
      caption.textContent = period === 'current' ? '5h' : '7d';
      const value = document.createElement('span');
      value.className = 'quota-value';
      value.textContent = '—';
      heading.append(caption, value);
      const track = document.createElement('span');
      track.className = 'quota-track';
      track.setAttribute('role', 'progressbar');
      track.setAttribute('aria-label', `${name}已用额度`);
      track.setAttribute('aria-valuemin', '0');
      track.setAttribute('aria-valuemax', '100');
      track.setAttribute('aria-valuetext', '正在同步');
      const fill = document.createElement('span');
      fill.className = 'quota-fill';
      track.append(fill);
      button.append(heading, track);
      return { period, name, button, value, track, fill };
    });
    quotaBox = q;
    quotaCards.forEach(card => q.append(card.button));
    refreshBtn = makeButton('↻', () => refreshQuota(true), '立即刷新用量');
    refreshBtn.className = 'quota-refresh';
    refreshBtn.setAttribute('aria-label', '立即刷新用量');
    q.append(refreshBtn);
    status = document.createElement('div');
    status.className = 'status';
    status.setAttribute('role', 'status');
    wrap.append(levelBox);
    shadow.append(style, wrap);

    quotaHost = document.createElement('div');
    quotaHost.id = 'gq2-quota-host';
    quotaHost.style.cssText = 'display:block;position:relative;box-sizing:border-box;width:100%;min-width:0;flex-shrink:0;';
    const quotaShadow = quotaHost.attachShadow({ mode: 'open' });
    const footer = document.createElement('div');
    footer.className = 'footer';
    footer.append(q, status);
    quotaShadow.append(style.cloneNode(true), footer);

    host.addEventListener('click', e => e.stopPropagation());
    host.addEventListener('pointerdown', e => e.stopPropagation());
    quotaHost.addEventListener('click', e => e.stopPropagation());
    quotaHost.addEventListener('pointerdown', e => e.stopPropagation());
  }

  function restoreComposer() {
    if (!composer) return;
    composer.style.paddingBottom = composerStyle.paddingBottom;
    composer.style.minHeight = composerStyle.minHeight;
    composer = null;
  }

  let wideBox, wideButton, wideObserver, oldPadding, oldPriority;
  function releaseWide() {
    wideObserver?.disconnect();
    if (wideBox) {
      if (oldPadding) wideBox.style.setProperty('padding-bottom', oldPadding, oldPriority);
      else wideBox.style.removeProperty('padding-bottom');
    }
    wideBox = wideButton = null;
  }

  function alignWide() {
    if (!wideBox || !wideButton?.isConnected || host.parentElement !== wideBox) return;
    const box = wideBox.getBoundingClientRect(), button = wideButton.getBoundingClientRect();
    const half = host.getBoundingClientRect().width / 2;
    const inset = Math.min(32, Math.max(0, box.width / 2 - half));
    const center = clamp(button.left + button.width / 2 - box.left,
      inset + half, box.width - inset - half);
    const left = Math.round(center - wideBox.clientLeft) + 'px';
    if (host.style.left !== left) host.style.left = left;
  }

  function mountWide(form, button) {
    // 绝对定位不参与网格排版，底部单独预留一行。用量始终留在表单外。
    let box = button.parentElement;
    while (box && box !== form && getComputedStyle(box).display !== 'grid') box = box.parentElement;
    if (!box) box = form;
    if (quotaHost.previousElementSibling !== form) form.after(quotaHost);
    if (levelBox.hidden) {
      releaseWide();
      if (host.parentElement) host.remove();
      return;
    }
    if (wideBox !== box || wideButton !== button) {
      releaseWide();
      wideBox = box;
      wideButton = button;
      oldPadding = box.style.getPropertyValue('padding-bottom');
      oldPriority = box.style.getPropertyPriority('padding-bottom');
      const pad = parseFloat(getComputedStyle(box).paddingBottom) || 0;
      box.style.setProperty('padding-bottom', (pad + 32) + 'px', 'important');
      host.dataset.place = 'wide';
      host.style.cssText = 'display:block;position:absolute;grid-area:auto;bottom:8px;left:50%;transform:translateX(-50%);width:max-content;max-width:100%;box-sizing:border-box;z-index:2;pointer-events:auto;';
      if (typeof ResizeObserver === 'function') {
        wideObserver ??= new ResizeObserver(alignWide);
        for (const el of [box, button, host]) wideObserver.observe(el);
      }
    }
    if (host.parentElement !== box) box.append(host);
    alignWide();
  }

  function checkAccountChange() {
    const cur = prefix();
    if (account === cur) return false;
    activeAbort?.();
    account = cur;
    lastLaunch = 0;
    nextFetch = 0;
    failures = 0;
    requesting = false;
    signature = '';
    observeAccount();
    renderQuota();
    return true;
  }

  function place() {
    checkAccountChange();
    const next = picker();
    if (!next) {
      releaseWide();
      if (host) {
        host.style.display = 'none';
        quotaHost.style.display = 'none';
        restoreComposer();
      }
      return;
    }
    if (!host) panel();
    host.hidden = false;
    host.style.display = 'block';
    quotaHost.style.display = 'block';
    const inputField = next.closest('.text-input-field');
    const header = next.closest('header');
    const pickerForm = next.closest('form');
    const form = pickerForm || (all('form [role="textbox"][contenteditable="true"]').find(shown) ||
      all('form [role="textbox"], form [contenteditable="true"], form textarea').find(shown))?.closest('form');
    // 桌面版选择器在输入表单内，窄屏版则在顶栏。
    const modern = !!(pickerForm || header) && !inputField;
    if (host.dataset.place === 'wide' && (!pickerForm || inputField)) {
      releaseWide();
      host.style.cssText = 'display:block;position:relative;box-sizing:border-box;max-width:100%;min-width:0;flex-shrink:0;';
      quotaHost.style.cssText = 'display:block;position:relative;box-sizing:border-box;width:100%;min-width:0;flex-shrink:0;';
    }
    if (modern && pickerForm) {
      restoreComposer();
    } else if (modern) {
      restoreComposer();
      // 固定顶栏不占文档流，控件必须置于顶栏内部或输入表单旁。
      let group = next;
      while (group.parentElement !== header) group = group.parentElement;
      const compact = form && header.getBoundingClientRect().width < 540;
      const placeName = compact ? 'form' : 'header';
      if (host.dataset.place !== placeName) {
        host.dataset.place = placeName;
        host.style.cssText = 'display:block;position:relative;box-sizing:border-box;min-width:0;max-width:100%;flex-shrink:0;' +
          (compact ? 'width:100%;margin-top:4px;' : 'width:max-content;margin-inline-start:8px;align-self:center;');
      }
      if (compact) {
        if (host.previousElementSibling !== form) form.after(host);
      } else if (group !== next && getComputedStyle(group).display === 'flex') {
        if (host.parentElement !== group) group.append(host);
      } else if (host.previousElementSibling !== group) group.after(host);
      const target = compact ? host : form;
      if (target && quotaHost.previousElementSibling !== target) target.after(quotaHost);
      if (!target) quotaHost.style.display = 'none';
    } else if (inputField) {
      if (composer !== inputField) {
        restoreComposer();
        composer = inputField;
        composerStyle = { paddingBottom: composer.style.paddingBottom, minHeight: composer.style.minHeight };
        const computed = getComputedStyle(composer), height = composer.getBoundingClientRect().height;
        composer.style.paddingBottom = `${parseFloat(computed.paddingBottom) + 30}px`;
        if (computed.boxSizing === 'border-box') composer.style.minHeight = `${height + 30}px`;
      }
      const target = next.closest('.pill-ui-logo-container') || next.parentElement;
      if (host.parentElement !== target) target.append(host);
      host.dataset.place = 'composer';
      host.style.position = 'absolute';
      host.style.top = '100%';
      host.style.left = '0';
      host.style.width = '100%';
      host.style.marginLeft = '';
      host.style.paddingLeft = '';
    } else {
      restoreComposer();
      const textbox = $('[role="textbox"],textarea,[contenteditable="true"]');
      let branch = next.closest('bard-mode-switcher') || next.parentElement;
      while (branch.parentElement && branch.parentElement !== document.body && branch.parentElement.tagName !== 'MAIN' && !branch.parentElement.contains(textbox)) branch = branch.parentElement;
      if (!host.isConnected || host.previousElementSibling !== branch) branch.after(host);
      host.dataset.place = 'top';
      host.style.position = 'relative';
      host.style.top = '';
      host.style.left = '';
      host.style.paddingLeft = '';
      host.style.marginLeft = '0';
      host.style.width = `${next.getBoundingClientRect().width}px`;
      const offset = next.getBoundingClientRect().left - host.getBoundingClientRect().left;
      host.style.marginLeft = `${Math.max(0, offset)}px`;
    }
    if (!modern) {
      host.style.marginInlineStart = '';
      host.style.marginTop = '';
      host.style.alignSelf = '';
      const field = inputField || $('[role="textbox"],textarea,[contenteditable="true"]')?.closest('.text-input-field');
      const inputArea = field?.closest('input-area-v2') || field?.closest('fieldset');
      const quotaTarget = inputArea || host;
      if (quotaHost.previousElementSibling !== quotaTarget) quotaTarget.after(quotaHost);
    }

    if (anchor !== next) signature = '';
    anchor = next;
    const sig = `${location.pathname}|${next.getAttribute('aria-label')}`;
    if (signature !== sig && !busy) {
      signature = sig;
      const curMode = modeName();
      if (curMode && Date.now() < pendingModelSaveUntil) {
        GM_setValue(key('selected:model'), curMode);
        pendingModelSaveUntil = 0;
      }
      renderPassiveLevels();
      maybeRestoreSavedState();
    }
    if (modern && pickerForm) mountWide(pickerForm, next);
    if (levelBox.hidden) host.style.display = 'none';
    renderQuota();
  }

  // 先恢复上次模型，再级联恢复该模型的思考等级
  function maybeRestoreSavedState() {
    if (busy || !anchor) return;
    if (!getCfg('autoRestore', true)) { renderPassiveLevels(); return; }
    const acct = prefix();
    const savedModel = normalizeModeName(GM_getValue(key('selected:model'), ''));

    if (!restoredModelAccounts.has(acct)) {
      restoredModelAccounts.add(acct);
      const curMode = modeName();
      if (savedModel && curMode && curMode !== savedModel) {
        setTimeout(async () => {
          if (!busy && shown(anchor) && modeName() !== savedModel) {
            await restoreModel(savedModel);
          }
          maybeRestoreSavedLevel();
        }, 350);
        return;
      }
    }
    maybeRestoreSavedLevel();
  }

  async function restoreModel(targetMode) {
    if (busy || !shown(anchor) || !targetMode) return false;
    if (modeName() === targetMode) return true;
    if (rootMenu() || all('[role="dialog"]').some(shown)) return false;

    busy = true;
    const before = focusedElement();
    const operatedPicker = anchor;
    suppressPickerHint = true;
    updatePickerHints();
    document.documentElement.setAttribute('data-gq-model-operation', '');
    let ownsMenu = false;
    let switched = false;

    try {
      levelBox?.querySelectorAll('button').forEach(b => { b.disabled = true; });
      if (!rootMenu()) {
        ownsMenu = true;
        await activate(anchor, rootMenu);
      }
      const options = await until(() => {
        const list = modelOptions();
        return list.length ? list : null;
      });
      const target =
        options.find(e => modelOptionName(e) === targetMode) ||
        options.find(e => {
          const n = modelOptionName(e);
          return n && (n.includes(targetMode) || targetMode.includes(n));
        });

      if (target && enabled(target)) {
        if (target.getAttribute('aria-checked') !== 'true') {
          target.click();
          await until(() => modeName() === targetMode || !rootMenu(), 2500);
        }
        switched = true;
      }
    } catch {
      // 静默回退
    } finally {
      if (ownsMenu && rootMenu()) {
        const menu = rootMenu();
        menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, composed: true }));
        for (let i = 0; i < 10 && rootMenu(); i++) await sleep(20);
        if (rootMenu()) {
          anchor.click();
          for (let i = 0; i < 10 && rootMenu(); i++) await sleep(20);
        }
      }
      document.documentElement.removeAttribute('data-gq-model-operation');
      busy = false;
      signature = `${location.pathname}|${anchor?.getAttribute('aria-label')}`;
      renderPassiveLevels();
      levelBox?.querySelectorAll('button').forEach(b => { b.disabled = b.dataset.available === 'false'; });
      const focusTarget = before?.isConnected && before !== operatedPicker && before !== document.body && before !== document.documentElement ? before : null;
      leavePicker(operatedPicker, focusTarget || host);
      focusTarget?.focus({ preventScroll: true });
      updatePickerHints();
      setTimeout(updatePickerHints, 150);
      setTimeout(updatePickerHints, 650);
    }
    return switched;
  }

  // 仅在需要恢复已保存等级，或按钮出现缓存外的新角标时才静默操作菜单
  function maybeRestoreSavedLevel() {
    if (busy || !anchor) return;
    const mode = modeName();
    if (!mode || /^(自动|auto)$/.test(mode)) return;
    const sessionKey = `${prefix()}:${mode}`;
    if (restoredModes.has(sessionKey)) return;

    const saved = normalizeSavedLevel(GM_getValue(key(`selected:${mode}`), null));
    const current = nativeSelectedLevel();
    const cached = getCachedLevels(mode);
    const badgeUnknown = !!(current && cached && !cached.some(item => matchesLevel(item, current)));
    const needsRestore = !!(saved && (!current || !matchesLevel({ key: levelCode(current), code: levelCode(current), name: current }, saved)));

    restoredModes.add(sessionKey);
    const initialRead = !saved && !current && anchor.closest('header,form') && !/^(自动|auto)$/.test(mode);
    if (!needsRestore && !badgeUnknown && !initialRead) return;

    setTimeout(() => {
      if (busy || !shown(anchor) || modeName() !== mode) return;
      if (needsRestore) {
        const now = nativeSelectedLevel();
        if (!now || !matchesLevel({ key: levelCode(now), code: levelCode(now), name: now }, saved)) {
          scan(saved, true);
        }
      } else if (badgeUnknown || initialRead) {
        scan(null, true);
      }
    }, 350);
  }

  function renderLevels() {
    const options = thinkingOptions();
    if (!options.length || !host?.isConnected) return false;
    const mode = modeName();
    const metaList = extractThinkingMeta(options);
    const caption = document.createElement('span');
    caption.textContent = '思考';
    caption.className = 'caption';
    const buttons = metaList.map(item => {
      if (item.checked && mode) {
        GM_setValue(key(`selected:${mode}`), { key: item.key, code: item.code, name: item.name });
      }
      const b = makeButton(item.name, () => scan(item), item.description);
      b.setAttribute('aria-pressed', String(item.checked));
      b.disabled = !item.enabled;
      b.dataset.available = String(item.enabled);
      return b;
    });
    levelBox.replaceChildren(caption, ...buttons);
    saveCachedLevels(mode, metaList);
    return true;
  }

  function modeName() {
    if (!anchor) return '';
    const primary = txt($('.picker-primary-text', anchor));
    if (primary) return normalizeModeName(primary);
    const native = anchor.getAttribute('aria-label') || '';
    const quoted = native.match(/[“"「]([^”"」]+)[”"」]/)?.[1] || native;
    return normalizeModeName(quoted);
  }

  function nativeSelectedLevel() {
    if (!anchor) return null;
    const mode = modeName();
    const cached = getCachedLevels(mode);
    const badges = all('.picker-secondary-text', anchor).map(txt).filter(Boolean);

    if (cached) {
      for (const b of badges) {
        const hit = cached.find(item => matchesLevel(item, b));
        if (hit) return hit.name;
      }
    }
    const candidateBadge = badges.find(t => t.length <= 24 && !/^\d+(\.\d+)?$/.test(t));
    if (candidateBadge) return candidateBadge;

    const aria = anchor.getAttribute('aria-label') || '';
    if (cached) {
      for (const item of cached) {
        const escaped = item.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (new RegExp(`(?:\\s|^)${escaped}(?=[”"」]|$)`, 'i').test(aria)) return item.name;
      }
    }
    const ariaMatch = aria.match(/(?:\s|^)(极低|低|中|高|极高|标准|深度|自动|关闭|Minimal|Low|Medium|High|Max|Auto|Off|Standard|Extended|Deep Think)(?=[”"」]|$)/i)?.[1];
    if (ariaMatch) return ariaMatch;

    // 新版顶栏仅显示模型，无法从缺失的角标推断当前等级。
    if (anchor.closest('header,form') && !anchor.closest('.text-input-field')) return null;
    // 部分模型（如 Carbon/Flash）处于默认档位时不显示角标，回退到首个 low 档或“低”
    if (/hydrogen|argon|carbon|flash/.test(mode)) {
      const lowItem = cached?.find(item => item.code === 'low');
      return lowItem ? lowItem.name : '低';
    }
    return null;
  }

  function renderPassiveLevels() {
    if (!anchor || !levelBox) return;
    const mode = modeName();
    const cached = getCachedLevels(mode);
    const english = /^en(?:-|$)/i.test(document.documentElement.lang || '');
    const fallback = (english ? ['Low', 'Medium', 'High'] : ['低', '中', '高']).map(name => ({
      key: levelCode(name), code: levelCode(name), name, description: '', enabled: true
    }));
    levelBox.hidden = !getCfg('showLevels', true) || /^(自动|auto)$/.test(mode);
    levelBox.style.display = levelBox.hidden ? 'none' : '';
    const items = cached || fallback;
    const selected = nativeSelectedLevel() || GM_getValue(key(`selected:${mode}`), null);
    const caption = document.createElement('span');
    caption.textContent = '思考';
    caption.className = 'caption';
    const buttons = items.map(item => {
      const b = makeButton(item.name, () => scan(item), item.description || `切换到${item.name}思考等级`);
      b.setAttribute('aria-pressed', String(selected != null && matchesLevel(item, selected)));
      b.disabled = item.enabled === false;
      b.dataset.available = String(item.enabled !== false);
      return b;
    });
    levelBox.replaceChildren(caption, ...buttons);
  }

  async function until(fn, timeout = 2500) {
    const start = Date.now();
    while (active() && anchor?.isConnected) {
      const value = fn();
      if (value) return value;
      if (Date.now() - start > timeout) throw new Error('原生菜单未响应');
      await sleep(30);
    }
    throw new Error('页面布局已切换，请重试');
  }

  async function activate(e, check) {
    if (!enabled(e)) throw new Error('当前控件不可用');
    e.click();
    await sleep(40);
    if (check()) return;
    e.focus({ preventScroll: true });
    if (e.matches('[role="menuitem"][aria-haspopup="menu"]')) {
      const key = getComputedStyle(e).direction === 'rtl' ? 'ArrowLeft' : 'ArrowRight';
      e.dispatchEvent(new KeyboardEvent('keydown', { key, code: key, bubbles: true, composed: true }));
      await sleep(40);
      if (check()) return;
    }
    for (const type of ['keydown', 'keyup']) e.dispatchEvent(new KeyboardEvent(type, { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, composed: true }));
    await sleep(0);
    if (check()) return;
    e.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, composed: true, pointerType: 'mouse', button: 0, buttons: 1 }));
    e.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, composed: true, pointerType: 'mouse', button: 0, buttons: 0 }));
    await until(check);
  }

  function focusedElement() {
    let e = document.activeElement;
    while (e?.shadowRoot?.activeElement) e = e.shadowRoot.activeElement;
    return e;
  }

  function isPickerHint(e) {
    const description = (anchor?.getAttribute('aria-describedby') || '').split(/\s+/)
      .map(id => txt(document.getElementById(id))).filter(Boolean);
    const value = txt(e);
    return description.includes(value) || /^(切换模型|切換模型|Switch model|Switch mode|Change model)\s*[（(]/i.test(value);
  }

  function updatePickerHints() {
    for (const [e, previous] of hiddenPickerHints) {
      if (!e.isConnected) { hiddenPickerHints.delete(e); continue; }
      if (!suppressPickerHint || !isPickerHint(e)) {
        if (previous.value) e.style.setProperty('visibility', previous.value, previous.priority);
        else e.style.removeProperty('visibility');
        hiddenPickerHints.delete(e);
      }
    }
    if (!suppressPickerHint) return;
    for (const e of all('mat-tooltip-component,.mat-mdc-tooltip,.mat-tooltip,[role="tooltip"]')) {
      if (!shown(e) || !isPickerHint(e) || hiddenPickerHints.has(e)) continue;
      hiddenPickerHints.set(e, { value: e.style.getPropertyValue('visibility'), priority: e.style.getPropertyPriority('visibility') });
      e.style.setProperty('visibility', 'hidden', 'important');
    }
  }

  function leavePicker(button, relatedTarget) {
    if (!button?.isConnected) return;
    if (document.activeElement === button) button.blur();
    for (const type of ['pointerout', 'pointerleave']) button.dispatchEvent(new PointerEvent(type, {
      bubbles: type === 'pointerout', composed: true, pointerType: 'mouse', relatedTarget
    }));
    for (const type of ['mouseout', 'mouseleave']) button.dispatchEvent(new MouseEvent(type, {
      bubbles: type === 'mouseout', composed: true, relatedTarget
    }));
  }

  async function scan(choice, isAutoRestore = false) {
    if (busy || !shown(anchor)) return;
    const mode = modeName();
    const targetObj = normalizeSavedLevel(choice);
    const curBadge = nativeSelectedLevel();

    if (targetObj && !isAutoRestore && curBadge && matchesLevel({ key: levelCode(curBadge), code: levelCode(curBadge), name: curBadge }, targetObj)) {
      if (mode) GM_setValue(key(`selected:${mode}`), targetObj);
      renderPassiveLevels();
      return;
    }
    if (!targetObj && (rootMenu() || all('[role="dialog"]').some(shown))) return;

    busy = true;
    showStatus('');
    const before = focusedElement();
    const fromShortcut = !!shadow?.contains(before);
    const operatedPicker = anchor;
    suppressPickerHint = true;
    updatePickerHints();
    document.documentElement.setAttribute('data-gq-model-operation', '');
    let ownsMenu = false;

    try {
      levelBox.querySelectorAll('button').forEach(b => { b.disabled = true; });
      if (!rootMenu()) {
        ownsMenu = true;
        await activate(anchor, rootMenu);
      }
      const trigger = await until(thinkTrigger);
      if (!thinkingOptions().length) await activate(trigger, () => thinkingOptions().length);

      const options = thinkingOptions();
      const metaList = extractThinkingMeta(options);
      saveCachedLevels(mode, metaList);

      if (targetObj) {
        const target = metaList.find(item => matchesLevel(item, targetObj));
        if (!target) {
          // 谷歌改名或移除了旧档位：自动更新真实按钮列表并清除失效记忆
          const activeItem = metaList.find(m => m.checked);
          if (mode) GM_setValue(key(`selected:${mode}`), activeItem ? { key: activeItem.key, code: activeItem.code, name: activeItem.name } : null);
          renderLevels();
          if (!isAutoRestore) showStatus('档位已更新，请重新选择');
          return;
        }
        if (!target.enabled) {
          if (!isAutoRestore) throw new Error('这个等级在当前模型不可用');
        } else {
          if (!target.checked) {
            target.el.click();
            await until(() => {
              if (!rootMenu()) return true; // 选中后菜单自动关闭也视为完成
              const latest = extractThinkingMeta(thinkingOptions());
              const hit = latest.find(m => matchesLevel(m, target));
              const badge = nativeSelectedLevel();
              return hit?.checked || (badge && matchesLevel(target, badge));
            });
          }
          if (mode) GM_setValue(key(`selected:${mode}`), { key: target.key, code: target.code, name: target.name });
        }
      }
      if (targetObj) renderPassiveLevels();
      else if (!renderLevels()) renderPassiveLevels();
      if (!isAutoRestore) showStatus('');
    } catch (e) {
      if (!isAutoRestore) {
        showStatus(`${e.message}，可点此重试`);
        if (!levelBox.querySelector('button')) levelBox.append(makeButton('重试', () => scan()));
      } else {
        renderPassiveLevels();
      }
    } finally {
      if ((ownsMenu || targetObj) && rootMenu()) {
        const menu = rootMenu();
        menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, composed: true }));
        for (let i = 0; i < 10 && rootMenu(); i++) await sleep(20);
        if (rootMenu()) {
          anchor.click();
          for (let i = 0; i < 10 && rootMenu(); i++) await sleep(20);
        }
      }
      document.documentElement.removeAttribute('data-gq-model-operation');
      busy = false;
      signature = `${location.pathname}|${anchor?.getAttribute('aria-label')}`;
      levelBox?.querySelectorAll('button').forEach(b => { b.disabled = b.dataset.available === 'false'; });
      const focusTarget = fromShortcut
        ? levelBox?.querySelector('button[aria-pressed="true"]:not(:disabled)')
        : before?.isConnected && before !== operatedPicker && before !== document.body && before !== document.documentElement ? before : null;
      leavePicker(operatedPicker, focusTarget || host);
      focusTarget?.focus({ preventScroll: true });
      updatePickerHints();
      setTimeout(updatePickerHints, 150);
      setTimeout(updatePickerHints, 650);
    }
  }

  const SOURCE_LABELS = {
    'official-graphql': 'GraphQL 主通道',
    'batchexecute-rpc': 'RPC 兜底通道',
    'html-rpc': 'HTML Token + RPC 兜底',
    'iframe-rpc': '离屏 Token + RPC 兜底',
    'iframe-scrape': '离屏 DOM 兜底',
    'dom-parse': '官方用量页直读'
  };

  function renderQuota() {
    if (!quotaBox) return;
    const q = GM_getValue(key('quota'), null), error = GM_getValue(key('error'), '');
    const stale = q && Date.now() - q.time > 90_000;
    const timeout = !q && lastLaunch && Date.now() - lastLaunch > 25_000;
    const srcText = q?.source ? `\n数据来源：${SOURCE_LABELS[q.source] || q.source}` : '';
    for (const card of quotaCards) {
      const info = q?.[card.period], used = info?.used;
      const valid = typeof used === 'number' && Number.isFinite(used) && used >= 0 && used <= 100;
      card.button.dataset.state = !valid ? 'pending' : used >= 95 ? 'critical' : used >= 80 ? 'warning' : 'normal';
      card.value.textContent = valid ? `${used}%` : '—';
      card.button.dataset.stale = String(!!(stale || error || timeout));
      card.fill.style.width = valid ? `${used}%` : '0%';
      if (valid) card.track.setAttribute('aria-valuenow', String(used));
      else card.track.removeAttribute('aria-valuenow');
      card.track.setAttribute('aria-valuetext', valid ? `已用 ${used}%，剩余 ${Math.round((100 - used) * 100) / 100}%${stale || error ? '，旧数据' : ''}` : '尚未同步');
      card.button.title = valid
        ? `${card.name}：已用 ${used}% / 剩余 ${Math.round((100 - used) * 100) / 100}%${info.reset ? `\n${info.reset}` : ''}\n读取时间：${new Date(q.time).toLocaleTimeString()}${srcText}\n${stale || error ? '当前显示缓存值，尚未同步到最新额度。\n' : ''}${error || `每${Math.round(refreshPeriod() / 1000)}秒同步，点击在新标签页查看官方用量页`}`
        : error || (timeout ? '用量未同步，点击在新标签页查看官方用量页' : '正在直接读取官方用量');
    }
    if (refreshBtn) {
      refreshBtn.classList.toggle('busy', requesting);
      refreshBtn.title = q?.time
        ? `立即刷新用量（上次同步 ${new Date(q.time).toLocaleTimeString()}）`
        : '立即刷新用量';
    }
  }

  // ==================== 用量通道 1：官方 Oxygen GraphQL（主力） ====================
  const USAGE_QUERY_ID = '2/r9A7h8PGYFROeibFhACp9h3mHf72UWS3JhgYaQYlPoo=';
  const USAGE_VARIABLES = {
    g1Request: { entrypoints: ['GEMINI_USAGE_SETTINGS_UPGRADE_BANNER', 'GEMINI_USAGE_SETTINGS_AI_CREDITS_UPSELL_CARD', 'GEMINI_USAGE_SETTINGS_UPGRADE_AND_CREDITS_BANNER'] },
    workspaceRequest: { recommendationsForSurfaceRequests: [{ recommendationSurface: { rpOnramp: 'GEMINI_CHAT_USAGE_LIMITS_UPSELL', version: '1' }, maxRecommendationCount: 1 }] }
  };

  function gmRequest(spec) {
    return new Promise((resolve, reject) => {
      const req = GM_xmlhttpRequest({
        ...spec,
        timeout: 15000,
        anonymous: false,
        onload(response) {
          if (response.status !== 200) return reject(new Error(`HTTP ${response.status}`));
          if (new URL(response.finalUrl || spec.url).origin !== new URL(spec.url).origin) {
            return reject(new Error('用量接口发生了登录跳转，请确认当前账号已登录'));
          }
          resolve(response.responseText);
        },
        ontimeout: () => reject(new Error('请求超时')),
        onerror: () => reject(new Error('网络请求失败')),
        onabort: () => reject(new Error('ABORTED'))
      });
      activeAbort = () => { try { req.abort(); } catch {} };
    });
  }

  async function nativeQuotaRequest() {
    const page = typeof unsafeWindow === 'undefined' ? window : unsafeWindow;
    const data = page.WIZ_global_data;
    const read = (compiled, plain) => data?.[compiled] ?? data?.[plain];
    const bridge = page['__bbxboq-bard-web']?.googleApiBridge;
    const timed = promise => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Gemini 登录服务未响应')), 10000);
      Promise.resolve(promise).then(v => { clearTimeout(timer); resolve(v); }, e => { clearTimeout(timer); reject(e); });
    });
    const metadata = bridge?.getBardApplicationMetadataHeader ? await timed(bridge.getBardApplicationMetadataHeader()) : {};
    const meta = new Headers(metadata || {});
    const headers = { Accept: 'application/json' };
    const applicationMetadata = meta.get('x-goog-ext-525001261-bin');
    if (applicationMetadata) headers['x-goog-ext-525001261-bin'] = applicationMetadata;
    const oxygen = read('dSupif', 'oxygenWebchannelUrl_');
    if (typeof oxygen === 'string' && oxygen) {
      const hostName = new URL(oxygen).hostname;
      if (!['webchannel-oxygen.pa.googleapis.com', 'webchannel-oxygen.pa.clients6.google.com'].includes(hostName)) throw new Error('当前 Gemini 用量服务地址不受支持');
      if (!bridge?.getGoogleAuthHeaders) throw new Error('Gemini 登录服务尚未就绪');
      const auth = await timed(bridge.getGoogleAuthHeaders());
      if (typeof auth?.Authorization !== 'string' || !auth.Authorization) throw new Error('未提供当前账号的登录授权');
      headers.Authorization = auth.Authorization;
      if (auth['X-Goog-AuthUser']) headers['X-Goog-AuthUser'] = auth['X-Goog-AuthUser'];
      const serverToken = read('PI9WOb', 'serverToken_');
      if (typeof serverToken === 'string' && serverToken) headers['X-Server-Token'] = serverToken;
      headers['Content-Type'] = 'application/json';
      return {
        method: 'POST',
        url: 'https://oxygen.pa.clients6.google.com/$rpc/gdm.geminiapp.hydrofoil.omakase.OmakaseGateway/ExecuteGraphqlHttp',
        headers,
        data: JSON.stringify({ persistedQueryId: USAGE_QUERY_ID, operationName: 'UsagePageQuery', variablesJson: JSON.stringify(USAGE_VARIABLES), mendelFlags: read('GruApd', 'hydrofoilMendelFlags_') })
      };
    }
    const endpoint = new URL(`${location.origin}${prefix()}/_/BardChatUi/graphql/schemas/GEMINI_WEB_GRAPHQL/executeQuery`);
    endpoint.searchParams.set('query_signature', USAGE_QUERY_ID);
    endpoint.searchParams.set('variables', JSON.stringify(USAGE_VARIABLES));
    for (const name of ['e', 'expflags', 'exprollouts', 'mendeldebug']) {
      const value = new URLSearchParams(location.search).get(name);
      if (value) endpoint.searchParams.set(name, value);
    }
    return { method: 'GET', url: endpoint.href, headers };
  }

  function parseUsageResponse(raw) {
    const text = String(raw).replace(/^\uFEFF/, '').replace(/^\)\]\}'\s*/, '');
    let payload;
    try { payload = JSON.parse(text); } catch { throw new Error('用量接口返回的不是有效 JSON'); }
    let pools = null, serverError = '';
    const visit = (node, depth = 0) => {
      if (depth > 16 || !node || typeof node !== 'object') return;
      if (typeof node.graphqlJson === 'string') {
        try { visit(JSON.parse(node.graphqlJson), depth + 1); } catch {}
        return;
      }
      if (node.error) serverError = String(node.error.message || node.error.status || '服务拒绝了用量请求').slice(0, 180);
      if (Array.isArray(node.pools) && node.pools.some(p => p?.poolType === 'GXU_FIVE_HOURLY') && node.pools.some(p => p?.poolType === 'GXU_WEEKLY')) pools = node.pools;
      if (Array.isArray(node)) node.forEach(value => visit(value, depth + 1));
      else for (const value of Object.values(node)) if (value && typeof value === 'object') visit(value, depth + 1);
    };
    visit(payload);
    if (!pools) throw new Error(serverError || '用量接口未返回 5h/7d 额度池');
    const period = poolType => {
      const pool = pools.find(p => p?.poolType === poolType);
      const ratio = pool.percentageUsed, resetsAt = Date.parse(pool.gxu?.windowRefreshesAt);
      if (typeof ratio !== 'number' || !Number.isFinite(ratio) || ratio < 0 || !Number.isFinite(resetsAt)) throw new Error('用量接口的百分比或重置时间无效');
      return { used: Math.min(100, Math.round(ratio * 100)), reset: `重置时间：${new Date(resetsAt).toLocaleString()}`, resetsAt };
    };
    return { current: period('GXU_FIVE_HOURLY'), weekly: period('GXU_WEEKLY'), time: Date.now(), source: 'official-graphql' };
  }

  async function fetchViaGraphQL() {
    const spec = await nativeQuotaRequest();
    const raw = await gmRequest(spec);
    return parseUsageResponse(raw);
  }

  // ==================== 用量通道 2/3/4：batchexecute RPC + HTML 抠参 + 离屏 iframe（兜底） ====================
  function getWizConfig(win) {
    const target = win || (typeof unsafeWindow === 'undefined' ? window : unsafeWindow);
    const data = target?.WIZ_global_data || {};
    return {
      buildLabel: data.cfb2h || '',
      sessionId: data.FdrFJe || '',
      requestToken: data.SNlM0e || '',
      locale: data.GGcqce || document.documentElement.lang || 'zh-CN'
    };
  }

  const wizReady = cfg => !!(cfg && cfg.buildLabel && cfg.sessionId && cfg.requestToken);

  function extractWizFromHtml(html) {
    if (!html || typeof html !== 'string') return null;
    let cfb2h = '', fdrFJe = '', snlM0e = '', locale = '';
    const wizMatch = html.match(/window\.WIZ_global_data\s*=\s*(\{[\s\S]*?\});/);
    if (wizMatch) {
      try {
        const d = JSON.parse(wizMatch[1]);
        cfb2h = d.cfb2h || ''; fdrFJe = d.FdrFJe || ''; snlM0e = d.SNlM0e || ''; locale = d.GGcqce || '';
      } catch {}
    }
    if (!cfb2h) cfb2h = html.match(/"cfb2h"\s*:\s*"([^"]+)"/)?.[1] || '';
    if (!fdrFJe) fdrFJe = html.match(/"FdrFJe"\s*:\s*"([^"]+)"/)?.[1] || '';
    if (!snlM0e) snlM0e = html.match(/"SNlM0e"\s*:\s*"([^"]+)"/)?.[1] || '';
    if (!locale) locale = html.match(/"GGcqce"\s*:\s*"([^"]+)"/)?.[1] || '';
    return (cfb2h || fdrFJe || snlM0e)
      ? { buildLabel: cfb2h, sessionId: fdrFJe, requestToken: snlM0e, locale: locale || 'zh-CN' }
      : null;
  }

  function parseBatchUsageResponse(text, source = 'batchexecute-rpc') {
    const cleaned = String(text || '').replace(/^\uFEFF/, '').replace(/^\)\]\}'\s*/, '');
    let rpcPayload = null;
    for (const rawLine of cleaned.split('\n')) {
      const line = rawLine.trim();
      if (!line.startsWith('[')) continue;
      try {
        const frame = JSON.parse(line);
        if (!Array.isArray(frame)) continue;
        for (const entry of frame) {
          if (Array.isArray(entry) && entry[0] === 'wrb.fr' && entry[1] === RPC_ID) {
            rpcPayload = JSON.parse(entry[2]);
            break;
          }
        }
        if (rpcPayload) break;
      } catch {}
    }
    const rows = rpcPayload && Array.isArray(rpcPayload[1]) ? rpcPayload[1] : [];
    const parseRow = row => {
      if (!Array.isArray(row)) return null;
      const usedRatio = Number(row[1]);
      if (!Number.isFinite(usedRatio) || usedRatio < 0 || usedRatio > 1) return null;
      const type = Number(row[2]);
      const resetSeconds = Number(row[3]?.[0]?.[0]);
      const resetMicros = Number(row[3]?.[0]?.[1] || 0);
      const resetsAt = Number.isFinite(resetSeconds) ? resetSeconds * 1000 + Math.floor(resetMicros / 1000) : 0;
      return {
        type,
        used: clamp(Math.round(usedRatio * 100), 0, 100),
        reset: resetsAt ? `重置时间：${new Date(resetsAt).toLocaleString()}` : '',
        resetsAt
      };
    };

    const out = { time: Date.now(), source };
    for (const row of rows) {
      const parsed = parseRow(row);
      if (!parsed) continue;
      if (parsed.type === 1) out.current = parsed;
      else if (parsed.type === 2) out.weekly = parsed;
    }
    if (!out.current && !out.weekly && rows.length > 0) {
      const r0 = parseRow(rows[0]), r1 = parseRow(rows[1]);
      if (r0) out.current = r0;
      if (r1) out.weekly = r1;
    }
    if (!out.current && !out.weekly) throw new Error('RPC 未返回有效额度数据');
    return out;
  }

  async function fetchViaBatchRpc(config, acctPrefix, source = 'batchexecute-rpc') {
    if (!wizReady(config)) throw new Error('WIZ 参数未就绪');
    const sourcePaths = [`${acctPrefix}/usage`, `${acctPrefix}/app`];
    const endpoint = `${location.origin}${acctPrefix}/_/BardChatUi/data/batchexecute`;
    let lastErr;
    for (const sp of sourcePaths) {
      const ac = new AbortController();
      activeAbort = () => ac.abort();
      const timer = setTimeout(() => ac.abort(), 12000);
      try {
        const query = new URLSearchParams({
          rpcids: RPC_ID,
          'source-path': sp,
          bl: config.buildLabel,
          'f.sid': config.sessionId,
          hl: config.locale || 'zh-CN',
          _reqid: String(Math.floor(100000 + Math.random() * 9000000)),
          rt: 'c'
        });
        const body = new URLSearchParams({
          'f.req': JSON.stringify([[[RPC_ID, '[]', null, 'generic']]]),
          at: config.requestToken
        });
        const res = await fetch(`${endpoint}?${query}`, {
          method: 'POST',
          credentials: 'include',
          signal: ac.signal,
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
            'X-Same-Domain': '1'
          },
          body: body.toString()
        });
        if (!res.ok) throw new Error(`RPC HTTP ${res.status}`);
        const text = await res.text();
        return parseBatchUsageResponse(text, source);
      } catch (e) {
        lastErr = e;
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastErr || new Error('RPC 请求失败');
  }

  async function fetchViaUsageHtml(acctPrefix) {
    const cached = usageTokenCacheMap.get(acctPrefix);
    if (cached && Date.now() - cached.fetchedAt < USAGE_TOKEN_TTL_MS && wizReady(cached.config)) {
      try {
        return await fetchViaBatchRpc(cached.config, acctPrefix, 'html-rpc');
      } catch {
        usageTokenCacheMap.delete(acctPrefix);
      }
    }
    const ac = new AbortController();
    activeAbort = () => ac.abort();
    const timer = setTimeout(() => ac.abort(), 8000);
    let html = '';
    try {
      const res = await fetch(`${location.origin}${acctPrefix}/usage?pageId=none&t=${Date.now()}`, {
        credentials: 'include',
        signal: ac.signal,
        headers: { Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' }
      });
      if (!res.ok) throw new Error(`HTML HTTP ${res.status}`);
      html = await res.text();
    } finally {
      clearTimeout(timer);
    }
    if (html.includes(RPC_ID)) {
      try { return parseBatchUsageResponse(html, 'html-rpc'); } catch {}
    }
    const extracted = extractWizFromHtml(html);
    const pageCfg = getWizConfig();
    const merged = {
      buildLabel: extracted?.buildLabel || pageCfg.buildLabel,
      sessionId: extracted?.sessionId || pageCfg.sessionId,
      requestToken: extracted?.requestToken || pageCfg.requestToken,
      locale: extracted?.locale || pageCfg.locale
    };
    if (!wizReady(merged)) throw new Error('未能从 /usage 提取有效 Token');
    usageTokenCacheMap.set(acctPrefix, { config: merged, fetchedAt: Date.now() });
    return await fetchViaBatchRpc(merged, acctPrefix, 'html-rpc');
  }

  function fetchViaHiddenIframe(acctPrefix) {
    return new Promise((resolve, reject) => {
      const iframe = document.createElement('iframe');
      iframe.setAttribute('aria-hidden', 'true');
      iframe.tabIndex = -1;
      iframe.style.cssText = 'position:fixed;left:-9999px;top:0;width:800px;height:600px;opacity:0;pointer-events:none;border:0;';
      iframe.src = `${location.origin}${acctPrefix}/usage?pageId=none&t=${Date.now()}`;

      let settled = false, pollTimer = 0;
      const started = Date.now();
      const cleanup = () => {
        clearInterval(pollTimer);
        try { iframe.remove(); } catch {}
      };
      const done = (ok, val) => {
        if (settled) return;
        settled = true;
        cleanup();
        ok ? resolve(val) : reject(val);
      };
      activeAbort = () => done(false, new Error('ABORTED'));

      const poll = async () => {
        if (settled) return;
        try {
          const win = iframe.contentWindow;
          const doc = iframe.contentDocument;
          if (win) {
            const cfg = getWizConfig(win);
            if (wizReady(cfg)) {
              try {
                const rpcVal = await fetchViaBatchRpc(cfg, acctPrefix, 'iframe-rpc');
                return done(true, rpcVal);
              } catch {}
            }
          }
          if (doc) {
            const exact = parseQuota(doc);
            if (exact) { exact.source = 'iframe-scrape'; return done(true, exact); }
            const fuzzy = scrapeQuotaFuzzy(doc);
            if (fuzzy) return done(true, fuzzy);
          }
          if (Date.now() - started >= IFRAME_SCRAPE_MAX_MS) {
            done(false, new Error('离屏兜底读取超时'));
          }
        } catch {
          if (Date.now() - started >= IFRAME_SCRAPE_MAX_MS) {
            done(false, new Error('离屏兜底访问失败'));
          }
        }
      };

      iframe.addEventListener('load', () => {
        poll();
        pollTimer = setInterval(poll, 350);
      });
      iframe.addEventListener('error', () => done(false, new Error('离屏 iframe 加载失败')));
      setTimeout(() => { if (!settled) poll(); }, IFRAME_SCRAPE_MAX_MS + 100);
      (document.body || document.documentElement).appendChild(iframe);
    });
  }

  // ==================== 用量调度（4 级自动降级） ====================
  async function refreshQuota(force = false) {
    if (document.hidden || requesting || (!force && Date.now() < nextFetch) || Date.now() - lastLaunch < 5000) return;
    const requestAccount = prefix();
    const period = refreshPeriod();
    lastLaunch = Date.now();
    requesting = true;
    nextFetch = Date.now() + period;
    renderQuota();

    const finish = (value, error) => {
      activeAbort = null;
      requesting = false;
      if (prefix() !== requestAccount) { nextFetch = 0; renderQuota(); return; }
      if (value) {
        failures = 0;
        GM_setValue(key('quota'), value);
        GM_setValue(key('error'), '');
        nextFetch = Date.now() + period;
      } else {
        failures++;
        GM_setValue(key('error'), error);
        nextFetch = Date.now() + Math.min(300000, period * 2 ** Math.min(failures - 1, 4));
      }
      renderQuota();
    };

    if (/\/usage\/?$/.test(location.pathname)) {
      const value = parseQuota(document);
      if (value) { finish(value, ''); return; }
    }

    const stillValid = () => active() && prefix() === requestAccount;
    const errors = [];

    try {
      const val = await fetchViaGraphQL();
      if (!stillValid()) { requesting = false; nextFetch = 0; return; }
      return finish(val, '');
    } catch (e) {
      if (e.message === 'ABORTED' || !stillValid()) { requesting = false; return; }
      errors.push(`GraphQL:${e.message}`);
    }

    try {
      const val = await fetchViaBatchRpc(getWizConfig(), requestAccount, 'batchexecute-rpc');
      if (!stillValid()) { requesting = false; nextFetch = 0; return; }
      return finish(val, '');
    } catch (e) {
      if (e.message === 'ABORTED' || !stillValid()) { requesting = false; return; }
      errors.push(`RPC:${e.message}`);
    }

    try {
      const val = await fetchViaUsageHtml(requestAccount);
      if (!stillValid()) { requesting = false; nextFetch = 0; return; }
      return finish(val, '');
    } catch (e) {
      if (e.message === 'ABORTED' || !stillValid()) { requesting = false; return; }
      errors.push(`HTML:${e.message}`);
    }

    try {
      const val = await fetchViaHiddenIframe(requestAccount);
      if (!stillValid()) { requesting = false; nextFetch = 0; return; }
      return finish(val, '');
    } catch (e) {
      if (e.message === 'ABORTED' || !stillValid()) { requesting = false; return; }
      errors.push(`Iframe:${e.message}`);
    }

    finish(null, `所有通道均失败（${errors[0]}）`);
  }

  function observeAccount() {
    for (const id of listeners) GM_removeValueChangeListener(id);
    listeners = ['quota', 'error'].map(name => GM_addValueChangeListener(key(name), () => renderQuota()));
  }

  function schedule() {
    if (mountTimer) return;
    mountTimer = setTimeout(() => { mountTimer = 0; place(); }, 120);
  }

  new MutationObserver(records => {
    updatePickerHints();
    if (records.every(r => r.target === host || host?.contains(r.target))) return;
    if (!busy) renderLevels();
    schedule();
  }).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['aria-label', 'aria-checked', 'aria-expanded', 'aria-controls', 'data-visible'] });

  const markUserModelAction = target => {
    const menu = rootMenu();
    if (!menu || !menu.contains(target)) return;
    const trigger = thinkTrigger();
    const linked = trigger ? document.getElementById(trigger.getAttribute('aria-controls') || '') : null;
    if (target !== trigger && !trigger?.contains(target) && !linked?.contains(target)) {
      pendingModelSaveUntil = Date.now() + 3000;
    }
  };

  document.addEventListener('click', e => {
    if (!e.isTrusted || busy) return;
    markUserModelAction(e.target);
  }, true);

  document.addEventListener('pointerover', e => {
    const button = picker();
    if (!e.isTrusted || busy || !button || !(e.target === button || button.contains(e.target))) return;
    suppressPickerHint = false;
    updatePickerHints();
  }, true);

  document.addEventListener('keydown', e => {
    if (!e.isTrusted || busy) return;
    if (['Enter', ' '].includes(e.key)) markUserModelAction(e.target);
    if (['Tab', 'Enter', ' '].includes(e.key)) {
      suppressPickerHint = false;
      updatePickerHints();
    }
  }, true);

  function registerMenus() {
    if (typeof GM_registerMenuCommand !== 'function') return;
    if (typeof GM_unregisterMenuCommand === 'function') {
      for (const id of menuCmdIds) { try { GM_unregisterMenuCommand(id); } catch {} }
    }
    menuCmdIds = [];
    const canRefreshMenu = typeof GM_unregisterMenuCommand === 'function';
    const add = (label, fn) => {
      const id = GM_registerMenuCommand(label, () => { fn(); if (canRefreshMenu) registerMenus(); });
      if (id !== undefined && id !== null) menuCmdIds.push(id);
    };
    add('立即刷新用量', () => { nextFetch = 0; refreshQuota(true); });
    add(`思考等级快捷按钮：${getCfg('showLevels', true) ? '开' : '关'}（点击切换）`, () => {
      setCfg('showLevels', !getCfg('showLevels', true));
      signature = '';
      place();
    });
    add(`自动恢复模型/思考等级：${getCfg('autoRestore', true) ? '开' : '关'}（点击切换）`, () => {
      setCfg('autoRestore', !getCfg('autoRestore', true));
    });
    add(`用量刷新间隔：${Math.round(refreshPeriod() / 1000)} 秒（点击切换）`, () => {
      const cur = Math.round(refreshPeriod() / 1000);
      const nextSec = INTERVAL_OPTIONS[(INTERVAL_OPTIONS.indexOf(cur) + 1) % INTERVAL_OPTIONS.length];
      setCfg('intervalSec', nextSec);
      nextFetch = 0;
      refreshQuota(true);
    });
  }

  function schedulePostSendRefresh() {
    sendRefreshTimers.forEach(clearTimeout);
    // 避开 refreshQuota 的 5 秒最小间隔限制，并覆盖流式响应落账时间
    sendRefreshTimers = [6000, 16000].map(ms => setTimeout(() => {
      if (!document.hidden) refreshQuota(true);
    }, ms));
  }

  function isSendButton(target) {
    const btn = target?.closest?.('button, [role="button"]');
    if (!btn || btn.disabled || btn.getAttribute('aria-disabled') === 'true') return false;
    const label = (btn.getAttribute('aria-label') || '').trim();
    return btn.matches('.send-button, [data-test-id="send-button"]') || /^(发送|傳送|Send|Send message)$/i.test(label);
  }

  observeAccount();
  registerMenus();
  place();
  refreshQuota();

  setInterval(() => {
    if (checkAccountChange()) schedule();
    if (!document.hidden) {
      refreshQuota();
      renderQuota();
    }
  }, 5000);

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      schedule();
      refreshQuota(true);
    }
  });

  window.addEventListener('resize', schedule);

  document.addEventListener('keydown', e => {
    if (!e.isTrusted || e.key !== 'Enter' || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
    const box = e.target.closest?.('[contenteditable="true"],textarea,[role="textbox"]');
    if (!box) return;
    const text = ('value' in box ? box.value : box.innerText) || '';
    if (text.trim()) schedulePostSendRefresh();
  }, true);

  document.addEventListener('click', e => {
    if (e.isTrusted && isSendButton(e.target)) schedulePostSendRefresh();
  }, true);

  window.addEventListener('pagehide', () => {
    controller.abort();
    activeAbort?.();
    sendRefreshTimers.forEach(clearTimeout);
  });

  // 从 bfcache 恢复时 controller 已被中止，需要重建并恢复监听与同步
  window.addEventListener('pageshow', e => {
    if (!e.persisted) return;
    controller = new AbortController();
    lastLaunch = 0;
    nextFetch = 0;
    signature = '';
    observeAccount();
    schedule();
    refreshQuota(true);
  });
})();