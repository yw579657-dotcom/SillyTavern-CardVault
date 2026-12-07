/**
 * 卡库（冷热分离）—— 酒馆前端扩展
 * =================================
 * 在「角色管理」面板的按钮行里加一个 🗄 图标：
 *   - 点开能看到冷库里有哪些卡（封面 + 名字 + 作者 + 体积 + 入库时间）
 *   - 点「↑ 取回」把卡搬回 characters，酒馆列表**不用刷新页面**就出现
 *   - 下拉选一张热卡点「↓ 存入」，把它搬进冷库，列表里立刻消失
 *   - 「扫描从未聊过的卡」可以批量搬走（先预览，再确认）
 *
 * 服务端能力由 plugins/card-vault/index.mjs 提供，路径 /api/plugins/card-vault/*
 */

import {
    getRequestHeaders,
    getCharacters,
    printCharacters,
    characters,
    selectCharacterById,
} from '../../../../script.js';

const API = '/api/plugins/card-vault';
/* 2026-12-06：60 → 24。手机首屏一屏 4×3=12 张，24 张覆盖两屏；
 * 每页 60 张 = 60 个缩略图请求，实测经 CF 隧道要 2.4-3.3 s，降到 24 首屏约 1 s。 */
const PAGE_SIZE = 24;

const state = {
    status: null,
    total: 0,
    items: [],
    offset: 0,
    q: '',
    sort: 'frozen',
    busy: false,
    scanPreview: null,
    tab: 'cold', // 'cold' | 'hot'
};

/* ------------------------------------------------------------------ */
/* 小工具                                                              */
/* ------------------------------------------------------------------ */

