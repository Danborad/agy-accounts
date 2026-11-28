/* Sandboxed HTML file preview overlay for agy-server file viewer. */
(() => {
  if (window !== window.top || window.__agyHtmlPreviewInit) return;
  window.__agyHtmlPreviewInit = true;

  const HTML_RE = /\.html?$/i;
  const states = new WeakMap();

  const VIEWPORTS = [
    { id: 'desktop', width: 0, sizeText: '100%', title: '自适应全宽（100%）', icon: 'desktop' },
    { id: 'laptop', width: 1024, sizeText: '1024', title: '笔记本（1024px）', icon: 'laptop' },
    { id: 'tablet', width: 768, sizeText: '768', title: '平板（768px）', icon: 'tablet' },
    { id: 'mobile', width: 390, sizeText: '390', title: '标准手机（390px）', icon: 'mobile' },
    { id: 'compact', width: 360, sizeText: '360', title: '小屏手机（360px）', icon: 'compact' },
  ];

  const ICONS = {
    eye: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>',
    code: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>',
    back: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19 12H5"/><polyline points="12 19 5 12 12 5"/></svg>',
    reload: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg>',
    desktop: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>',
    laptop: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="4" width="16" height="11" rx="1.8"/><path d="M2 19h20"/></svg>',
    tablet: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="2.5" width="16" height="19" rx="2.2"/><line x1="12" y1="18" x2="12.01" y2="18"/></svg>',
    mobile: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="6" y="2.5" width="12" height="19" rx="2.2"/><line x1="12" y1="18" x2="12.01" y2="18"/></svg>',
    compact: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="7" y="4" width="10" height="16" rx="2"/><line x1="12" y1="16.5" x2="12.01" y2="16.5"/></svg>',
  };

  function cleanUri(raw) {
    if (typeof raw !== 'string') return '';
    const trimmed = raw.trim();
    if (!trimmed) return '';
    return trimmed.startsWith('file__') ? trimmed.slice(6) : trimmed;
  }

  function isHtmlUri(uri) {
    if (!uri) return false;
    const base = uri.split(/[?#]/)[0];
    return HTML_RE.test(base);
  }

  function resolveViewerUri(viewer) {
    const direct = cleanUri(viewer.getAttribute('data-active-file-uri'));
    if (direct) return direct;
    const line = viewer.querySelector('[data-file-uri]');
    const fromLine = cleanUri(line?.getAttribute('data-file-uri'));
    if (fromLine) return fromLine;
    const tabId = cleanUri(viewer.getAttribute('data-viewer-tab-id'));
    if (tabId && (tabId.startsWith('file://') || tabId.startsWith('/'))) return tabId;
    let node = viewer.parentElement;
    for (let depth = 0; node && depth < 6; depth += 1, node = node.parentElement) {
      const crumbs = node.querySelectorAll('nav[aria-label="File path breadcrumbs"] [data-uri]');
      if (crumbs.length) {
        const last = cleanUri(crumbs[crumbs.length - 1].getAttribute('data-uri'));
        if (last) return last;
      }
    }
    return '';
  }

  function basename(uri) {
    const clean = String(uri || '').split(/[?#]/)[0];
    try { return decodeURIComponent(clean.split('/').pop() || clean); }
    catch { return clean.split('/').pop() || clean; }
  }

  function createIconButton(iconKey, title, testId, onClick, className = 'agy-preview-icon-btn') {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = className;
    btn.innerHTML = ICONS[iconKey] || '';
    btn.title = title;
    btn.setAttribute('aria-label', title);
    btn.dataset.testid = testId;
    btn.addEventListener('click', onClick);
    return btn;
  }

  function mountPreview(container, initialUri) {
    const host = document.createElement('div');
    host.className = 'agy-html-preview-host';
    host.dataset.testid = 'agy-html-preview-host';

    const state = {
      container,
      host,
      rootUri: initialUri,
      currentPath: initialUri,
      history: [],
      mode: 'source', // 'source' | 'preview'
      viewport: 'desktop',
      loading: false,
      nonce: '',
      iframe: null,
      reqSeq: 0,
      error: '',
    };

    const fab = document.createElement('div');
    fab.className = 'agy-html-preview-fab';
    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'agy-preview-btn is-primary';
    openBtn.dataset.testid = 'agy-html-preview-toggle';
    openBtn.innerHTML = `${ICONS.eye}<span>预览</span>`;
    openBtn.title = '在独立沙箱中预览当前 HTML';
    openBtn.addEventListener('click', () => {
      state.mode = 'preview';
      render();
      void loadPreview({ path: state.currentPath });
    });
    fab.append(openBtn);

    const panel = document.createElement('div');
    panel.className = 'agy-html-preview-panel';
    panel.dataset.testid = 'agy-html-preview-panel';

    const bar = document.createElement('div');
    bar.className = 'agy-html-preview-bar';
    bar.dataset.testid = 'agy-html-preview-bar';

    const left = document.createElement('div');
    left.className = 'agy-html-preview-group';
    const backBtn = createIconButton('back', '返回上一页', 'agy-html-preview-back', () => {
      const prev = state.history.pop();
      if (!prev) return;
      state.currentPath = prev;
      render();
      void loadPreview({ path: prev });
    });
    const sourceBtn = createIconButton('code', '查看源码', 'agy-html-preview-source', () => {
      state.mode = 'source';
      render();
    });
    const reloadBtn = createIconButton('reload', '刷新预览', 'agy-html-preview-reload', () => {
      void loadPreview({ path: state.currentPath });
    });
    left.append(backBtn, sourceBtn, reloadBtn);

    const divider = document.createElement('span');
    divider.className = 'agy-preview-divider';
    divider.setAttribute('aria-hidden', 'true');
    left.append(divider);

    const seg = document.createElement('div');
    seg.className = 'agy-preview-segmented';
    seg.setAttribute('role', 'group');
    seg.setAttribute('aria-label', '预览视口尺寸');
    seg.dataset.testid = 'agy-html-preview-viewports';
    const vpButtons = new Map();
    for (const preset of VIEWPORTS) {
      const btn = createIconButton(preset.icon, preset.title, `agy-html-preview-vp-${preset.id}`, () => {
        state.viewport = preset.id;
        render();
      }, 'agy-preview-seg-btn');
      btn.dataset.viewport = preset.id;
      seg.append(btn);
      vpButtons.set(preset.id, btn);
    }
    const sizePill = document.createElement('span');
    sizePill.className = 'agy-preview-size-pill';
    sizePill.dataset.testid = 'agy-html-preview-size';
    left.append(seg, sizePill);

    const right = document.createElement('div');
    right.className = 'agy-html-preview-group agy-html-preview-meta';
    const titleEl = document.createElement('span');
    titleEl.className = 'agy-html-preview-title';
    titleEl.dataset.testid = 'agy-html-preview-title';
    const badge = document.createElement('span');
    badge.className = 'agy-html-preview-badge';
    badge.textContent = '沙箱预览';
    badge.title = '独立沙箱渲染（无同源 Cookie 与接口权限），支持同目录 CSS/JS/图片与相对 HTML 链接跳转。';
    right.append(titleEl, badge);
    bar.append(left, right);

    const stage = document.createElement('div');
    stage.className = 'agy-html-preview-stage';
    stage.dataset.testid = 'agy-html-preview-stage';

    const statusEl = document.createElement('div');
    statusEl.className = 'agy-html-preview-status';
    statusEl.setAttribute('role', 'status');

    const frameWrap = document.createElement('div');
    frameWrap.className = 'agy-html-preview-frame-wrap';

    const iframe = document.createElement('iframe');
    iframe.className = 'agy-html-preview-iframe';
    iframe.setAttribute('sandbox', 'allow-scripts allow-forms');
    iframe.setAttribute('referrerpolicy', 'no-referrer');
    iframe.setAttribute('title', 'HTML 沙箱预览');
    iframe.dataset.testid = 'agy-html-preview-iframe';
    state.iframe = iframe;

    frameWrap.append(iframe);
    stage.append(statusEl, frameWrap);
    panel.append(bar, stage);
    host.append(fab, panel);
    container.append(host);

    function render() {
      const previewing = state.mode === 'preview';
      const activeVp = VIEWPORTS.find(v => v.id === state.viewport) || VIEWPORTS[0];
      host.classList.toggle('is-preview', previewing);
      stage.classList.toggle('is-framed', activeVp.width > 0);
      stage.dataset.viewport = activeVp.id;
      if (activeVp.width > 0) {
        frameWrap.style.width = `${activeVp.width}px`;
      } else {
        frameWrap.style.width = '';
      }
      for (const [id, btn] of vpButtons) {
        const active = id === activeVp.id;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      }
      sizePill.textContent = activeVp.width > 0 ? `${activeVp.width}px` : '100%';
      sizePill.title = activeVp.title;
      backBtn.hidden = state.history.length === 0;
      backBtn.disabled = state.loading;
      reloadBtn.disabled = state.loading;
      titleEl.textContent = basename(state.currentPath);
      titleEl.title = state.currentPath;
      if (state.loading) {
        statusEl.textContent = '正在加载预览…';
        statusEl.dataset.tone = 'info';
        statusEl.hidden = false;
      } else if (state.error) {
        statusEl.textContent = state.error;
        statusEl.dataset.tone = 'error';
        statusEl.hidden = false;
      } else {
        statusEl.textContent = '';
        statusEl.hidden = true;
      }
      frameWrap.hidden = Boolean(state.error);
    }

    async function loadPreview(params) {
      if (!window.__agyPowertoolsWeb?.rpc) {
        state.error = '预览服务未就绪，请稍后刷新页面重试。';
        render();
        return;
      }
      const seq = ++state.reqSeq;
      state.loading = true;
      state.error = '';
      render();
      try {
        const result = await window.__agyPowertoolsWeb.rpc('preview.html', params);
        if (seq !== state.reqSeq) return;
        state.currentPath = result.path || state.currentPath;
        state.nonce = result.nonce || '';
        iframe.srcdoc = result.html || '';
        state.error = '';
      } catch (failure) {
        if (seq !== state.reqSeq) return;
        state.error = `预览失败：${failure.message}`;
      } finally {
        if (seq === state.reqSeq) {
          state.loading = false;
          render();
        }
      }
    }

    state.onMessage = event => {
      if (state.mode !== 'preview') return;
      if (!state.iframe || event.source !== state.iframe.contentWindow) return;
      const data = event.data;
      if (!data || data.type !== 'agy-html-preview-nav' || data.nonce !== state.nonce || typeof data.href !== 'string') return;
      const prev = state.currentPath;
      if (prev) state.history.push(prev);
      void loadPreview({ basePath: prev, href: data.href });
    };
    window.addEventListener('message', state.onMessage);

    state.updateUri = nextUri => {
      if (nextUri === state.rootUri) return;
      state.rootUri = nextUri;
      state.currentPath = nextUri;
      state.history = [];
      state.error = '';
      render();
      if (state.mode === 'preview') void loadPreview({ path: nextUri });
    };

    state.destroy = () => {
      window.removeEventListener('message', state.onMessage);
      host.remove();
      states.delete(container);
    };

    render();
    states.set(container, state);
    return state;
  }

  function syncPreviews() {
    const activeContainers = new Set();
    const viewers = document.querySelectorAll('.file-viewer-root');
    for (const viewer of viewers) {
      const container = viewer.parentElement;
      if (!container) continue;
      const uri = resolveViewerUri(viewer);
      if (!isHtmlUri(uri)) {
        const existing = states.get(container);
        if (existing) existing.destroy();
        continue;
      }
      activeContainers.add(container);
      const existing = states.get(container);
      if (existing) {
        if (!existing.host.isConnected) container.append(existing.host);
        existing.updateUri(uri);
      } else {
        mountPreview(container, uri);
      }
    }
    for (const host of document.querySelectorAll('.agy-html-preview-host')) {
      const container = host.parentElement;
      if (!container || !activeContainers.has(container)) {
        const existing = container && states.get(container);
        if (existing) existing.destroy();
        else host.remove();
      }
    }
  }

  let scheduled = false;
  const scheduleSync = () => {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      syncPreviews();
    });
  };

  window.__agySyncHtmlPreview = syncPreviews;
  const observer = new MutationObserver(scheduleSync);
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['data-active-file-uri', 'data-file-uri', 'data-viewer-tab-id', 'data-uri'],
  });
  scheduleSync();
})();
