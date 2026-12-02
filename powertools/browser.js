/* Same-origin transport for Powertools on agy-server; no CDP port is exposed. */
(() => {
  if (window !== window.top || window.__agyPowertoolsWeb) return;
  const endpoint = '/__agy-powertools/';
  const assetVersion = '14';
  let betaAiPromise = null;
  function loadBetaAiModule() {
    if (typeof globalThis.__agyBetaAi?.mountBetaAi === 'function') return Promise.resolve({ ok: true });
    if (betaAiPromise) return betaAiPromise;
    betaAiPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = `${endpoint}beta-ai.js?v=${assetVersion}`;
      script.onload = () => {
        if (typeof globalThis.__agyBetaAi?.mountBetaAi === 'function') resolve({ ok: true });
        else reject(Error('高级功能脚本初始化失败'));
      };
      script.onerror = () => reject(Error('加载高级功能模块失败'));
      document.head.append(script);
    }).catch(error => { betaAiPromise = null; throw error; });
    return betaAiPromise;
  }
  function rpcTimeoutMs(method) {
    if (method === 'beta.translateThinking' || method === 'beta.translateBatch') return 65000;
    if (method === 'beta.aiTest' || method === 'beta.aiListModels' || method === 'external.workers.send') return 30000;
    return 18000;
  }
  window.__agyPowertoolsWeb = { transport: 'same-origin' };
  window.__agyPowertoolsWeb.rpc = async (method, payload = {}) => {
    const response = await fetch(`${endpoint}rpc`, {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-Agy-Powertools': '1' },
      body: JSON.stringify({ ...payload, id: 1, method }), signal: AbortSignal.timeout(rpcTimeoutMs(method)),
    });
    const data = await response.json();
    if (!response.ok || data.error) throw Error(data.error || '插件服务暂时不可用');
    return data;
  };
  window.__agyPowertoolsHost = async payload => {
    let request;
    try {
      request = JSON.parse(payload);
      if (request.method === 'beta.ensureLoaded') {
        const reply = await loadBetaAiModule();
        window.__agyPowertoolsReceive?.(request.id, reply);
        return;
      }
      const response = await fetch(`${endpoint}rpc`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-Agy-Powertools': '1' },
        body: payload,
        signal: AbortSignal.timeout(rpcTimeoutMs(request.method)),
      });
      const reply = await response.json().catch(() => ({ error: '插件服务暂时不可用，请刷新页面重试。' }));
      if (response.status === 401) reply.error = '网页登录已过期，请重新登录后刷新。';
      if (request.method === 'customCss.set' && reply.ok && typeof reply.css === 'string') {
        globalThis.__agyApplyCustomCss?.(reply.css, reply.active, reply.revision);
      }
      if ((request.method === 'settings.set' || request.method === 'settings.reset') && !reply.error
          && typeof reply.customCssEnabled === 'boolean') {
        globalThis.__agyApplyCustomCss?.(globalThis.__agyCustomCss || '', Boolean(reply.enabled !== false && reply.customCssEnabled));
      }
      if (request.method === 'settings.import' && !reply.error && reply.settings
          && typeof reply.settings.customCssEnabled === 'boolean') {
        globalThis.__agyApplyCustomCss?.(globalThis.__agyCustomCss || '', Boolean(reply.settings.enabled !== false && reply.settings.customCssEnabled));
      }
      if (request.method === 'update.install' && !reply.error) {
        window.__agyPowertoolsWeb.updateInstalling = true;
        sessionStorage.setItem('agy-plugin-web-update-version', reply.version);
      }
      if (request.method === 'update.status') {
        if (window.__agyPowertoolsWeb.updateInstalling && reply.status === 'completed') {
          window.__agyPowertoolsWeb.updateInstalling = false;
          sessionStorage.removeItem('agy-plugin-web-update-version');
          location.reload();
        }
        if (['failed', 'rolled-back'].includes(reply.status)) window.__agyPowertoolsWeb.updateInstalling = false;
      }
      window.__agyPowertoolsReceive?.(request.id, reply);
    } catch (error) {
      if (request) window.__agyPowertoolsReceive?.(request.id, { error: error?.message || '插件连接失败，请稍后刷新页面。' });
    }
  };

  // Desktop-only controls must not suggest that server credentials or proxies can be changed.
  const restricted = ['multiAccount', 'autoSwitchAccount', 'proxyEnabled', 'fileContextMenu'];
  const style = document.createElement('style');
  style.textContent = [
    ...restricted.map(key => `[data-testid="agy-setting-row-${key}"] { opacity: .55; }`),
    '[data-testid="agy-settings-cat-accounts"] { display: none !important; }',
  ].join('\n');
  document.head.append(style);
  const accountStyle = document.createElement('style');
  accountStyle.textContent = `
    .agy-server-identity{min-width:0}
    .agy-server-email{display:block;font-size:15px;line-height:1.4;overflow-wrap:anywhere}
    .agy-server-meta{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-top:5px}
    .agy-server-alias,.agy-server-login,.agy-server-tier{font-size:11px;line-height:1.5;padding:1px 7px;border:1px solid var(--border,#333);border-radius:999px;color:var(--muted-foreground,#9ca3af)}
    .agy-server-alias{color:var(--foreground,#eee);background:var(--secondary,#222)}
    .agy-server-login.is-missing{color:var(--error,#ef4444);border-color:var(--error,#ef4444)}
    .agy-server-current{font-size:11px;padding:2px 8px;border-radius:999px;background:var(--primary,#2563eb);color:#fff;white-space:nowrap}
    .agy-server-actions{display:flex;align-items:center;gap:8px}
    .agy-server-icon-button{display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;padding:0;border:1px solid var(--border,#333);border-radius:8px;background:transparent;color:inherit;cursor:pointer}
    .agy-server-icon-button:hover{background:var(--secondary,#222)}
    .agy-server-alias-button{padding:0 2px;border:0;background:transparent;color:var(--muted-foreground,#9ca3af);font-size:11px;line-height:1.5;cursor:pointer;text-decoration:underline}
    .agy-server-alias-button:disabled{opacity:.4;cursor:default}
    .agy-server-quota{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px;margin-top:14px}
    .agy-server-quota-row{display:flex;flex-wrap:wrap;align-items:center;gap:6px;font-size:12px;padding:3px 0}
    .agy-server-quota-label{width:48px;flex:none;color:var(--muted-foreground,#9ca3af)}
    .agy-server-bar{height:6px;border-radius:3px;background:var(--border,#333);overflow:hidden;flex:1 1 100px;min-width:80px}
    .agy-server-fill{height:100%;border-radius:3px;transition:width .2s}
    .agy-server-fill.high{background:#22c55e}
    .agy-server-fill.mid{background:#f59e0b}
    .agy-server-fill.low{background:#ef4444}
    .agy-server-percent{width:42px;text-align:right;font-variant-numeric:tabular-nums}
    .agy-server-reset{font-size:11px;margin-left:auto}
    [data-server-account]{padding:16px}
    .pt-header{max-width:var(--pt-page-width,960px)}
    .pt-header>.pt-toolbar{min-width:0}
    [data-agy-web-notice]{width:100%;max-width:var(--pt-page-width,880px);margin:10px auto 0;font-size:12px;line-height:1.6;opacity:.65}
    .agy-server-button{cursor:pointer;padding:7px 12px;border:1px solid var(--border);border-radius:8px}
    .agy-server-button:disabled{opacity:.5;cursor:default}
    .agy-server-switch-pill{flex:none;cursor:pointer;padding:6px 14px;border:1px solid var(--border,#333);border-radius:999px;background:var(--secondary,#222);color:var(--muted-foreground,#9ca3af);font-size:12px;font-weight:600;white-space:nowrap}
    .agy-server-switch-pill.is-on{border-color:#22c55e;background:#22c55e22;color:#22c55e}
    .agy-server-switch-pill:disabled{opacity:.5;cursor:default}
    dialog.agy-server-confirm{position:fixed!important;inset:0!important;margin:0!important;width:100%!important;height:100%!important;max-width:none!important;max-height:none!important;border:0;padding:16px;box-sizing:border-box;background:transparent;color:var(--foreground,#eee);overflow:auto;transform:none!important}
    dialog.agy-server-confirm[open]{display:flex!important;align-items:center!important;justify-content:center!important}
    dialog.agy-server-confirm::backdrop{background:#0009}
    dialog.agy-server-confirm>.pt-card{width:min(480px,100%);max-height:calc(100dvh - 32px);margin:0!important;overflow:auto;box-sizing:border-box;background:var(--card,#16161a);padding:20px}
    .agy-server-modal-actions{display:flex;flex-wrap:wrap;gap:8px;justify-content:flex-end;margin-top:12px}
    .agy-server-confirm .agy-server-modal-actions .agy-server-button{width:auto!important;flex:0 1 auto}
    .agy-server-confirm input.agy-field{width:100%;margin-top:8px;padding:7px 10px;border:1px solid var(--border);border-radius:8px;background:var(--background);color:var(--foreground)}
    .agy-html-preview-host{position:absolute;inset:0;pointer-events:none;z-index:20}
    .agy-html-preview-host.is-preview{pointer-events:auto;background:var(--background,#111);display:flex;flex-direction:column}
    .agy-html-preview-fab{position:absolute;top:10px;right:18px;pointer-events:auto;z-index:2;display:flex;gap:6px}
    .agy-html-preview-host.is-preview .agy-html-preview-fab{display:none}
    .agy-html-preview-panel{display:none;flex:1 1 auto;min-height:0;flex-direction:column;width:100%;height:100%}
    .agy-html-preview-host.is-preview .agy-html-preview-panel{display:flex}
    .agy-html-preview-bar{flex:none;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;padding:6px 12px;border-bottom:1px solid var(--border,#2a2a2e);background:var(--card,var(--background,#16161a));color:var(--foreground,#eee);font-size:12px}
    .agy-html-preview-group{display:flex;align-items:center;gap:4px;min-width:0}
    .agy-html-preview-meta{margin-left:auto;max-width:45%;gap:8px}
    .agy-html-preview-title{font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .agy-html-preview-badge{flex:none;font-size:11px;padding:1px 7px;border-radius:999px;border:1px solid var(--border,#333);color:var(--muted-foreground,#9ca3af)}
    .agy-preview-btn{display:inline-flex;align-items:center;gap:5px;cursor:pointer;padding:5px 11px;border-radius:8px;border:1px solid var(--border,#333);background:var(--secondary,#222);color:var(--foreground,#eee);font-size:12px;line-height:1.3;font-weight:500;white-space:nowrap;box-shadow:0 2px 6px #0002;transition:background .15s,color .15s,border-color .15s}
    .agy-preview-btn:hover{filter:brightness(1.06)}
    .agy-preview-btn:disabled{opacity:.45;cursor:default}
    .agy-preview-btn.is-primary{border-color:var(--primary,#2563eb);background:var(--primary,#2563eb);color:#fff}
    .agy-preview-icon-btn{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border-radius:7px;border:1px solid transparent;background:transparent;color:var(--muted-foreground,#9ca3af);cursor:pointer;transition:background .15s,color .15s,border-color .15s}
    .agy-preview-icon-btn:hover{background:var(--secondary,color-mix(in srgb,var(--foreground,#888) 8%,transparent));color:var(--foreground,#eee)}
    .agy-preview-icon-btn:disabled{opacity:.4;cursor:default}
    .agy-preview-icon-btn[hidden]{display:none}
    .agy-preview-divider{width:1px;height:16px;margin:0 4px;background:var(--border,#333)}
    .agy-preview-segmented{display:inline-flex;align-items:center;gap:2px;padding:2px;border-radius:8px;border:1px solid var(--border,#333);background:color-mix(in srgb,var(--foreground,#888) 5%,transparent)}
    .agy-preview-seg-btn{display:inline-flex;align-items:center;justify-content:center;width:28px;height:24px;padding:0;border-radius:6px;border:0;background:transparent;color:var(--muted-foreground,#9ca3af);cursor:pointer;transition:background .15s,color .15s,box-shadow .15s}
    .agy-preview-seg-btn:hover{color:var(--foreground,#eee)}
    .agy-preview-seg-btn.is-active{background:var(--background,#fff);color:var(--foreground,#111);box-shadow:0 1px 2px #0002}
    .agy-preview-size-pill{margin-left:4px;font-size:11px;font-variant-numeric:tabular-nums;color:var(--muted-foreground,#9ca3af);min-width:38px}
    .agy-html-preview-stage{flex:1 1 auto;min-height:0;display:flex;flex-direction:column;align-items:stretch;justify-content:flex-start;overflow:auto;background:var(--background,#111)}
    .agy-html-preview-stage.is-framed{align-items:center;padding:16px;background:color-mix(in srgb,var(--background,#111) 90%,var(--foreground,#fff) 10%)}
    .agy-html-preview-status{padding:12px 16px;font-size:13px;color:var(--muted-foreground,#9ca3af)}
    .agy-html-preview-status[data-tone="error"]{color:var(--error,#ef4444)}
    .agy-html-preview-frame-wrap{flex:1 1 auto;min-height:0;width:100%;height:100%;display:flex}
    .agy-html-preview-stage.is-framed .agy-html-preview-frame-wrap{max-width:100%;min-height:min(780px,calc(100% - 8px));border-radius:16px;overflow:hidden;border:1px solid var(--border,#333);box-shadow:0 10px 30px #0003;background:#fff}
    .agy-html-preview-iframe{width:100%;height:100%;border:0;background:#fff}
  `;
  document.head.append(accountStyle);
  const updateControls = () => {
    const installButton = document.querySelector('[data-testid="agy-install-update"]');
    if (installButton && !installButton.dataset.webConfirmed) {
      installButton.dataset.webConfirmed = '1';
      installButton.addEventListener('click', event => {
        if (!window.confirm('更新 Powertools 插件？\n将校验新版、备份旧版并验证网页兼容性。失败会回滚，只重启插件桥接，不重启 Antigravity 或切换账号。')) {
          event.preventDefault(); event.stopPropagation();
        }
      }, true);
    }
    const updateRow = document.querySelector('[data-testid="agy-setting-row-updates"]');
    if (updateRow && !document.querySelector('[data-agy-plugin-update-notice]')) {
      const notice = document.createElement('p');
      notice.dataset.agyPluginUpdateNotice = '';
      notice.textContent = '插件更新将校验、备份并验证网页兼容性；失败自动回滚。不会重启 Antigravity 核心，账号和设置保留。';
      notice.style.cssText = 'font-size:12px;line-height:1.6;opacity:.65;margin:8px 12px';
      updateRow.after(notice);
    }
    for (const key of restricted) {
      const control = document.querySelector(`[data-testid="agy-setting-${key}"]`);
      if (control && !control.disabled) {
        control.disabled = true;
        control.title = '此桌面功能不适用于服务器；切号请使用内置的账号与额度页。';
      }
    }
    const accountRow = document.querySelector('[data-testid="agy-setting-row-multiAccount"]');
    if (accountRow) accountRow.style.display = 'none';
    const fileRow = document.querySelector('[data-testid="agy-setting-row-fileContextMenu"]');
    if (fileRow) fileRow.style.display = 'none';
    for (const title of ['账号与切换', '网络代理']) {
      const heading = [...document.querySelectorAll('h3')].find(node => node.textContent.trim() === title);
      const section = heading?.closest('.space-y-2');
      if (section) section.style.display = 'none';
    }
    const page = document.querySelector('[data-testid="agy-page-tabs"]');
    if (page && !document.querySelector('[data-agy-web-notice]')) {
      const note = document.createElement('p');
      note.dataset.agyWebNotice = '';
      note.textContent = '账号额度与手动切换在「账号与额度」页；自动切换开关与核心更新在「设置」页；费用仅为 API 参考估算，不是订阅账单。';
      const header = page.closest('.pt-header');
      (header || page.parentElement).after(note);
    }
  };
  let controlsScheduled = false;
  const scheduleControls = () => {
    if (controlsScheduled) return;
    controlsScheduled = true;
    requestAnimationFrame(() => {
      controlsScheduled = false;
      updateControls();
    });
  };
  const observer = new MutationObserver(scheduleControls);
  observer.observe(document.documentElement, { childList: true, subtree: true });
  scheduleControls();

  let loaded = false;
  const load = () => {
    if (loaded || !window.ReactDOM?.createRoot || !window.createFileRoute) return;
    loaded = true;
    const script = document.createElement('script');
    script.src = `${endpoint}ui.js?v=${assetVersion}`;
    script.onerror = () => console.warn('[Powertools] 插件加载失败，原 Antigravity 页面不受影响。');
    script.onload = () => {
      let attempts = 0;
      const verify = setInterval(() => {
        const healthy = window.__agyPowertools?.status?.healthy;
        const error = window.__agyCompatibilityError;
        if (healthy || error || ++attempts >= 60) {
          clearInterval(verify);
          if (!healthy) console.warn('[Powertools]', error || '插件未完成挂载，原页面仍可使用。');
        }
      }, 500);
    };
    const accounts = document.createElement('script');
    accounts.src = `${endpoint}accounts.js?v=${assetVersion}`;
    accounts.onload = () => document.head.append(script);
    accounts.onerror = script.onerror;
    document.head.append(accounts);
    clearInterval(timer);
  };
  const timer = setInterval(load, 250);
  load();
  setTimeout(() => clearInterval(timer), 30000);
  // Resume monitoring after a tab refresh or a temporary bridge restart.
  const activeUpdateStatuses = new Set(['preparing', 'downloading', 'verifying', 'installing']);
  let updatePending = false;
  let monitorTimer = null;
  const scheduleMonitor = active => {
    if (monitorTimer) clearTimeout(monitorTimer);
    monitorTimer = setTimeout(monitor, active ? 3000 : 30000);
  };
  const monitor = async () => {
    const tracked = Boolean(sessionStorage.getItem('agy-plugin-web-update-version') || window.__agyPowertoolsWeb.updateInstalling);
    if (document.visibilityState === 'hidden' && !tracked) {
      scheduleMonitor(false);
      return;
    }
    if (updatePending) return;
    updatePending = true;
    let active = tracked;
    try {
      const result = await window.__agyPowertoolsWeb.rpc('update.status');
      if (activeUpdateStatuses.has(result.status)) {
        sessionStorage.setItem('agy-plugin-web-update-version', result.version);
        active = true;
      } else if (result.status === 'completed' && sessionStorage.getItem('agy-plugin-web-update-version') === result.version) {
        sessionStorage.removeItem('agy-plugin-web-update-version');
        location.reload();
        return;
      } else if (['failed', 'rolled-back'].includes(result.status)) {
        sessionStorage.removeItem('agy-plugin-web-update-version');
        active = false;
      } else {
        active = false;
      }
    } catch { /* Retry when the bridge is back online. */ }
    finally {
      updatePending = false;
      scheduleMonitor(active);
    }
  };
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void monitor();
  });
  void monitor();
})();