function esc(s) {
    return String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function fmtBytes(n) {
    if (!n) return '0 B';
    const u = ['B', 'KB', 'MB', 'GB'];
    let i = 0;
    let v = n;
    while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
    return `${v.toFixed(v >= 100 || i === 0 ? 0 : 1)} ${u[i]}`;
}

function fmtDate(ms) {
    if (!ms) return '—';
    const d = new Date(ms);
    const p = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function notify(msg, type = 'info') {
    if (typeof toastr !== 'undefined') {
        const fn = toastr[type] || toastr.info;
        fn(String(msg));
    } else {
        console.log('[卡库]', msg);
    }
}

async function apiGet(pathname) {
    const res = await fetch(`${API}${pathname}`, { headers: getRequestHeaders() });
    if (!res.ok) {
        let msg = `HTTP ${res.status}`;
        try { const j = await res.json(); msg = j.error || msg; } catch { /* ignore */ }
        throw new Error(msg);
    }
    return res.json();
}

async function apiPost(pathname, body) {
    const res = await fetch(`${API}${pathname}`, {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify(body ?? {}),
    });
    if (!res.ok) {
        let msg = `HTTP ${res.status}`;
        try { const j = await res.json(); msg = j.error || msg; } catch { /* ignore */ }
        throw new Error(msg);
    }
    return res.json();
}

/* ------------------------------------------------------------------ */
/* 按钮注入                                                            */
/* ------------------------------------------------------------------ */

function injectButton() {
    const bar = document.getElementById('rm_print_characters_pagination');
    if (!bar) return false;
    if (document.getElementById('cv_open_btn')) return true;

    const btn = document.createElement('i');
    btn.id = 'cv_open_btn';
    btn.className = 'fa-solid fa-box-archive menu_button';
    btn.title = '卡库（冷热分离）\n冷库里的卡不参与加载、不占内存、不拖慢列表。\n点开可以存取，取回后列表自动刷新。';
    btn.addEventListener('click', ev => {
        ev.stopPropagation();
        void openVault();
    });
    bar.appendChild(btn);
    return true;
}

/* ------------------------------------------------------------------ */
/* 面板                                                                */
/* ------------------------------------------------------------------ */

function buildPanel() {
    if (document.getElementById('cv_overlay')) return;

    const el = document.createElement('div');
    el.id = 'cv_overlay';
    el.className = 'cv-overlay';
    el.innerHTML = `
      <div class="cv-window" role="dialog" aria-label="卡库">

        <!-- 上栏：一行常驻条（收起后只剩它，里面带冷/热切换）＋ 可收起的标签与搜索 -->
        <div class="cv-top" id="cv_top">
          <div class="cv-topbar">
            <div class="cv-title"><i class="fa-solid fa-box-archive"></i> 卡库</div>

            <div class="cv-minitabs" id="cv_minitabs">
              <button class="cv-minitab cv-tab-active" data-cv-tab="cold" title="看冷库：搬出来放着、不占内存的那些卡">
                <i class="fa-solid fa-box-archive"></i><span class="cv-minilabel">冷库</span><b class="cv-count-cold">0</b>
              </button>
              <button class="cv-minitab" data-cv-tab="hot" title="看热库：酒馆现在真正加载的卡">
                <i class="fa-solid fa-fire"></i><span class="cv-minilabel">热库</span><b class="cv-count-hot">0</b>
              </button>
            </div>

            <div class="cv-stats" id="cv_stats">读取中…</div>

            <button class="cv-iconbtn" id="cv_toggle_top"
              title="收起上栏（冷热标签 + 搜索 + 排序），把地方让给卡片；再点一下回来">
              <i class="fa-solid fa-chevron-up"></i>
            </button>
            <div class="cv-close" id="cv_close" title="关闭"><i class="fa-solid fa-xmark"></i></div>
          </div>

          <div class="cv-topbody" id="cv_topbody">
            <div class="cv-tabs">
              <button class="cv-tab cv-tab-active" data-cv-tab="cold">
                <i class="fa-solid fa-box-archive"></i> 冷库 <b class="cv-count-cold">0</b>
              </button>
              <button class="cv-tab" data-cv-tab="hot">
                <i class="fa-solid fa-fire"></i> 热库 <b class="cv-count-hot">0</b>
              </button>
            </div>

            <div class="cv-tools">
              <input id="cv_search" class="text_pole cv-search" type="search" placeholder="搜卡名（只按名字找，不搜作者/标签/文件名）">
              <select id="cv_sort" class="text_pole cv-sort">
                <option value="frozen">入库时间 新→旧</option>
                <option value="name">名字</option>
                <option value="size">体积 大→小</option>
              </select>
            </div>
          </div>
        </div>

        <div class="cv-scroll">
          <div id="cv_grid" class="cv-grid"></div>
          <div id="cv_empty" class="cv-empty" style="display:none;">
            冷库是空的。用下面的「存入冷库」把暂时不玩的卡搬进来。
          </div>
        </div>

        <div class="cv-foot" id="cv_foot">
          <div class="cv-footbar">
            <div class="cv-pager">
              <button id="cv_prev" class="menu_button"><i class="fa-solid fa-chevron-left"></i></button>
              <span id="cv_pageinfo">—</span>
              <button id="cv_next" class="menu_button"><i class="fa-solid fa-chevron-right"></i></button>
            </div>
            <button class="cv-iconbtn" id="cv_toggle_foot"
              title="收起下栏（存入冷库 / 批量搬运），翻页保留；再点一下回来">
              <i class="fa-solid fa-chevron-down"></i>
            </button>
          </div>

          <div class="cv-footbody" id="cv_footbody">
            <div class="cv-actions">
              <div class="cv-row">
                <span class="cv-label">存入冷库</span>
                <select id="cv_hot_select" class="text_pole cv-hotselect"></select>
                <button id="cv_freeze" class="menu_button cv-btn-freeze">
                  <i class="fa-solid fa-arrow-down"></i> 存入
                </button>
              </div>
              <div class="cv-row">
                <span class="cv-label">批量</span>
                <span class="cv-hint">从没聊过、且超过</span>
                <input id="cv_min_age" class="text_pole cv-num" type="number" min="0" max="3650" value="30">
                <span class="cv-hint">天的卡</span>
                <button id="cv_scan" class="menu_button cv-btn-scan">
                  <i class="fa-solid fa-magnifying-glass"></i> 扫描预览
                </button>
              </div>
              <div id="cv_scan_result" class="cv-scan-result" style="display:none;"></div>
            </div>
          </div>
        </div>

        <div class="cv-backbar">
          <button id="cv_back" class="menu_button cv-backbtn" title="关掉卡库面板，回到酒馆">
            <i class="fa-solid fa-arrow-left"></i> 返回<span class="cv-back-tail">（关掉卡库面板）</span>
          </button>

          <!-- 右下角：面板配色（淡色系）＋ 版本标记。看到 v3 就说明新版已经到位 -->
          <div class="cv-palette" id="cv_palette" title="面板配色（淡色系，点一下立刻换）· 版本 v4.5（按账号分库 + 酒馆内可直装）· 20261207">
            <span class="cv-palette-label">配色</span>
            <button class="cv-swatch cv-swatch-default is-active" data-cv-pal="default" title="跟随酒馆主题"></button>
            <button class="cv-swatch" data-cv-pal="#f7dfe6" title="淡粉" style="background:#f7dfe6"></button>
            <button class="cv-swatch" data-cv-pal="#fbeee0" title="淡杏" style="background:#fbeee0"></button>
            <button class="cv-swatch" data-cv-pal="#f8f2d8" title="淡黄" style="background:#f8f2d8"></button>
            <button class="cv-swatch" data-cv-pal="#e2f0e0" title="淡绿" style="background:#e2f0e0"></button>
            <button class="cv-swatch" data-cv-pal="#dfe9f5" title="淡蓝" style="background:#dfe9f5"></button>
            <button class="cv-swatch" data-cv-pal="#e9e2f4" title="淡紫" style="background:#e9e2f4"></button>
            <span class="cv-ver">v4.5</span>
          </div>
        </div>
      </div>`;
    document.body.appendChild(el);

    /* ---- 事件 ---- */
    document.getElementById('cv_close').addEventListener('click', closeVault);
    document.getElementById('cv_back').addEventListener('click', closeVault);
    initPalette();
    initCollapse();
    el.addEventListener('click', ev => {
        if (ev.target === el) closeVault();
    });
    document.addEventListener('keydown', ev => {
        if (ev.key !== 'Escape') return;
        if (isPreviewOpen()) { closePreview(); return; }
        if (el.classList.contains('cv-show')) closeVault();
    });

    let searchTimer = null;
    /* 中文输入法：拼音敲到一半（如 "fu"）不该去搜，等上屏成「富」再搜。
     * 否则每敲一个字母都发一次请求，还把中间态的拼音当关键词。 */
    const queueSearch = value => {
        state.q = String(value || '').trim();
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => {
            state.offset = 0;
            void loadList();
        }, 220);
    };
    const searchBox = document.getElementById('cv_search');
    searchBox.addEventListener('input', ev => {
        if (ev.isComposing) return;
        queueSearch(ev.target.value);
    });
    searchBox.addEventListener('compositionend', ev => queueSearch(ev.target.value));

    el.querySelectorAll('[data-cv-tab]').forEach(btn => {
        btn.addEventListener('click', () => {
            const tab = btn.getAttribute('data-cv-tab');
            if (state.tab === tab) return;
            state.tab = tab;
            state.offset = 0;
            /* 展开态的两个标签和收起态的两个小标签都要跟着亮，所以按值匹配而不是按节点 */
            el.querySelectorAll('[data-cv-tab]').forEach(b => b.classList.toggle('cv-tab-active', b.getAttribute('data-cv-tab') === tab));
            renderSortOptions();
            void loadList();
        });
    });

    document.getElementById('cv_sort').addEventListener('change', ev => {
        state.sort = String(ev.target.value || 'frozen');
        state.offset = 0;
        void loadList();
    });

    document.getElementById('cv_prev').addEventListener('click', () => {
        if (state.offset <= 0) return;
        state.offset = Math.max(0, state.offset - PAGE_SIZE);
        void loadList();
    });
    document.getElementById('cv_next').addEventListener('click', () => {
        if (state.offset + PAGE_SIZE >= state.total) return;
        state.offset += PAGE_SIZE;
        void loadList();
    });

    document.getElementById('cv_grid').addEventListener('click', ev => {
        const playBtn = ev.target.closest('[data-cv-play]');
        if (playBtn) {
            void thawAndPlay(playBtn.getAttribute('data-cv-play'));
            return;
        }
        const thawBtn = ev.target.closest('[data-cv-thaw]');
        if (thawBtn) {
            void thawOne(thawBtn.getAttribute('data-cv-thaw'));
            return;
        }
        const freezeBtn = ev.target.closest('[data-cv-freeze]');
        if (freezeBtn) {
            void freezeFromHot(freezeBtn.getAttribute('data-cv-freeze'));
            return;
        }
        /* 热库的「▶ 立即打开」：卡已经在热库里，直接选中进聊天 */
        const openBtn = ev.target.closest('[data-cv-open]');
        if (openBtn) {
            void openHotCard(openBtn.getAttribute('data-cv-open'));
            return;
        }
        /* v4：点封面看正文（只预览，不取回、不改库） */
        const thumb = ev.target.closest('[data-cv-preview]');
        if (thumb) {
            void openPreview(thumb.getAttribute('data-cv-preview'));
        }
    });

    renderSortOptions();
    document.getElementById('cv_freeze').addEventListener('click', () => void freezeSelected());
    document.getElementById('cv_scan').addEventListener('click', () => void scanUnplayed(false));

    document.getElementById('cv_scan_result').addEventListener('click', ev => {
        if (ev.target.closest('#cv_scan_exec')) {
            void scanUnplayed(true);
        } else if (ev.target.closest('#cv_scan_cancel')) {
            state.scanPreview = null;
            document.getElementById('cv_scan_result').style.display = 'none';
        }
    });
}

async function openVault() {
    buildPanel();
    sinkFloatingWidgets();
    startSinkWatch();
    /* 有些悬浮球是别的插件异步插进来的，隔一会儿再压一次 */
    setTimeout(sinkFloatingWidgets, 400);
    setTimeout(sinkFloatingWidgets, 1200);
    const el = document.getElementById('cv_overlay');
    el.classList.add('cv-show');
    /* 冷库可能刚被汉化/批量整理过，每次开面板都重读一次正文，别拿旧缓存糊人 */
    previewCache.clear();
    state.offset = 0;
    await refreshAll();
    fillHotSelect();
    document.getElementById('cv_search')?.focus();
}

function closeVault() {
    closePreview();
    document.getElementById('cv_overlay')?.classList.remove('cv-show');
    restoreFloatingWidgets();
}

/* ------------------------------------------------------------------ */
/* 让其它插件的悬浮球给面板让路                                        */
/* ------------------------------------------------------------------ */
/* 实测两个球压在本面板之上（2026-11-28）：
 *   #unicode-floor-interceptor-launcher  z-index 2147483643（Mobile-Focus-Interceptor）
 *   .glm-orb                             z-index 2147483000（global-lore-manager）
 * 面板打开时临时把它们压到 1，关闭时原样还原；不改这些插件自己的文件。
 *
 * v3 补充：光盯这两个 selector 不够 —— 柚子小手机那颗绿色圆球是在面板打开
 * **之后**才浮上来的，正好压住下栏的折叠按钮（2026-11-28 实测截图）。所以再加
 * 一条通用判据 + MutationObserver：面板开着期间，凡是 fixed/sticky 且 z-index
 * ≥ 10 万、尺寸 ≥ 24px 的悬浮件，一律临时压到 1。
 */
const FLOAT_SELECTORS = ['#unicode-floor-interceptor-launcher', '.glm-orb'];
const SINK_Z_MIN = 100000;
const floatZBackup = new Map();
let sinkObserver = null;
let sinkTimer = null;

function sinkOne(el) {
    if (!floatZBackup.has(el)) {
        /* 只在第一次记录原值：内联没有就记计算值，不然还原时会永久改成 1 */
        const inline = el.style.zIndex;
        floatZBackup.set(el, inline ? inline : (getComputedStyle(el).zIndex || ''));
        el.dataset.cvSunk = '1';
    }
    if (el.style.getPropertyValue('z-index') !== '1') {
        el.style.setProperty('z-index', '1', 'important');
    }
}

function sinkFloatingWidgets() {
    FLOAT_SELECTORS.forEach(sel => {
        document.querySelectorAll(sel).forEach(sinkOne);
    });
    document.querySelectorAll('body > *, body > * > *').forEach(el => {
        if (el.closest('#cv_overlay, #cvp_overlay')) return;
        const st = getComputedStyle(el);
        if (st.position !== 'fixed' && st.position !== 'sticky') return;
        const z = parseInt(st.zIndex, 10);
        if (!Number.isFinite(z) || z < SINK_Z_MIN) return;
        const r = el.getBoundingClientRect();
        if (r.width < 24 || r.height < 24) return;
        sinkOne(el);
    });
}

function startSinkWatch() {
    if (sinkObserver) return;
    sinkObserver = new MutationObserver(() => {
        clearTimeout(sinkTimer);
        sinkTimer = setTimeout(sinkFloatingWidgets, 200);
    });
    sinkObserver.observe(document.body, { childList: true, subtree: true });
}

function stopSinkWatch() {
    if (sinkObserver) {
        sinkObserver.disconnect();
        sinkObserver = null;
    }
    clearTimeout(sinkTimer);
}

function restoreFloatingWidgets() {
    stopSinkWatch();
    floatZBackup.forEach((original, el) => {
        delete el.dataset.cvSunk;
        if (!el.isConnected) return;
        if (original === '' || original === 'auto') el.style.removeProperty('z-index');
        else el.style.setProperty('z-index', original, 'important');
    });
    floatZBackup.clear();
}

/* ------------------------------------------------------------------ */
/* 面板配色（淡色系）：直接改 .cv-window 的 CSS 变量，不依赖外部样式表   */
/* 所以就算样式表还是旧的，点色块也能立刻变色 —— 顺便当「新版到了」探针  */
/* ------------------------------------------------------------------ */

const PAL_KEY = 'cv_palette_v2';
const PAL_INK = '#1b1b20';
const PAL_VARS = ['--SmartThemeBlurTintColor', '--SmartThemeBodyColor', '--SmartThemeBorderColor', '--SmartThemeQuoteColor'];

function applyPalette(color) {
    const win = document.querySelector('.cv-window');
    if (!win) return;
    const val = color || 'default';
    if (val === 'default') {
        PAL_VARS.forEach(v => win.style.removeProperty(v));
        win.style.removeProperty('background');
        win.style.removeProperty('color');
    } else {
        win.style.background = val;
        win.style.color = PAL_INK;
        win.style.setProperty('--SmartThemeBlurTintColor', val);
        win.style.setProperty('--SmartThemeBodyColor', PAL_INK);
        win.style.setProperty('--SmartThemeBorderColor', 'rgba(20,20,26,0.22)');
        win.style.setProperty('--SmartThemeQuoteColor', '#1f6fd0');
    }
    document.querySelectorAll('[data-cv-pal]').forEach(b => {
        b.classList.toggle('is-active', (b.getAttribute('data-cv-pal') || 'default') === val);
    });
    try { localStorage.setItem(PAL_KEY, val); } catch { /* ignore */ }
}

function initPalette() {
    let saved = 'default';
    try { saved = localStorage.getItem(PAL_KEY) || 'default'; } catch { /* ignore */ }
    document.querySelectorAll('[data-cv-pal]').forEach(btn => {
        btn.addEventListener('click', ev => {
            ev.stopPropagation();
            applyPalette(btn.getAttribute('data-cv-pal'));
        });
    });
    applyPalette(saved);
}

/* ------------------------------------------------------------------ */
/* 上栏 / 下栏折叠（v3）                                               */
/* ------------------------------------------------------------------ */
/* 需求（2026-11-28）：中间能看卡的窗口太小，把上栏或下栏做成可以
 * 收进去的按钮，收起来就多出地方放卡。做法：
 *   - 上栏收起 → 只剩一行「📦 卡库  [冷库 1309] [热库 684]  ⌄  ✕」
 *     标签/搜索/排序都进抽屉，但冷热切换留在这一行里（不然收起后没法换库）
 *   - 下栏收起 → 只剩翻页那一行（翻页是浏览必需），存入/批量进抽屉
 *   - 两个状态各记各的，存 localStorage，下次打开还是你上次的样子
 *   - 手指在卡片墙上往下滑超过 120px，上栏自动收起（一滑卡就变大）
 */
const UI_KEY = 'cv_ui_v3';
const uiState = { top: 'open', foot: 'open' };

function loadUiState() {
    try {
        const raw = JSON.parse(localStorage.getItem(UI_KEY) || '{}');
        if (raw?.top === 'closed' || raw?.top === 'open') uiState.top = raw.top;
        if (raw?.foot === 'closed' || raw?.foot === 'open') uiState.foot = raw.foot;
    } catch { /* ignore */ }
}

function saveUiState() {
    try { localStorage.setItem(UI_KEY, JSON.stringify(uiState)); } catch { /* ignore */ }
}

function applyUiState() {
    const top = document.getElementById('cv_top');
    const foot = document.getElementById('cv_foot');
    const btnTop = document.getElementById('cv_toggle_top');
    const btnFoot = document.getElementById('cv_toggle_foot');
    if (!top || !foot) return;

    const topClosed = uiState.top === 'closed';
    const footClosed = uiState.foot === 'closed';
    top.classList.toggle('cv-collapsed', topClosed);
    foot.classList.toggle('cv-collapsed', footClosed);

    if (btnTop) {
        btnTop.innerHTML = `<i class="fa-solid fa-chevron-${topClosed ? 'down' : 'up'}"></i>`;
        btnTop.title = topClosed
            ? '展开上栏：冷热标签 + 搜索 + 排序'
            : '收起上栏（冷热标签 + 搜索 + 排序），把地方让给卡片';
        btnTop.setAttribute('aria-expanded', String(!topClosed));
    }
    if (btnFoot) {
        btnFoot.innerHTML = `<i class="fa-solid fa-chevron-${footClosed ? 'up' : 'down'}"></i>`;
        btnFoot.title = footClosed
            ? '展开下栏：存入冷库 / 批量搬运'
            : '收起下栏（存入冷库 + 批量搬运），只留翻页';
        btnFoot.setAttribute('aria-expanded', String(!footClosed));
    }
}

function toggleUi(which) {
    uiState[which] = uiState[which] === 'closed' ? 'open' : 'closed';
    applyUiState();
    saveUiState();
    /* 收起上栏时把焦点从搜索框挪走，免得手机键盘顶着缩进去的搜索框 */
    if (which === 'top' && uiState.top === 'closed') {
        const s = document.getElementById('cv_search');
        if (s && document.activeElement === s) s.blur();
    }
}

function initCollapse() {
    loadUiState();
    applyUiState();
    document.getElementById('cv_toggle_top')?.addEventListener('click', ev => {
        ev.stopPropagation();
        toggleUi('top');
    });
    document.getElementById('cv_toggle_foot')?.addEventListener('click', ev => {
        ev.stopPropagation();
        toggleUi('foot');
    });

    /* 往下滑就把上栏自动收起来，只收一次；不自动展开，免得来回抖 */
    const scroller = document.querySelector('.cv-window .cv-scroll');
    scroller?.addEventListener('scroll', () => {
        if (uiState.top !== 'closed' && scroller.scrollTop > 120) toggleUi('top');
    }, { passive: true });
}

/* ------------------------------------------------------------------ */
/* 渲染                                                                */
/* ------------------------------------------------------------------ */

/* 排序选项按库分开：冷库有「入库时间/体积」，热卡没有这两个概念，
 * 热卡能排的是名字、添加时间（date_added 是毫秒时间戳）、最后一次聊天（chat 是文件名）。
 * 之前热库那个下拉是空壳——hotCards() 里写死按名字排，选了没反应。 */
const SORT_OPTIONS = {
    cold: [['frozen', '入库时间 新→旧'], ['name', '名字'], ['size', '体积 大→小']],
    hot: [['name', '名字'], ['added', '最近添加 新→旧'], ['chat', '最近聊天 新→旧']],
};

function renderSortOptions() {
    const sel = document.getElementById('cv_sort');
    if (!sel) return;
    const opts = SORT_OPTIONS[state.tab] || SORT_OPTIONS.cold;
    if (!opts.some(([v]) => v === state.sort)) state.sort = opts[0][0];
    sel.innerHTML = opts.map(([v, label]) => `<option value="${v}">${esc(label)}</option>`).join('');
    sel.value = state.sort;
}

/** 翻页 / 换库之后滚回第一行，不然还停在上一页的滚动位置上 */
function scrollGridTop() {
    const sc = document.querySelector('.cv-window .cv-scroll');
    if (sc) sc.scrollTop = 0;
}

function renderStats() {
    const s = state.status;
    const box = document.getElementById('cv_stats');
    if (!box || !s) return;
    box.innerHTML =
        `<span class="cv-badge cv-badge-hot">热库 ${s.hot} 张</span>` +
        `<span class="cv-badge cv-badge-cold">冷库 ${s.cold} 张 · ${fmtBytes(s.coldBytes)}</span>`;
    /* 展开态的标签和收起态的小标签里各有一份计数，一起更新 */
    document.querySelectorAll('.cv-count-cold').forEach(e => { e.textContent = String(s.cold); });
    document.querySelectorAll('.cv-count-hot').forEach(e => { e.textContent = String(s.hot); });
}

function renderList() {
    if (state.tab === 'hot') {
        renderHotGrid();
        return;
    }
    const grid = document.getElementById('cv_grid');
    const empty = document.getElementById('cv_empty');
    if (!grid) return;

    if (!state.items.length) {
        grid.innerHTML = '';
        if (empty) {
            empty.style.display = 'block';
            empty.textContent = state.q
                ? `冷库里没有名字带「${state.q}」的卡。`
                : '冷库是空的。用下面的「存入冷库」把暂时不玩的卡搬进来。';
        }
    } else {
        if (empty) empty.style.display = 'none';
        grid.innerHTML = state.items.map(it => {
            const name = it.name || it.file.replace(/\.png$/i, '');
            const sub = [it.creator, fmtBytes(it.size), it.frozenAt ? `入库 ${fmtDate(it.frozenAt)}` : '旧冷卡']
                .filter(Boolean).join(' · ');
            return `
            <div class="cv-card">
              <div class="cv-thumb">
                <img class="cv-thumb-img" src="${API}/thumb?file=${encodeURIComponent(it.file)}" loading="lazy" alt=""
                  data-cv-preview="${esc(it.file)}" title="点一下看这张卡的正文（只预览，不取回）">
                <div class="cv-thawbar">
                  <button class="cv-btn" data-cv-thaw="${esc(it.file)}" title="只取回热库（角色列表自动刷新，不打开）">
                    <i class="fa-solid fa-arrow-up"></i> 取回
                  </button>
                  <button class="cv-btn cv-btn-play" data-cv-play="${esc(it.file)}" title="取回并直接打开这张卡，马上能聊">
                    <i class="fa-solid fa-play"></i>
                  </button>
                </div>
              </div>
              <div class="cv-name" title="${esc(name)}">${esc(name)}</div>
              <div class="cv-sub" title="${esc(sub)}">${esc(sub)}</div>
            </div>`;
        }).join('');
    }

    const info = document.getElementById('cv_pageinfo');
    if (info) {
        if (!state.total) {
            info.textContent = '0 张';
        } else {
            const from = state.offset + 1;
            const to = Math.min(state.offset + PAGE_SIZE, state.total);
            info.textContent = `${from}–${to} / ${state.total} 张`;
        }
    }
    const prev = document.getElementById('cv_prev');
    const next = document.getElementById('cv_next');
    if (prev) prev.disabled = state.offset <= 0;
    if (next) next.disabled = state.offset + PAGE_SIZE >= state.total;
    scrollGridTop();
}

/** 热库里当前所有卡（直接用酒馆已加载的 characters 数组，不再请求后端） */
function hotCards() {
    const all = (Array.isArray(characters) ? characters : [])
        .filter(c => c && typeof c.avatar === 'string' && /\.png$/i.test(c.avatar));
    const q = state.q.toLowerCase();
    /* 只按名字搜（2026-12-05）：不再匹配 avatar 文件名 */
    const list = q
        ? all.filter(c => String(c.name || c.avatar.replace(/\.png$/i, '')).toLowerCase().includes(q))
        : all;

    const nameOf = c => String(c.name ?? c.avatar);
    const byName = (a, b) => nameOf(a).localeCompare(nameOf(b), 'zh');
    const timeOf = c => {
        const n = Number(c.date_added);
        if (Number.isFinite(n) && n > 0) return n;
        const t = Date.parse(c.create_date || '');
        return Number.isFinite(t) ? t : 0;
    };

    let cmp = byName;
    if (state.sort === 'added') {
        cmp = (a, b) => (timeOf(b) - timeOf(a)) || byName(a, b);
    } else if (state.sort === 'chat') {
        /* 酒馆给每张卡带 date_last_chat（最后一次对话文件的 mtime，毫秒），直接用它；
         * 没有就退回从聊天文件名里抽时间 —— 文件名是「角色名 - 2026-12-05@14h30m18s.jsonl」，
         * 开头是角色名，整串比会变成按名字排，所以必须只取时间戳那截。 */
        const lastChatOf = c => {
            const n = Number(c.date_last_chat);
            if (Number.isFinite(n) && n > 0) return n;
            const m = String(c.chat || '').match(/(\d{4}-\d{2}-\d{2})@(\d{2})h(\d{2})m(\d{2})s/);
            if (m) {
                const t = Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}`);
                if (Number.isFinite(t)) return t;
            }
            return 0;
        };
        cmp = (a, b) => (lastChatOf(b) - lastChatOf(a)) || byName(a, b);
    }
    return list.sort(cmp);
}

/** 热库视图：跟冷库一样的卡片墙，但每张卡上的按钮是「↓ 存冷库」 */
function renderHotGrid() {
    const grid = document.getElementById('cv_grid');
    const empty = document.getElementById('cv_empty');
    if (!grid) return;

    const list = hotCards();
    state.total = list.length;
    const page = list.slice(state.offset, state.offset + PAGE_SIZE);

    if (!page.length) {
        grid.innerHTML = '';
        if (empty) {
            empty.style.display = 'block';
            empty.textContent = list.length
                ? '这一页没有卡了。'
                : (state.q ? `热库里没有名字带「${state.q}」的卡。` : '热库是空的。');
        }
    } else {
        if (empty) empty.style.display = 'none';
        const startIdx = state.offset;
        grid.innerHTML = page.map((c, i) => {
            const name = c.name || c.avatar.replace(/\.png$/i, '');
            const sub = c.fav ? '★ 收藏 · 热库中' : '热库中';
            return `
            <div class="cv-card">
              <div class="cv-thumb">
                <img class="cv-thumb-img" src="${API}/thumb?file=${encodeURIComponent(c.avatar)}" loading="lazy" alt=""
                  data-cv-preview="${esc(c.avatar)}" title="点一下看这张卡的正文（只预览，不动库）">
                <div class="cv-thawbar">
                  <button class="cv-btn cv-btn-freeze2" data-cv-freeze="${esc(c.avatar)}"
                    title="把这张卡挪进冷库：清单里就看不到它了，随时能取回">
                    <i class="fa-solid fa-arrow-down"></i> 存冷库
                  </button>
                  <button class="cv-btn cv-btn-play" data-cv-open="${esc(c.avatar)}"
                    title="直接打开这张卡开始聊（不搬动、不动库）">
                    <i class="fa-solid fa-play"></i>
                  </button>
                </div>
              </div>
              <div class="cv-name" title="${esc(name)}">${esc(name)}</div>
              <div class="cv-sub" title="${esc(startIdx + i + 1)} / ${state.total}">${esc(sub)}</div>
            </div>`;
        }).join('');
    }

    const info = document.getElementById('cv_pageinfo');
    if (info) {
        if (!state.total) info.textContent = '0 张';
        else {
            const from = state.offset + 1;
            const to = Math.min(state.offset + PAGE_SIZE, state.total);
            info.textContent = `${from}–${to} / ${state.total} 张`;
        }
    }
    const prev = document.getElementById('cv_prev');
    const next = document.getElementById('cv_next');
    if (prev) prev.disabled = state.offset <= 0;
    if (next) next.disabled = state.offset + PAGE_SIZE >= state.total;
    scrollGridTop();
}

function fillHotSelect() {
    const sel = document.getElementById('cv_hot_select');
    if (!sel) return;
    const list = Array.isArray(characters) ? characters : [];
    const opts = list
        .map(c => ({ avatar: c.avatar, name: c.name || c.avatar }))
        .sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh'))
        .map(c => `<option value="${esc(c.avatar)}">${esc(c.name)}</option>`)
        .join('');
    sel.innerHTML = `<option value="">— 选一张热卡（共 ${list.length} 张）—</option>` + opts;
}

async function refreshAll() {
    try {
        state.status = await apiGet('/status');
        renderStats();
    } catch (err) {
        notify(`读取卡库状态失败：${err.message}`, 'error');
    }
    await loadList();
}

async function loadList() {
    if (state.tab === 'hot') {
        renderHotGrid();
        return;
    }
    try {
        const qs = `offset=${state.offset}&limit=${PAGE_SIZE}&sort=${encodeURIComponent(state.sort)}&q=${encodeURIComponent(state.q)}`;
        const r = await apiGet(`/list?${qs}`);
        state.total = r.total;
        state.items = r.items;
        state.offset = r.offset;
        renderList();
    } catch (err) {
        notify(`读取冷库失败：${err.message}`, 'error');
    }
}

/* ------------------------------------------------------------------ */
/* v4：预览 —— 点封面看这张卡的正文                                      */
/* ------------------------------------------------------------------ */
/* 只读：后端 /card 从 PNG 的 tEXt 块里把整张卡读出来，这里负责摊开给人看。
 * 不动文件、不进索引、不取回，冷库热库都能点。
 *
 * 两个坑记一下：
 *   1) 预览层是 position:fixed + z-index 100200，正好落进 sinkFloatingWidgets
 *      的「悬浮球」判据里（fixed + z-index ≥ 10万 + 尺寸 ≥ 24px），不排除掉
 *      会被自己压到 z-index:1，一打开就看不见。所以那边 closest 里加了 #cvp_overlay。
 *   2) 卡片正文可能有几万字（描述 + 示例 + 备用开场白），一律 white-space:pre-wrap
 *      + 独立滚动容器，长文默认折叠，别让手机上滚不到底。 */

const previewCache = new Map();   /* file → /card 返回的 JSON，重复点同一张不再请求 */

function isPreviewOpen() {
    const el = document.getElementById('cvp_overlay');
    return !!el && el.classList.contains('cvp-show');
}

function closePreview() {
    document.getElementById('cvp_overlay')?.classList.remove('cvp-show');
}

/** 一个可折叠的小节；正文为空时整节不渲染 */
function cvpSec(title, text, opts = {}) {
    const body = String(text ?? '').trim();
    if (!body) return '';
    const folded = opts.folded ? ' cvp-folded' : '';
    return `<section class="cvp-sec${folded}">
        <div class="cvp-sec-head"><i class="fa-solid fa-chevron-down cvp-chev"></i><span class="cvp-sec-title">${esc(title)}</span></div>
        <div class="cvp-sec-body"><div class="cvp-text">${esc(body)}</div></div>
      </section>`;
}

/** 同上，但正文已经是 HTML（世界书条目名之类） */
function cvpSecHtml(title, html, opts = {}) {
    if (!html) return '';
    const folded = opts.folded ? ' cvp-folded' : '';
    return `<section class="cvp-sec${folded}">
        <div class="cvp-sec-head"><i class="fa-solid fa-chevron-down cvp-chev"></i><span class="cvp-sec-title">${esc(title)}</span></div>
        <div class="cvp-sec-body">${html}</div>
      </section>`;
}

function ensurePreviewEl() {
    let el = document.getElementById('cvp_overlay');
    if (el) return el;

    el = document.createElement('div');
    el.id = 'cvp_overlay';
    el.className = 'cvp-overlay';
    el.innerHTML = `
      <div class="cvp-window" role="dialog" aria-label="卡预览">
        <div class="cvp-head">
          <img class="cvp-avatar" alt="">
          <div class="cvp-title">
            <div class="cvp-name">读取中…</div>
            <div class="cvp-meta"></div>
            <div class="cvp-tags"></div>
          </div>
          <button class="cvp-close" title="关掉预览（回到卡库）"><i class="fa-solid fa-xmark"></i></button>
        </div>
        <div class="cvp-body"></div>
        <div class="cvp-foot">
          <span class="cvp-hint">只读预览 · 不会取回、不会改动这张卡</span>
          <button class="menu_button cvp-close2">关闭</button>
        </div>
      </div>`;
    document.body.appendChild(el);

    el.addEventListener('click', ev => {
        if (ev.target === el) { closePreview(); return; }
        if (ev.target.closest('.cvp-close, .cvp-close2')) { closePreview(); return; }
        const head = ev.target.closest('.cvp-sec-head');
        if (head) head.parentElement.classList.toggle('cvp-folded');
    });

    return el;
}

function fillPreview(card) {
    const el = document.getElementById('cvp_overlay');
    if (!el) return;

    const avatar = el.querySelector('.cvp-avatar');
    avatar.src = `${API}/thumb?file=${encodeURIComponent(card.file)}&full=1`;
    avatar.alt = card.name || '';

    el.querySelector('.cvp-name').textContent = card.name || card.file.replace(/\.png$/i, '');
    /* 版本号很多卡直接写 "main"/"unknown"（chub 导出的），显示出来只是噪音 */
    const ver = /^(main|unknown|n\/a|-|0)$/i.test(String(card.version || '')) ? '' : card.version;
    const meta = [
        card.source === 'cold' ? '冷库' : '热库',
        card.creator ? `作者 ${card.creator}` : '',
        ver ? `版本 ${ver}` : '',
        fmtBytes(card.size),
        card.spec ? String(card.spec).replace('chara_card_', '') : '',
    ].filter(Boolean);
    el.querySelector('.cvp-meta').textContent = meta.join(' · ');
    el.querySelector('.cvp-tags').innerHTML = (card.tags || [])
        .slice(0, 30)
        .map(t => `<span class="cvp-tag">${esc(t)}</span>`)
        .join('');

    const parts = [];
    parts.push(cvpSec('描述', card.description));
    parts.push(cvpSec('性格', card.personality));
    parts.push(cvpSec('场景', card.scenario));
    parts.push(cvpSec('开场白', card.first_mes));
    parts.push(cvpSec('对话示例', card.mes_example, { folded: String(card.mes_example || '').length > 1500 }));
    parts.push(cvpSec('系统提示', card.system_prompt));
    parts.push(cvpSec('历史后置指令', card.post_history_instructions));
    parts.push(cvpSec('作者注释', card.creator_notes));

    const alts = Array.isArray(card.alternate_greetings) ? card.alternate_greetings : [];
    if (card.altTotal) {
        parts.push(`<div class="cvp-note cvp-note-strong">备用开场白 共 ${card.altTotal} 条（点标题展开）</div>`);
        alts.forEach((a, i) => parts.push(cvpSec(`备用开场白 ${i + 1}`, a, { folded: true })));
        if (card.altTotal > alts.length) {
            parts.push(`<div class="cvp-note">…还有 ${card.altTotal - alts.length} 条没显示，避免一次拉太多</div>`);
        }
    }

    if (card.book) {
        const chips = (card.book.names || []).map(n => `<span class="cvp-chip">${esc(n)}</span>`).join('');
        parts.push(cvpSecHtml('世界书',
            `<div class="cvp-note">${card.book.entries} 条${card.book.name ? ` · ${esc(card.book.name)}` : ''}（这里只列条目名，正文在酒馆里看）</div>` +
            (chips ? `<div class="cvp-chips">${chips}</div>` : '')));
    }

    const html = parts.join('');
    const body = el.querySelector('.cvp-body');
    body.innerHTML = html || '<div class="cvp-note cvp-warn">这张卡没写正文（可能只放了头像，或者字段用的是别的规范）。</div>';
    body.scrollTop = 0;
}

async function openPreview(file) {
    if (!file) return;
    const el = ensurePreviewEl();
    el.classList.add('cvp-show');

    const cached = previewCache.get(file);
    if (cached) {
        fillPreview(cached);
        return;
    }

    /* 先把壳摆出来，图片和标题立刻有反馈，正文再等接口 */
    el.querySelector('.cvp-avatar').src = `${API}/thumb?file=${encodeURIComponent(file)}`;
    el.querySelector('.cvp-name').textContent = file.replace(/\.png$/i, '');
    el.querySelector('.cvp-meta').textContent = '正在读…';
    el.querySelector('.cvp-tags').innerHTML = '';
    el.querySelector('.cvp-body').innerHTML =
        '<div class="cvp-loading"><i class="fa-solid fa-spinner fa-spin"></i> 正在从 PNG 里读这张卡…</div>';

    try {
        const card = await apiGet(`/card?file=${encodeURIComponent(file)}`);
        previewCache.set(file, card);
        /* 手机上别无限攒：满 60 张就丢最早的那张（平均 11 KB，够翻好几页了） */
        while (previewCache.size > 60) previewCache.delete(previewCache.keys().next().value);
        if (!isPreviewOpen()) return;   /* 读的时候用户已经关掉了 */
        fillPreview(card);
    } catch (err) {
        if (!isPreviewOpen()) return;
        el.querySelector('.cvp-meta').textContent = '';
        el.querySelector('.cvp-body').innerHTML =
            `<div class="cvp-err">读不出这张卡：${esc(err.message)}</div>`;
    }
}

/* ------------------------------------------------------------------ */
/* 动作                                                                */
/* ------------------------------------------------------------------ */

/** 从热库视图里点「↓ 存冷库」 */
async function freezeFromHot(file) {
    if (state.busy) return;
    state.busy = true;
    try {
        const r = await apiPost('/freeze', { files: [file] });
        if (r.failed?.length) {
            notify(`存入失败：${r.failed[0].error}`, 'error');
        } else {
            notify('已存入冷库，酒馆列表里已看不到它', 'success');
            await getCharacters();
            printCharacters(false);
            const stayOffset = state.offset;
            await refreshAll();
            state.offset = Math.min(stayOffset, Math.max(0, state.total - 1));
            renderList();
            fillHotSelect();
        }
    } catch (err) {
        notify(`存入失败：${err.message}`, 'error');
    } finally {
        state.busy = false;
    }
}

async function thawOne(file) {
    if (state.busy) return;
    state.busy = true;
    try {
        const r = await apiPost('/thaw', { files: [file] });
        if (r.failed?.length) {
            notify(`取回失败：${r.failed[0].error}`, 'error');
        } else {
            notify('已取回热库，角色列表已刷新', 'success');
            await getCharacters();
            printCharacters(false);
            await refreshAll();
            fillHotSelect();
        }
    } catch (err) {
        notify(`取回失败：${err.message}`, 'error');
    } finally {
        state.busy = false;
    }
}

/** 热库的「▶ 立即打开」：卡本来就在热库，不用搬，直接选中开聊 */
async function openHotCard(avatar) {
    const idx = (Array.isArray(characters) ? characters : []).findIndex(c => c && c.avatar === avatar);
    if (idx < 0) {
        notify('热库里找不到这张卡，刷新一下角色列表再试', 'warning');
        return;
    }
    closeVault();
    await selectCharacterById(idx);
    notify('已打开', 'success');
}

/** 取回 + 直接打开这张卡（一步到位：从冷库翻到卡，点 ▶ 就能开聊） */
async function thawAndPlay(file) {
    if (state.busy) return;
    state.busy = true;
    try {
        const r = await apiPost('/thaw', { files: [file] });
        if (r.failed?.length) {
            notify(`取回失败：${r.failed[0].error}`, 'error');
            return;
        }
        await getCharacters();
        printCharacters(false);
        const idx = (Array.isArray(characters) ? characters : []).findIndex(c => c.avatar === file);
        if (idx < 0) {
            notify('已取回，但没在列表里找到这张卡，请手动刷新', 'warning');
            return;
        }
        closeVault();
        await selectCharacterById(idx);
        notify('已取回并打开', 'success');
        await refreshAll();
    } catch (err) {
        notify(`取回失败：${err.message}`, 'error');
    } finally {
        state.busy = false;
    }
}

async function freezeSelected() {
    const sel = document.getElementById('cv_hot_select');
    const file = sel?.value;
    if (!file) {
        notify('先在下拉里选一张热卡', 'warning');
        return;
    }
    if (state.busy) return;
    state.busy = true;
    try {
        const r = await apiPost('/freeze', { files: [file] });
        if (r.failed?.length) {
            notify(`存入失败：${r.failed[0].error}`, 'error');
        } else {
            notify('已存入冷库，角色列表已刷新', 'success');
            await getCharacters();
            printCharacters(false);
            await refreshAll();
            fillHotSelect();
        }
    } catch (err) {
        notify(`存入失败：${err.message}`, 'error');
    } finally {
        state.busy = false;
    }
}

async function scanUnplayed(execute) {
    const box = document.getElementById('cv_scan_result');
    const ageInput = document.getElementById('cv_min_age');
    const minAgeDays = Math.max(Number(ageInput?.value) || 0, 0);
    if (!box) return;

    if (state.busy) return;
    state.busy = true;
    box.style.display = 'block';
    box.innerHTML = `<div class="cv-scan-line"><i class="fa-solid fa-spinner fa-spin"></i> ${execute ? '正在搬运…' : '正在扫描热库（约 2 秒）…'}</div>`;

    try {
        const r = await apiPost('/scan-unplayed', { minAgeDays, execute });

        if (!execute) {
            state.scanPreview = r;
            const sample = (r.sample || []).slice(0, 40);
            box.innerHTML = `
              <div class="cv-scan-line">
                热库 <b>${r.hotTotal}</b> 张，其中 <b>${r.played}</b> 张聊过、<b>${r.count}</b> 张符合条件（${fmtBytes(r.bytes)}）。
              </div>
              <div class="cv-scan-sample">
                ${sample.map(s => `<span class="cv-chip">${esc(s.file.replace(/\.png$/i, ''))}</span>`).join('')}
                ${r.count > sample.length ? `<span class="cv-chip cv-chip-more">…还有 ${r.count - sample.length} 张</span>` : ''}
              </div>
              <div class="cv-scan-line cv-warn">
                确认后这些卡会从 characters 移到冷库，酒馆列表里暂时看不到（随时可以取回）。
              </div>
              <div class="cv-scan-btns">
                <button id="cv_scan_exec" class="menu_button cv-danger">确认搬运 ${r.count} 张</button>
                <button id="cv_scan_cancel" class="menu_button">取消</button>
              </div>`;
        } else {
            const okCount = r.moved ?? 0;
            const failCount = r.failed?.length ?? 0;
            box.innerHTML = `
              <div class="cv-scan-line">
                已搬进冷库 <b>${okCount}</b> 张（${fmtBytes(r.bytes)}）${failCount ? `，失败 ${failCount} 张` : ''}。
              </div>
              ${failCount ? `<div class="cv-scan-line cv-warn">前几条失败原因：${r.failed.slice(0, 3).map(f => esc(f.error)).join('；')}</div>` : ''}`;
            notify(`已存入冷库 ${okCount} 张`, 'success');
            await getCharacters();
            printCharacters(false);
            await refreshAll();
            fillHotSelect();
        }
    } catch (err) {
        box.innerHTML = `<div class="cv-scan-line cv-warn">操作失败：${esc(err.message)}</div>`;
    } finally {
        state.busy = false;
    }
}

/* ------------------------------------------------------------------ */
/* 启动                                                                */
/* ------------------------------------------------------------------ */

export function init() {
    const tryInject = () => {
        if (injectButton()) return;
        setTimeout(tryInject, 1000);
    };
    tryInject();
    console.log('[卡库] 扩展已激活');
}
