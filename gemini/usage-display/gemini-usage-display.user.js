// ==UserScript==
// @name         Gemini 实时用量与模型记忆
// @namespace    https://github.com/i-square/userscripts-hub
// @version      0.2.2
// @author       https://github.com/i-square
// @description  在 Gemini 输入框右侧悬浮显示 5h/7d 实时用量圆环，支持多通道自动降级取数、手动刷新与刷新间隔配置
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
  if (window.top !== window.self || document.getElementById('gq2-host')) return;

  const PERIOD_OPTIONS = [30, 60, 180, 300];
  const RPC_ID = 'jSf9Qc';
  const USAGE_TOKEN_TTL_MS = 5 * 60 * 1000;
  const IFRAME_SCRAPE_MAX_MS = 6000;
  const RING_R = 18;
  const RING_C = +(2 * Math.PI * RING_R).toFixed(3);

  const prefix = () => location.pathname.match(/^\/u\/\d+/)?.[0] || '';
  const key = name => `gq2:${prefix()}:${name}`;
  const usageUrl = () => `${location.origin}${prefix()}/usage`;
  const $ = (s, r = document) => r.querySelector(s);
  const all = (s, r = document) => [...r.querySelectorAll(s)];
  const txt = e => (e?.textContent || '').replace(/\s+/g, ' ').trim();
  const clamp = (v, min, max) => Math.min(max, Math.max(min, v));
  const shown = e => !!e?.isConnected && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
  const getCfg = (name, def) => GM_getValue(`gq2:cfg:${name}`, def);
  const setCfg = (name, val) => GM_setValue(`gq2:cfg:${name}`, val);
  const refreshPeriod = () => (Number(getCfg('intervalSec', 30)) || 30) * 1000;

  const SOURCE_LABELS = {
    'official-graphql': 'GraphQL 主通道',
    'batchexecute-rpc': 'RPC 兜底通道',
    'html-rpc': 'HTML Token + RPC 兜底',
    'iframe-rpc': '离屏 Token + RPC 兜底',
    'dom-parse': '官方用量页直读'
  };

  let host, quotaBox, refreshBtn;
  let quotaCards = [];
  let panelObserver, observedBox = null;
  let account = prefix(), listeners = [];
  let activeAbort = null, requesting = false, manualRefreshing = false, nextFetch = 0, lastLaunch = 0, failures = 0, generation = 0;
  let mountTimer = 0, sendRefreshTimers = [], menuCmdIds = [], lastResetRefetch = 0;
  const usageTokenCacheMap = new Map();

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

  function panel() {
    host = document.createElement('div');
    host.id = 'gq2-host';
    const shadow = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = `
      :host {display:block;position:fixed;left:0;top:0;margin:0;padding:0;width:max-content;z-index:45;font:12px/1.3 "Google Sans",Roboto,Arial,sans-serif;color:var(--gem-sys-color--on-surface,#444746);color-scheme:light dark;pointer-events:auto}
      .card {display:flex;align-items:center;gap:8px;padding:7px 10px;box-sizing:border-box;border:1px solid color-mix(in srgb,currentColor 12%,transparent);border-radius:14px;background:var(--gem-sys-color--surface,#fff);box-shadow:0 4px 16px rgba(0,0,0,.08),0 1px 3px rgba(0,0,0,.06)}
      .quota {display:flex;align-items:center;gap:8px;font-variant-numeric:tabular-nums;white-space:nowrap}
      .quota .quota-card {display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;padding:2px 4px;border:0;border-radius:8px;background:transparent;color:inherit;font:inherit;cursor:pointer;--bar-color:#67a76f;line-height:1.2}
      .quota .quota-card:hover {background:color-mix(in srgb,currentColor 6%,transparent)}
      .quota .quota-card[data-state="warning"] {--bar-color:#b66c0d}
      .quota .quota-card[data-state="critical"] {--bar-color:#cb5058}
      .quota .quota-card[data-stale="true"] {opacity:.55}
      .ring-box {position:relative;width:44px;height:44px;display:block}
      .ring-svg {width:44px;height:44px;display:block}
      .ring-track {fill:none;stroke:color-mix(in srgb,currentColor 14%,transparent);stroke-width:4}
      .ring-fill {fill:none;stroke:var(--bar-color);stroke-width:4;stroke-linecap:round;transform:rotate(-90deg);transform-origin:22px 22px;transition:stroke-dashoffset .3s ease}
      .quota-value {position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font-size:10px;font-weight:600;color:var(--bar-color);letter-spacing:-.2px}
      .quota .quota-card[data-state="pending"] .quota-value {color:inherit;opacity:.55;font-weight:400}
      .quota-sub {display:inline-flex;align-items:center;gap:2px;height:12px;font-size:10px;line-height:12px;opacity:.72}
      .clock-icon {width:10px;height:10px;flex:none;stroke:currentColor;fill:none;stroke-width:1.8;stroke-linecap:round}
      .quota-refresh {display:inline-flex;align-items:center;justify-content:center;padding:0;margin:0;min-width:26px;width:26px;height:26px;border:0;border-radius:50%;background:transparent;color:inherit;font:inherit;cursor:pointer;opacity:.48;transition:opacity .2s ease,background-color .2s ease,color .2s ease}
      .quota-refresh:hover {opacity:1;background:color-mix(in srgb,currentColor 8%,transparent);color:#1a73e8}
      .quota-refresh:focus-visible {outline:2px solid #1a73e8;outline-offset:1px;opacity:1}
      .quota-refresh svg {width:16px;height:16px;display:block;fill:currentColor;transform-origin:50% 50%}
      .quota-refresh.busy {opacity:.85;pointer-events:none}
      .quota-refresh.busy svg {animation:gq2-spin .9s linear infinite;will-change:transform}
      @keyframes gq2-spin {from {transform:rotate(0deg)} to {transform:rotate(360deg)}}
      @media(prefers-color-scheme:dark) {
        :host {color:var(--gem-sys-color--on-surface,#c4c7c5)}
        .card {background:var(--gem-sys-color--surface,#1e1f20);box-shadow:0 4px 16px rgba(0,0,0,.32),0 1px 3px rgba(0,0,0,.24)}
        .quota .quota-card {--bar-color:#80c58a}
        .quota .quota-card[data-state="warning"] {--bar-color:#f1bd68}
        .quota .quota-card[data-state="critical"] {--bar-color:#f28b82}
        .quota-refresh:hover {color:#8ab4f8}
      }
      @media(prefers-reduced-motion:reduce) {.ring-fill {transition:none}.quota-refresh.busy {animation:none}}
    `;

    const wrap = document.createElement('div');
    wrap.className = 'card';
    quotaBox = document.createElement('div');
    quotaBox.className = 'quota';
    const NS = 'http://www.w3.org/2000/svg';
    quotaCards = [['current', '当前周期'], ['weekly', '本周']].map(([period, name]) => {
      const button = makeButton('', () => window.open(usageUrl(), '_blank', 'noopener'), '在新标签页查看官方用量详情');
      button.className = 'quota-card';
      button.dataset.period = period;
      button.dataset.state = 'pending';
      const ringBox = document.createElement('span');
      ringBox.className = 'ring-box';
      ringBox.setAttribute('role', 'progressbar');
      ringBox.setAttribute('aria-label', `${name}剩余额度`);
      ringBox.setAttribute('aria-valuemin', '0');
      ringBox.setAttribute('aria-valuemax', '100');
      ringBox.setAttribute('aria-valuetext', '正在同步');
      const svg = document.createElementNS(NS, 'svg');
      svg.setAttribute('viewBox', '0 0 44 44');
      svg.setAttribute('class', 'ring-svg');
      svg.setAttribute('aria-hidden', 'true');
      const track = document.createElementNS(NS, 'circle');
      track.setAttribute('class', 'ring-track');
      track.setAttribute('cx', '22');
      track.setAttribute('cy', '22');
      track.setAttribute('r', String(RING_R));
      const fill = document.createElementNS(NS, 'circle');
      fill.setAttribute('class', 'ring-fill');
      fill.setAttribute('cx', '22');
      fill.setAttribute('cy', '22');
      fill.setAttribute('r', String(RING_R));
      fill.setAttribute('stroke-dasharray', String(RING_C));
      fill.setAttribute('stroke-dashoffset', String(RING_C));
      const value = document.createElement('span');
      value.className = 'quota-value';
      value.textContent = '—';
      svg.append(track, fill);
      ringBox.append(svg, value);
      const sub = document.createElement('span');
      sub.className = 'quota-sub';
      const clock = document.createElementNS(NS, 'svg');
      clock.setAttribute('viewBox', '0 0 12 12');
      clock.setAttribute('class', 'clock-icon');
      clock.setAttribute('aria-hidden', 'true');
      const clockFace = document.createElementNS(NS, 'circle');
      clockFace.setAttribute('cx', '6');
      clockFace.setAttribute('cy', '6');
      clockFace.setAttribute('r', '4.6');
      const clockHand = document.createElementNS(NS, 'path');
      clockHand.setAttribute('d', 'M6 3.3V6l1.8 1.1');
      clock.append(clockFace, clockHand);
      const subText = document.createElement('span');
      subText.textContent = period === 'current' ? '5h' : '7d';
      sub.append(clock, subText);
      button.append(ringBox, sub);
      return { period, name, windowLabel: period === 'current' ? '5h' : '7d', button, value, track: ringBox, fill, subText };
    });
    quotaCards.forEach(card => quotaBox.append(card.button));
    refreshBtn = makeButton('', () => refreshQuota(true, true), '立即刷新用量');
    refreshBtn.className = 'quota-refresh';
    refreshBtn.setAttribute('aria-label', '立即刷新用量');
    const refreshIcon = document.createElementNS(NS, 'svg');
    refreshIcon.setAttribute('viewBox', '0 0 24 24');
    refreshIcon.setAttribute('aria-hidden', 'true');
    const refreshPath = document.createElementNS(NS, 'path');
    refreshPath.setAttribute('d', 'M17.65 6.35C16.2 4.9 14.21 4 12 4c-4.42 0-7.99 3.58-7.99 8s3.57 8 7.99 8c3.73 0 6.84-2.55 7.73-6h-2.08c-.82 2.33-3.04 4-5.65 4-3.31 0-6-2.69-6-6s2.69-6 6-6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z');
    refreshIcon.append(refreshPath);
    refreshBtn.append(refreshIcon);
    wrap.append(quotaBox, refreshBtn);
    shadow.append(style, wrap);

    host.addEventListener('click', e => e.stopPropagation());
    host.addEventListener('pointerdown', e => e.stopPropagation());
    if (typeof ResizeObserver === 'function') {
      panelObserver = new ResizeObserver(() => positionPanel());
      panelObserver.observe(host);
    }
  }

  function composerBox() {
    const textbox = all('[role="textbox"][contenteditable="true"],textarea').find(shown);
    if (!textbox) return null;
    const field = textbox.closest('.text-input-field') || textbox;
    const form = textbox.closest('form');
    const area = field.closest('input-area-v2') || field.closest('fieldset');
    const outer = form || area || field;
    const r = outer?.getBoundingClientRect();
    if (r && r.width >= 240 && r.height <= 360) return outer;
    const ar = area?.getBoundingClientRect();
    if (ar && ar.width >= 200) return area;
    return field;
  }

  function positionPanel() {
    if (!host) return;
    const box = getCfg('visible', true) ? composerBox() : null;
    if (!box || !box.isConnected || !shown(box)) { host.style.display = 'none'; return; }
    const rect = box.getBoundingClientRect();
    if (!rect.width || rect.bottom < 0 || rect.top > window.innerHeight) { host.style.display = 'none'; return; }
    if (host.parentNode !== document.body) document.body.appendChild(host);
    const pr = host.getBoundingClientRect();
    const pw = pr.width || 126, ph = pr.height || 64;
    const maxLeft = window.innerWidth - pw - 10;
    if (maxLeft < rect.right + 4) { host.style.display = 'none'; return; }
    const left = Math.min(Math.round(rect.right + 14), Math.round(maxLeft));
    const top = Math.round(clamp(rect.top + (rect.height - ph) / 2, 8, Math.max(8, window.innerHeight - ph - 8)));
    host.style.display = 'block';
    if (host.style.left !== `${left}px`) host.style.left = `${left}px`;
    if (host.style.top !== `${top}px`) host.style.top = `${top}px`;

    if (typeof ResizeObserver === 'function' && observedBox !== box) {
      if (observedBox) panelObserver.unobserve(observedBox);
      panelObserver.observe(box);
      observedBox = box;
    }
  }

  function formatCountdown(resetsAt) {
    const ms = resetsAt - Date.now();
    if (!Number.isFinite(ms) || ms <= 0) return { compact: '重置中', full: '即将重置' };
    const totalMin = Math.max(1, Math.ceil(ms / 60000));
    const d = Math.floor(totalMin / 1440), h = Math.floor((totalMin % 1440) / 60), m = totalMin % 60;
    if (d > 0) return { compact: h ? `${d}d${h}h` : `${d}d`, full: `${d}天${h ? h + '小时' : ''}` };
    if (h > 0) return { compact: `${h}h${m}m`, full: `${h}小时${m ? m + '分' : ''}` };
    return { compact: `${m}m`, full: `${m}分钟` };
  }

  function renderQuota() {
    if (!quotaBox) return;
    const q = GM_getValue(key('quota'), null), error = GM_getValue(key('error'), '');
    const stale = q && Date.now() - q.time > 90_000;
    const timeout = !q && lastLaunch && Date.now() - lastLaunch > 25_000;
    const srcText = q?.source ? `\n数据来源：${SOURCE_LABELS[q.source] || q.source}` : '';
    for (const card of quotaCards) {
      const info = q?.[card.period], used = info?.used;
      const valid = typeof used === 'number' && Number.isFinite(used) && used >= 0 && used <= 100;
      const remaining = valid ? Math.round((100 - used) * 100) / 100 : 0;
      const resetsAt = Number(info?.resetsAt);
      let countdownText = '', cdLine = '';
      if (valid && Number.isFinite(resetsAt) && resetsAt > 0) {
        const cd = formatCountdown(resetsAt);
        countdownText = cd.compact;
        cdLine = `\n距重置：${cd.full}${info.reset ? `（${info.reset.replace(/^重置时间：/, '')}）` : ''}`;
        if (resetsAt <= Date.now() && Date.now() - lastResetRefetch > 60_000) {
          lastResetRefetch = Date.now();
          setTimeout(() => { nextFetch = 0; refreshQuota(true); }, 3000);
        }
      } else {
        countdownText = card.windowLabel;
        if (info?.reset) cdLine = `\n${info.reset}`;
      }
      card.subText.textContent = countdownText;
      card.button.dataset.state = !valid ? 'pending' : remaining <= 5 ? 'critical' : remaining <= 20 ? 'warning' : 'normal';
      card.value.textContent = valid ? `${remaining}%` : '—';
      card.button.dataset.stale = String(!!(stale || error || timeout));
      card.fill.style.strokeDashoffset = String(valid ? +(RING_C * (1 - remaining / 100)).toFixed(3) : RING_C);
      if (valid) card.track.setAttribute('aria-valuenow', String(remaining));
      else card.track.removeAttribute('aria-valuenow');
      card.track.setAttribute('aria-valuetext', valid ? `剩余 ${remaining}%，已用 ${used}%${stale || error ? '，旧数据' : ''}` : '尚未同步');
      card.button.title = valid
        ? `${card.name}（${card.windowLabel}）：剩余 ${remaining}%（已用 ${used}%）${cdLine}\n读取时间：${new Date(q.time).toLocaleTimeString()}${srcText}\n${stale || error ? '当前显示缓存值，尚未同步到最新额度。\n' : ''}${error || `每${Math.round(refreshPeriod() / 1000)}秒同步，点击在新标签页查看官方用量页`}`
        : error || (timeout ? '用量未同步，点击在新标签页查看官方用量页' : '正在直接读取官方用量');
    }
    if (refreshBtn) {
      refreshBtn.classList.toggle('busy', manualRefreshing);
      refreshBtn.title = q?.time
        ? `立即刷新用量（上次同步 ${new Date(q.time).toLocaleTimeString()}）`
        : '立即刷新用量';
    }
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

  // ==================== 用量通道 2/3/4：batchexecute RPC + HTML 抠参 + 离屏 iframe ====================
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

      let settled = false, pollTimer = 0, maxTimer = 0;
      const cleanup = () => {
        clearInterval(pollTimer);
        clearTimeout(maxTimer);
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
              try { return done(true, await fetchViaBatchRpc(cfg, acctPrefix, 'iframe-rpc')); } catch {}
            }
          }
          if (doc) {
            const exact = parseQuota(doc);
            if (exact) return done(true, { ...exact, source: 'dom-parse' });
          }
        } catch {}
      };

      iframe.addEventListener('load', () => {
        poll();
        pollTimer = setInterval(poll, 400);
      });
      iframe.addEventListener('error', () => done(false, new Error('离屏 iframe 加载失败')));
      maxTimer = setTimeout(() => done(false, new Error('离屏兜底读取超时')), IFRAME_SCRAPE_MAX_MS);
      (document.body || document.documentElement).appendChild(iframe);
    });
  }

  // ==================== 用量调度（4 级自动降级） ====================
  async function refreshQuota(force = false, manual = false) {
    if (!getCfg('visible', true) || document.hidden || requesting || (!force && Date.now() < nextFetch) || Date.now() - lastLaunch < (manual ? 1500 : 5000)) return;
    const requestAccount = prefix();
    const gen = generation;
    const period = refreshPeriod();
    lastLaunch = Date.now();
    requesting = true;
    manualRefreshing = manual;
    nextFetch = Date.now() + period;
    renderQuota();

    const stillValid = () => generation === gen && prefix() === requestAccount;
    const finish = (value, error) => {
      activeAbort = null;
      requesting = manualRefreshing = false;
      if (!stillValid()) { nextFetch = 0; renderQuota(); return; }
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

    const channels = [
      ['GraphQL', () => fetchViaGraphQL()],
      ['RPC', () => fetchViaBatchRpc(getWizConfig(), requestAccount, 'batchexecute-rpc')],
      ['HTML', () => fetchViaUsageHtml(requestAccount)],
      ['Iframe', () => fetchViaHiddenIframe(requestAccount)]
    ];
    const errors = [];
    for (const [name, run] of channels) {
      try {
        const val = await run();
        if (!stillValid()) { requesting = manualRefreshing = false; activeAbort = null; renderQuota(); return; }
        finish(val, '');
        return;
      } catch (e) {
        if (!stillValid()) { requesting = manualRefreshing = false; activeAbort = null; renderQuota(); return; }
        errors.push(`${name}:${e?.message || e}`);
      }
    }
    finish(null, `所有通道均失败（${errors[0] || '未知错误'}）`);
  }

  function observeAccount() {
    for (const id of listeners) GM_removeValueChangeListener(id);
    listeners = ['quota', 'error'].map(name => GM_addValueChangeListener(key(name), () => renderQuota()));
  }

  function checkAccountChange() {
    const cur = prefix();
    if (account === cur) return false;
    generation++;
    activeAbort?.();
    activeAbort = null;
    account = cur;
    lastLaunch = 0;
    nextFetch = 0;
    failures = 0;
    requesting = manualRefreshing = false;
    observeAccount();
    renderQuota();
    return true;
  }

  function schedule() {
    if (mountTimer) return;
    mountTimer = setTimeout(() => { mountTimer = 0; positionPanel(); }, 120);
  }

  function schedulePostSendRefresh() {
    sendRefreshTimers.forEach(clearTimeout);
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
    add('立即刷新用量', () => { lastLaunch = 0; nextFetch = 0; refreshQuota(true, true); });
    add(`悬浮额度面板：${getCfg('visible', true) ? '显示' : '隐藏'}（点击切换）`, () => {
      setCfg('visible', !getCfg('visible', true));
      positionPanel();
      if (getCfg('visible', true)) { nextFetch = 0; refreshQuota(true); }
    });
    add(`用量刷新间隔：${Math.round(refreshPeriod() / 1000)} 秒（点击切换）`, () => {
      const cur = Math.round(refreshPeriod() / 1000);
      const nextSec = PERIOD_OPTIONS[(PERIOD_OPTIONS.indexOf(cur) + 1) % PERIOD_OPTIONS.length];
      setCfg('intervalSec', nextSec);
      nextFetch = 0;
      refreshQuota(true);
    });
  }

  new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style'] });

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

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      schedule();
      refreshQuota(true);
    }
  });

  window.addEventListener('resize', positionPanel);
  window.addEventListener('scroll', positionPanel, { capture: true, passive: true });

  window.addEventListener('pagehide', () => {
    generation++;
    activeAbort?.();
    activeAbort = null;
    requesting = manualRefreshing = false;
    sendRefreshTimers.forEach(clearTimeout);
  });

  window.addEventListener('pageshow', e => {
    if (!e.persisted) return;
    lastLaunch = 0;
    nextFetch = 0;
    requesting = manualRefreshing = false;
    observeAccount();
    schedule();
    refreshQuota(true);
  });

  setInterval(() => {
    if (checkAccountChange()) schedule();
    if (!document.hidden) {
      positionPanel();
      refreshQuota();
      renderQuota();
    }
  }, 5000);

  panel();
  observeAccount();
  registerMenus();
  positionPanel();
  refreshQuota();
  renderQuota();
})();
