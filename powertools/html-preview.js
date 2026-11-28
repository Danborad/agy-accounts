/* Sandboxed HTML file preview overlay for agy-server file viewer. */
(() => {
  if (window !== window.top || window.__agyHtmlPreviewInit) return;
  window.__agyHtmlPreviewInit = true;

  const HTML_RE = /\.html?$/i;
  const states = new WeakMap();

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

  function createButton(label, testId, onClick, className = 'agy-preview-btn') {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = className;
    btn.textContent = label;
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
      viewport: 'desktop', // 'desktop' | 'mobile'
      loading: false,
      nonce: '',
      iframe: null,
      reqSeq: 0,
      error: '',
    };

    const fab = document.createElement('div');
    fab.className = 'agy-html-preview-fab';
    const openBtn = createButton('预览 HTML', 'agy-html-preview-toggle', () => {
      state.mode = 'preview';
      render();
      void loadPreview({ path: state.currentPath });
    }, 'agy-preview-btn is-primary');
    fab.append(openBtn);

    const panel = document.createElement('div');
    panel.className = 'agy-html-preview-panel';
    panel.dataset.testid = 'agy-html-preview-panel';

    const bar = document.createElement('div');
    bar.className = 'agy-html-preview-bar';
    bar.dataset.testid = 'agy-html-preview-bar';

    const left = document.createElement('div');
    left.className = 'agy-html-preview-group';
    const sourceBtn = createButton('查看源码', 'agy-html-preview-source', () => {
      state.mode = 'source';
      render();
    });
    const backBtn = createButton('← 返回', 'agy-html-preview-back', () => {
      const prev = state.history.pop();
      if (!prev) return;
      state.currentPath = prev;
      render();
      void loadPreview({ path: prev });
    });
    const viewportBtn = createButton('手机 390px', 'agy-html-preview-viewport', () => {
      state.viewport = state.viewport === 'desktop' ? 'mobile' : 'desktop';
      render();
    });
    const reloadBtn = createButton('刷新', 'agy-html-preview-reload', () => {
      void loadPreview({ path: state.currentPath });
    });
    left.append(sourceBtn, backBtn, viewportBtn, reloadBtn);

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
      host.classList.toggle('is-preview', previewing);
      stage.classList.toggle('is-mobile', state.viewport === 'mobile');
      viewportBtn.textContent = state.viewport === 'mobile' ? '桌面全宽' : '手机 390px';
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
