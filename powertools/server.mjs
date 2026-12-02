import { createServer } from 'node:http';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createAccountClient } from './account-client.mjs';
import { buildPreviewHtml } from './preview.mjs';

const MAX_BODY = 512 * 1024;
const RESTRICTED = { multiAccount: false, autoSwitchAccount: false, proxyEnabled: false, fileContextMenu: false };
const RESERVED_LOCAL_PORTS = new Set(['8765', '8766', '8790', '8791']);
const ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const ACCOUNT_ID = /^[\w.\-\u4e00-\u9fff]{1,64}$/u;
const STAGE_PROMPT = 'Use the user language.';
const STAGE_PROMPT_ZH = 'Use the user language. If the user writes in Chinese, write every visible progress update, plan item, and task description in Simplified Chinese. Keep code, commands, file paths, and proper nouns unchanged.';

export function localizeStagePrompt(source) {
  return typeof source === 'string' ? source.replace(STAGE_PROMPT, STAGE_PROMPT_ZH) : source;
}

export function adaptNativeBindings(source) {
  // 2.35 removed scrollContainerClassName from Popover.Content; use its stable popup marker instead.
  return source.replace("s.includes('scrollContainerClassName:')&&s.includes('arrowNavigable:')&&s.includes('matchTriggerWidth:')",
    "(s.includes('scrollContainerClassName:')||s.includes('data-popover-popup'))&&s.includes('arrowNavigable:')&&s.includes('matchTriggerWidth:')");
}

export function webSettings(settings) {
  return { ...settings, ...RESTRICTED };
}

export function validateSettings(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw Error('设置格式无效');
  for (const [key, value] of Object.entries(RESTRICTED)) {
    if (Object.hasOwn(patch, key) && patch[key] !== value) throw Error('此功能暂不支持网页版，请使用原账号面板或主机配置。');
  }
  if (Object.keys(patch).some(key => key.startsWith('proxy'))) {
    throw Error('网页版不能修改服务端代理，请在主机配置。');
  }
}

export function adaptPluginSource(source, settings) {
  const sentinel = 'https://agy-powertools.invalid';
  if (!source.includes(`location.origin===${JSON.stringify(sentinel)}`)) throw Error('插件来源检查结构不兼容');
  source = source.replace(`location.origin===${JSON.stringify(sentinel)}`, 'Boolean(globalThis.__agyPowertoolsWeb)');
  source = source.replace(/^globalThis\.__agyInitialSettings=.*;$/m,
    `globalThis.__agyInitialSettings=${JSON.stringify(webSettings(settings))};`);
  source = adaptNativeBindings(localizeStagePrompt(source));
  const slot = "tab==='quota'?h(Quotas)";
  const aboutSlot = /^([ \t]*)h\(About\)(\)?,)$/gm;
  if (!source.includes(slot) || !source.includes("['quota',opts.multiAccount?") || !aboutSlot.test(source)) {
    throw Error('插件账号页结构不兼容，停止注入');
  }
  aboutSlot.lastIndex = 0;
  source = source.replaceAll(slot, "tab==='quota'?h(globalThis.__agyWebAccountsPanel)");
  source = source.replaceAll("['quota',opts.multiAccount?text('账号与额度','Accounts & Quota'):'额度']", "['quota','账号与额度']");
  source = source.replaceAll("['quota',opts.multiAccount?text('账号与额度','Accounts & Quota'):text('额度','Quota')]", "['quota','账号与额度']");
  return source.replace(aboutSlot,
    '$1h(globalThis.__agyWebFailoverSetting),h(globalThis.__agyWebCoreUpdate),h(About)$2');
}

export function managedHub(home, service = 'agy-server') {
  const unit = service.endsWith('.service') ? service : `${service}.service`;
  const dir = join(home, '.gemini', 'antigravity', 'daemon');
  const candidates = [];
  for (const name of readdirSync(dir)) {
    if (!/^hub_.*\.json$/.test(name)) continue;
    try {
      const hub = JSON.parse(readFileSync(join(dir, name), 'utf8'));
      if (!Number.isInteger(hub.pid) || hub.pid <= 0 || !Number.isInteger(hub.httpsPort)
          || hub.httpsPort < 1 || hub.httpsPort > 65535) continue;
      const groups = readFileSync(`/proc/${hub.pid}/cgroup`, 'utf8').split('\n');
      if (groups.some(line => line.split(':').at(-1).split('/').includes(unit))) candidates.push(hub);
    } catch { /* Ignore stale daemon records. */ }
  }
  if (candidates.length !== 1) throw Error('无法确认受管 Antigravity 进程，请稍后刷新。');
  return candidates[0];
}

async function importOptional(pluginDir, relPath) {
  const full = join(pluginDir, 'lib', relPath);
  if (!existsSync(full)) return null;
  return import(pathToFileURL(full).href);
}

export async function loadPlugin(pluginDir, dataDir, appDataDir) {
  const module = name => import(pathToFileURL(join(pluginDir, 'lib', `${name}.mjs`)).href);
  const [native, cache, sessions, analytics, settings, prices, quotas, subagents, updates] = await Promise.all(
    ['native-host', 'native-cache', 'session-parser', 'analytics', 'settings', 'pricing', 'quota', 'subagents', 'updates'].map(module),
  );
  const [aiProvider, aiProvidersStore, translatorMod, intentMod, localesMod, searchMod, externalMod, autoAllowMod] = await Promise.all([
    importOptional(pluginDir, 'ai-provider.mjs'),
    importOptional(pluginDir, 'ai-providers-store.mjs'),
    importOptional(pluginDir, 'translator.mjs'),
    importOptional(pluginDir, 'intent-predictor.mjs'),
    importOptional(pluginDir, 'locales/index.mjs'),
    importOptional(pluginDir, 'transcript-search.mjs'),
    importOptional(pluginDir, 'external-agent.mjs'),
    importOptional(pluginDir, 'native-auto-allow.mjs'),
  ]);
  const version = JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8')).version;
  const store = settings.createSettingsStore(dataDir);
  const pricing = prices.createPricingStore(dataDir);
  const fx = typeof prices.createExchangeRateStore === 'function' ? prices.createExchangeRateStore(dataDir) : null;
  const quota = quotas.createQuotaTracker(dataDir);
  const parse = (id, execution) => sessions.parseSessionData(id, { appDataDir, includeSessions: false, strict: true, execution });
  const usage = () => analytics.usageDashboard(appDataDir);
  const aiProviders = aiProvidersStore?.createAiProvidersStore(dataDir) || null;
  const thinkingTranslator = translatorMod?.createThinkingTranslator({ dataDir }) || null;
  const intentPredictor = intentMod?.createIntentPredictor() || null;
  const externalAgent = externalMod?.createExternalAgentService({ dataDir, providerStore: aiProviders }) || null;
  const betaPath = join(pluginDir, 'lib', 'native-beta-ai.js');
  const betaScript = existsSync(betaPath) ? readFileSync(betaPath, 'utf8') : '';
  return {
    version, dataDir, store, settingsMod: settings, pricing, fx, quota, parse, usage, native, cache, subagents, updates,
    aiProvider, aiProviders, thinkingTranslator, intentPredictor, localesMod, searchMod, externalAgent, autoAllowMod, betaScript,
  };
}

function redactSecret(msg, ...secrets) {
  let text = typeof msg === 'string' ? msg : String(msg || '');
  for (const secret of secrets) {
    const key = typeof secret === 'string' ? secret.trim() : '';
    if (key && key.length >= 4) text = text.split(key).join('[REDACTED]');
  }
  return text;
}

function assertSafeAiUrl(plugin, rawUrl) {
  if (!rawUrl) return;
  try {
    const parsed = new URL(rawUrl);
    const loopback = plugin.aiProvider?.isLoopbackHost
      ? plugin.aiProvider.isLoopbackHost(parsed.hostname)
      : ['localhost', '127.0.0.1', '[::1]', '::1'].includes(parsed.hostname.toLowerCase());
    if (loopback) {
      const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
      if (RESERVED_LOCAL_PORTS.has(port)) throw Error('禁止将管理服务自身地址作为自定义供应商');
    }
  } catch (err) {
    if (err.message.includes('管理服务')) throw err;
  }
}

function resolveAiEndpoint(plugin, request) {
  if (!plugin.aiProvider || !plugin.aiProviders) throw Error('当前插件版本不支持自定义 AI 供应商');
  const providerId = typeof request?.providerId === 'string' ? request.providerId.trim() : '';
  let protocol;
  let baseUrl;
  let apiKey;
  if (providerId) {
    const saved = plugin.aiProviders.get(providerId);
    if (!saved) return { ok: false, code: 'provider-not-found', error: `未找到 AI 供应商: ${providerId}` };
    protocol = (typeof request.protocol === 'string' && request.protocol.trim())
      ? request.protocol
      : ((typeof request.provider === 'string' && request.provider.trim()) ? request.provider : saved.protocol);
    baseUrl = request.baseUrl !== undefined ? request.baseUrl : saved.baseUrl;
    apiKey = request.apiKey !== undefined ? request.apiKey : saved.apiKey;
  } else {
    protocol = request?.protocol || request?.provider || '';
    baseUrl = request?.baseUrl;
    apiKey = typeof request?.apiKey === 'string' ? request.apiKey : '';
  }
  const cleanKey = typeof apiKey === 'string' ? apiKey.trim() : '';
  const endpoint = plugin.aiProvider.validateAiEndpoint({
    protocol,
    baseUrl,
    apiKey: cleanKey,
    requireKeyForRemote: true,
  });
  if (!endpoint.ok) return { ok: false, code: endpoint.code, error: endpoint.error };
  assertSafeAiUrl(plugin, endpoint.baseUrl);
  const resolvedProtocol = endpoint.protocol || endpoint.provider;
  return {
    ok: true,
    provider: resolvedProtocol,
    protocol: resolvedProtocol,
    baseUrl: endpoint.baseUrl || plugin.aiProvider.DEFAULT_BASE_URLS?.[resolvedProtocol] || '',
    apiKey: cleanKey,
  };
}

function resolveAiModel(plugin, rawModelRef) {
  if (!plugin.aiProvider || !plugin.aiProviders) return { ok: false, code: 'unsupported', error: '当前插件版本不支持自定义模型' };
  const found = plugin.aiProviders.resolveModel(rawModelRef);
  if (!found.ok) return { ok: false, code: found.code, error: found.error };
  const endpoint = plugin.aiProvider.validateAiEndpoint({
    protocol: found.protocol,
    baseUrl: found.baseUrl,
    apiKey: found.apiKey,
    requireKeyForRemote: true,
  });
  if (!endpoint.ok) return { ok: false, code: endpoint.code, error: endpoint.error };
  assertSafeAiUrl(plugin, endpoint.baseUrl);
  const resolvedProtocol = endpoint.protocol || endpoint.provider || found.protocol;
  return {
    ok: true,
    provider: resolvedProtocol,
    protocol: resolvedProtocol,
    baseUrl: endpoint.baseUrl || plugin.aiProvider.DEFAULT_BASE_URLS?.[resolvedProtocol] || found.baseUrl,
    apiKey: found.apiKey,
    model: found.model,
  };
}

export function createBridge({ plugin, secret, home = homedir(), service = 'agy-server', scriptSource,
                                accountScript = '', accountClient }) {
  let cachedUi;
  let buildingUi;
  let releaseCache;
  let releaseChecking;
  let customCssRevision = 0;
  const translateAborts = new Map();
  const predictAborts = new Map();

  const abortAll = map => {
    for (const ctrl of map.values()) { try { ctrl.abort(); } catch {} }
    map.clear();
  };

  const abortById = (map, reqId) => {
    const clean = typeof reqId === 'string' ? reqId.trim() : '';
    const ctrl = clean && map.get(clean);
    if (!ctrl) return false;
    map.delete(clean);
    try { ctrl.abort(); } catch {}
    return true;
  };

  async function runAbortable(map, reqId, fn) {
    abortById(map, reqId);
    const ctrl = new AbortController();
    map.set(reqId, ctrl);
    try {
      return await fn(ctrl.signal);
    } finally {
      if (map.get(reqId) === ctrl) map.delete(reqId);
    }
  }

  function resolveTranslateTarget(request, current) {
    const targetLang = typeof request.targetLang === 'string' && request.targetLang.trim()
      ? request.targetLang.trim() : current.language;
    const engine = current.betaThinkingEngine === 'ai' ? 'ai' : 'free';
    if (engine !== 'ai') return { ok: true, targetLang, engine, aiConfig: null };
    const resolved = resolveAiModel(plugin, (current.betaAiTranslateModel || current.betaAiModel || '').trim());
    if (!resolved.ok) return { ok: false, engine, code: resolved.code, error: resolved.error };
    return {
      ok: true, targetLang, engine,
      aiConfig: { provider: resolved.protocol, baseUrl: resolved.baseUrl, model: resolved.model, apiKey: resolved.apiKey },
    };
  }

  const authorized = req => {
    const actual = Buffer.from(req.headers['x-agy-powertools-bridge'] || '');
    const expected = Buffer.from(secret);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  };
  const frontend = async () => {
    const hub = managedHub(home, service);
    const key = `${hub.pid}:${hub.httpsPort}:${plugin.version}`;
    if (cachedUi?.key === key) return cachedUi.source;
    if (buildingUi) return buildingUi;
    buildingUi = (async () => {
      const bundle = await plugin.cache.readLocalBundle(`https://127.0.0.1:${hub.httpsPort}`);
      const names = plugin.cache.declaredNativeNames(bundle.source);
      if (!names.length) throw Error('未找到网页组件');
      const settingsObj = webSettings(plugin.store.get());
      const source = adaptPluginSource(
        plugin.native.nativeSource('https://agy-powertools.invalid', names,
          plugin.dataDir ? { dataDir: plugin.dataDir, settingsObj } : undefined),
        settingsObj,
      );
      cachedUi = { key, source };
      return source;
    })();
    try { return await buildingUi; } finally { buildingUi = null; }
  };
  const rpc = async request => {
    if (!request || typeof request !== 'object' || Array.isArray(request)
        || !Number.isSafeInteger(request.id) || request.id <= 0 || typeof request.method !== 'string') throw Error('请求格式无效');
    const current = webSettings(plugin.store.get());
    if (!current.enabled && !request.method.startsWith('serverAccounts.') && !request.method.startsWith('coreUpdate.')
        && !['i18n.pack', 'customCss.get', 'customCss.set', 'settings.get', 'settings.set', 'settings.reset',
          'settings.export', 'settings.import', 'update.check', 'update.status', 'update.install',
          'preview.html', 'beta.ensureLoaded'].includes(request.method)) {
      throw Error('Powertools 已关闭');
    }
    switch (request.method) {
      case 'coreUpdate.status':
      case 'coreUpdate.check':
        if (!accountClient) throw Error('核心更新后端未接入');
        return accountClient(request.method === 'coreUpdate.check' ? 'core_update_check' : 'core_update_status');
      case 'coreUpdate.apply':
        if (!accountClient || request.confirmed !== true || !/^\d+\.\d+\.\d+$/.test(request.version || '')) {
          throw Error('核心更新需要确认并指定已检查的版本');
        }
        return accountClient('core_update_apply', { version: request.version, confirmed: true });
      case 'serverAccounts.list':
      case 'serverAccounts.refresh':
        if (!accountClient) throw Error('账号后端未接入');
        return accountClient(request.method.split('.')[1]);
      case 'serverAccounts.switch':
        if (!accountClient) throw Error('账号后端未接入');
        if (request.confirmed !== true || typeof request.accountId !== 'string'
            || !ACCOUNT_ID.test(request.accountId)
            || ['.', '..'].includes(request.accountId) || typeof request.expectedCurrentId !== 'string') {
          throw Error('切换请求无效或未确认');
        }
        return accountClient('switch', { accountId: request.accountId,
          expectedCurrentId: request.expectedCurrentId, confirmed: true });
      case 'serverAccounts.alias':
        if (!accountClient) throw Error('账号后端未接入');
        if (typeof request.accountId !== 'string' || !ACCOUNT_ID.test(request.accountId)
            || ['.', '..'].includes(request.accountId)
            || typeof request.alias !== 'string' || request.alias.length > 60) {
          throw Error('账号备注无效');
        }
        return accountClient('alias', { accountId: request.accountId, alias: request.alias });
      case 'serverAccounts.failoverGet':
        if (!accountClient) throw Error('账号后端未接入');
        return accountClient('failover_status');
      case 'serverAccounts.failoverSet':
        if (!accountClient || typeof request.enabled !== 'boolean') throw Error('自动切换开关参数无效');
        return accountClient('failover_set', { enabled: request.enabled });
      case 'i18n.pack': {
        const lang = typeof request.language === 'string' && request.language ? request.language : current.language;
        return {
          pack: plugin.localesMod?.getLocalePack ? plugin.localesMod.getLocalePack(lang) : {},
          custom: plugin.native?.loadCustomI18n && plugin.dataDir ? plugin.native.loadCustomI18n(plugin.dataDir, lang) : [],
        };
      }
      case 'customCss.get': {
        if (!plugin.dataDir || !plugin.native?.loadCustomCss) throw Error('当前版本不支持自定义 CSS');
        const css = plugin.native.loadCustomCss(plugin.dataDir);
        const maxBytes = plugin.native.CUSTOM_CSS_MAX_BYTES || 256 * 1024;
        return {
          ok: true,
          css,
          path: join(plugin.dataDir, 'custom.css'),
          bytes: Buffer.byteLength(css, 'utf8'),
          maxBytes,
          enabled: current.customCssEnabled === true,
          active: Boolean(current.enabled && current.customCssEnabled === true),
          revision: customCssRevision,
        };
      }
      case 'customCss.set': {
        if (!plugin.dataDir || !plugin.native?.saveCustomCss) throw Error('当前版本不支持自定义 CSS');
        if (typeof request.css !== 'string') throw Error('自定义 CSS 必须是字符串');
        const saved = plugin.native.saveCustomCss(plugin.dataDir, request.css);
        customCssRevision += 1;
        cachedUi = undefined;
        return {
          ...saved,
          enabled: current.customCssEnabled === true,
          active: Boolean(current.enabled && current.customCssEnabled === true),
          revision: customCssRevision,
        };
      }
      case 'settings.get': return current;
      case 'settings.set': {
        validateSettings(request.settings);
        const next = webSettings(plugin.store.set(request.settings));
        cachedUi = undefined;
        if (!next.betaThinkingTranslate) {
          abortAll(translateAborts);
          try { plugin.thinkingTranslator?.purgeCache?.(); } catch {}
        }
        if (!next.betaComposerPredict) {
          abortAll(predictAborts);
          try { plugin.intentPredictor?.clear?.(); } catch {}
        }
        return next;
      }
      case 'settings.reset': {
        if (typeof plugin.store.reset !== 'function') throw Error('当前版本不支持重置设置');
        const next = webSettings(plugin.store.reset());
        cachedUi = undefined;
        abortAll(translateAborts);
        abortAll(predictAborts);
        try { plugin.thinkingTranslator?.purgeCache?.(); } catch {}
        try { plugin.intentPredictor?.clear?.(); } catch {}
        return next;
      }
      case 'settings.export':
        if (!plugin.settingsMod?.exportSettingsPayload) throw Error('当前版本不支持导出配置');
        return plugin.settingsMod.exportSettingsPayload(current, { pluginVersion: plugin.version });
      case 'settings.import': {
        if (!plugin.settingsMod?.sanitizeImportedSettings) throw Error('当前版本不支持导入配置');
        const sanitized = plugin.settingsMod.sanitizeImportedSettings(request.payload);
        const next = webSettings(plugin.store.set(sanitized.patch));
        cachedUi = undefined;
        return {
          settings: next,
          appliedCount: sanitized.appliedCount,
          importedKeys: sanitized.importedKeys,
          skippedKeys: sanitized.skippedKeys,
          strippedProxyAuth: sanitized.strippedProxyAuth,
        };
      }
      case 'sessions.search': {
        if (!current.sessionSearch) throw Error('会话全文搜索功能已关闭');
        if (!plugin.searchMod?.searchTranscriptsAsync) throw Error('当前版本不支持会话全文搜索');
        return plugin.searchMod.searchTranscriptsAsync(typeof request.query === 'string' ? request.query : '', {
          scope: request.scope,
          conversationIds: Array.isArray(request.conversationIds) ? request.conversationIds : undefined,
          excludeIds: Array.isArray(request.excludeIds) ? request.excludeIds : undefined,
          maxResults: request.maxResults,
        });
      }
      case 'state': {
        if (typeof request.conversationId !== 'string' || !ID.test(request.conversationId)) throw Error('会话标识无效');
        const parsed = plugin.parse(request.conversationId, request.execution);
        const pricingMode = current.pricingMode || 'standard';
        const priced = plugin.native?.pricedSession
          ? plugin.native.pricedSession(parsed, plugin.pricing.get().rates, current)
          : { ...parsed, costUsd: plugin.subagents.estimateRequestsCost(parsed.requests, plugin.pricing.get().rates, { pricingMode }), settings: current };
        return priced;
      }
      case 'subagents.stats': {
        if (!Array.isArray(request.conversationIds) || request.conversationIds.length > 32
            || request.conversationIds.some(id => typeof id !== 'string' || !ID.test(id))) throw Error('会话列表无效');
        const items = {};
        const pricingMode = current.pricingMode || 'standard';
        for (const id of new Set(request.conversationIds)) {
          const summary = plugin.subagents.summarizeSubagentSession(plugin.parse(id), plugin.pricing.get().rates, { pricingMode });
          if (summary) items[id] = summary;
        }
        return { items };
      }
      case 'dashboard': {
        const data = plugin.usage();
        const pricing = plugin.pricing.get();
        const pricingMode = current.pricingMode || 'standard';
        const fxRates = plugin.fx?.getRates ? plugin.fx.getRates() : undefined;
        const email = typeof request.accountKey === 'string' ? request.accountKey.trim().toLowerCase().slice(0, 254) : '';
        return {
          ...data,
          pricing: { ...pricing, mode: pricingMode },
          ...(fxRates ? { fxRate: fxRates.CNY, fxRates } : {}),
          quotaSamples: plugin.quota.samples(email),
          accountEmails: [],
          activeAccountEmail: email,
          requests: data.requests.map(row => ({
            ...row,
            costUsd: plugin.subagents.estimateRequestsCost([row], pricing.rates, { pricingMode }),
          })),
        };
      }
      case 'quota.observe':
        if (!Array.isArray(request.groups) || request.groups.length > 30) throw Error('额度格式无效');
        return plugin.quota.observe(request.groups, plugin.usage().requests, plugin.pricing.get().rates, Date.now(), request.accountKey,
          { knownAccountCount: 2 }); // Do not attribute old requests to the current account.
      case 'pricing.refresh': return plugin.pricing.refresh();
      case 'proxy.status': return { configured: false, active: false, mismatch: false, canRelaunch: false, managedByPowertools: false };
      case 'beta.ensureLoaded':
        return { ok: true };
      case 'beta.providersList':
        if (!plugin.aiProviders) throw Error('当前插件版本不支持自定义 AI 供应商');
        return { ok: true, providers: plugin.aiProviders.list() };
      case 'beta.providerSave': {
        if (!plugin.aiProviders) throw Error('当前插件版本不支持自定义 AI 供应商');
        const input = request.provider && typeof request.provider === 'object' && !Array.isArray(request.provider)
          ? request.provider
          : (() => {
            const { id: _rpcId, method: _method, providerId, ...rest } = request;
            return { ...rest, id: typeof providerId === 'string' ? providerId : '' };
          })();
        assertSafeAiUrl(plugin, typeof input.baseUrl === 'string' ? input.baseUrl.trim() : '');
        const saved = plugin.aiProviders.upsert(input);
        return saved.ok
          ? { ok: true, provider: saved.provider, providers: saved.providers }
          : { ok: false, code: saved.code, error: saved.error };
      }
      case 'beta.providerDelete': {
        if (!plugin.aiProviders) throw Error('当前插件版本不支持自定义 AI 供应商');
        const targetId = typeof request.providerId === 'string'
          ? request.providerId.trim()
          : (typeof request.id === 'string' ? request.id.trim() : '');
        const removedRes = plugin.aiProviders.remove(targetId);
        let currentSettings = current;
        if (removedRes.removed && targetId) {
          const prefix = `${targetId}::`;
          const patch = {};
          for (const key of ['betaAiModel', 'betaAiTranslateModel', 'betaAiPredictModel', 'externalWorkerTarget']) {
            if (typeof currentSettings[key] === 'string' && currentSettings[key].startsWith(prefix)) patch[key] = '';
          }
          if (Object.keys(patch).length > 0) {
            currentSettings = webSettings(plugin.store.set(patch));
            cachedUi = undefined;
          }
        }
        return { ok: true, removed: Boolean(removedRes.removed), providers: removedRes.providers, settings: currentSettings };
      }
      case 'beta.aiListModels': {
        const resolved = resolveAiEndpoint(plugin, request);
        if (!resolved.ok) return { ok: false, models: [], code: resolved.code, error: resolved.error };
        const listed = await plugin.aiProvider.listModels({
          protocol: resolved.protocol,
          provider: resolved.protocol,
          baseUrl: resolved.baseUrl,
          apiKey: resolved.apiKey,
          home,
          env: process.env,
        });
        return {
          ok: Boolean(listed?.ok),
          models: Array.isArray(listed?.models) ? listed.models : [],
          ...(listed?.ok ? {} : { code: listed?.code, error: redactSecret(listed?.error || '获取模型列表失败', resolved.apiKey) }),
        };
      }
      case 'beta.aiTest': {
        const rawModel = typeof request.model === 'string' ? request.model.trim() : '';
        const useModelRef = !request.providerId && !request.protocol && !request.provider && rawModel.includes('::');
        const resolved = useModelRef ? resolveAiModel(plugin, rawModel) : resolveAiEndpoint(plugin, request);
        if (!resolved.ok) return { ok: false, latencyMs: 0, model: '', code: resolved.code, error: resolved.error };
        const targetModel = useModelRef ? resolved.model : rawModel;
        const tested = await plugin.aiProvider.testConnection({
          protocol: resolved.protocol,
          provider: resolved.protocol,
          baseUrl: resolved.baseUrl,
          model: targetModel,
          apiKey: resolved.apiKey,
          home,
          env: process.env,
        });
        return {
          ok: Boolean(tested?.ok),
          latencyMs: Number(tested?.latencyMs) || 0,
          model: typeof tested?.model === 'string' ? tested.model : targetModel,
          ...(tested?.ok ? {} : { code: tested?.code, error: redactSecret(tested?.error || '连通性测试失败', resolved.apiKey) }),
        };
      }
      case 'beta.translateThinking': {
        if (!plugin.thinkingTranslator) throw Error('当前插件版本不支持思维过程翻译');
        if (current.betaThinkingTranslate !== true) {
          return { ok: false, text: '', cached: false, engineUsed: '', code: 'disabled', error: '思维过程翻译未启用' };
        }
        const cfg = resolveTranslateTarget(request, current);
        if (!cfg.ok) return { ok: false, text: '', cached: false, engineUsed: cfg.engine, code: cfg.code, error: cfg.error };
        const reqId = typeof request.reqId === 'string' && request.reqId.trim() ? request.reqId.trim() : `tr-${request.id}`;
        const text = typeof request.text === 'string' ? request.text : '';
        const contextPrev = typeof request.contextPrev === 'string' ? request.contextPrev : '';
        try {
          const res = await runAbortable(translateAborts, reqId, signal =>
            plugin.thinkingTranslator.translate({ text, targetLang: cfg.targetLang, engine: cfg.engine, aiConfig: cfg.aiConfig, contextPrev, signal }));
          return {
            ok: Boolean(res?.ok !== false),
            text: typeof res?.text === 'string' ? res.text : '',
            cached: Boolean(res?.cached),
            engineUsed: typeof res?.engine === 'string' && res.engine ? res.engine : cfg.engine,
            ...(res?.skipped ? { skipped: true } : {}),
            ...(res?.transport ? { transport: res.transport } : {}),
          };
        } catch (err) {
          if (err?.name === 'AbortError' || err?.code === 'ABORT_ERR') {
            return { ok: false, aborted: true, text: '', cached: false, engineUsed: cfg.engine, error: 'Request aborted' };
          }
          return {
            ok: false, text: '', cached: false, engineUsed: cfg.engine,
            code: err?.code || 'translate-failed',
            error: redactSecret(err?.message || '翻译失败', cfg.aiConfig?.apiKey || ''),
          };
        }
      }
      case 'beta.translateBatch': {
        if (!plugin.thinkingTranslator) throw Error('当前插件版本不支持活动翻译');
        if (current.betaThinkingTranslate !== true || current.betaActivityTranslate !== true || current.betaThinkingTrigger === 'manual') {
          return { ok: false, items: [], results: [], engineUsed: '', code: 'disabled', error: 'Activity translation is disabled' };
        }
        const cfg = resolveTranslateTarget(request, current);
        if (!cfg.ok) return { ok: false, items: [], results: [], engineUsed: cfg.engine, code: cfg.code, error: cfg.error };
        const reqId = typeof request.reqId === 'string' && request.reqId.trim() ? request.reqId.trim() : `act-${request.id}`;
        const rawItems = Array.isArray(request.items) ? request.items : (Array.isArray(request.texts) ? request.texts : []);
        const items = rawItems.slice(0, 16).map(item => String(item ?? '').slice(0, 1000));
        try {
          const res = await runAbortable(translateAborts, reqId, signal =>
            plugin.thinkingTranslator.translateBatch({
              texts: items, items, targetLang: cfg.targetLang, engine: cfg.engine, aiConfig: cfg.aiConfig,
              maxConcurrency: cfg.engine === 'ai' ? 2 : 4, signal,
            }));
          const outList = Array.isArray(res?.results) ? res.results : (Array.isArray(res?.items) ? res.items : []);
          return {
            ok: Boolean(res?.ok !== false),
            items: outList,
            results: outList,
            engineUsed: typeof res?.engine === 'string' && res.engine ? res.engine : cfg.engine,
            ...(res?.transport ? { transport: res.transport } : {}),
          };
        } catch (err) {
          if (err?.name === 'AbortError' || err?.code === 'ABORT_ERR') {
            return { ok: false, aborted: true, items: [], results: [], engineUsed: cfg.engine, error: 'Request aborted' };
          }
          return {
            ok: false, items: [], results: [], engineUsed: cfg.engine,
            code: err?.code || 'translate-failed',
            error: redactSecret(err?.message || '翻译失败', cfg.aiConfig?.apiKey || ''),
          };
        }
      }
      case 'beta.abortTranslate':
        return { ok: true, aborted: abortById(translateAborts, request.reqId) };
      case 'beta.clearTranslateCache':
        plugin.thinkingTranslator?.purgeCache?.();
        return { ok: true };
      case 'beta.predictIntent': {
        if (!plugin.intentPredictor) throw Error('当前插件版本不支持意图预测');
        if (current.betaComposerPredict !== true) {
          return { ok: false, suggestion: '', skipped: true, code: 'disabled', error: '输入框意图预测未启用' };
        }
        const reqId = typeof request.reqId === 'string' && request.reqId.trim() ? request.reqId.trim() : `pr-${request.id}`;
        const resolved = resolveAiModel(plugin, (current.betaAiPredictModel || current.betaAiModel || '').trim());
        if (!resolved.ok) return { ok: false, suggestion: '', skipped: true, code: resolved.code, error: resolved.error };
        const res = await runAbortable(predictAborts, reqId, signal =>
          plugin.intentPredictor.predict({
            conversationId: typeof request.conversationId === 'string' ? request.conversationId : '',
            turnId: typeof request.turnId === 'string' ? request.turnId : '',
            turns: Array.isArray(request.turns) ? request.turns : [],
            language: typeof request.language === 'string' ? request.language : '',
            aiConfig: { provider: resolved.protocol, baseUrl: resolved.baseUrl, model: resolved.model, apiKey: resolved.apiKey },
            home, env: process.env, signal,
          }));
        return {
          ok: Boolean(res?.ok),
          suggestion: typeof res?.suggestion === 'string' ? res.suggestion : '',
          skipped: Boolean(res?.skipped),
          ...(res?.cached ? { cached: true } : {}),
          ...(res?.aborted ? { aborted: true } : {}),
          ...(!res?.ok && res?.error ? { code: res.code, error: redactSecret(res.error, resolved.apiKey) } : {}),
        };
      }
      case 'beta.abortPredict':
        return { ok: true, aborted: abortById(predictAborts, request.reqId) };
      case 'autoAllow.log': {
        if (!plugin.dataDir || !plugin.native?.appendAutoAllowLog) throw Error('当前版本不支持自动允许日志');
        const saved = plugin.native.appendAutoAllowLog(plugin.dataDir, request.entry);
        return { ok: Boolean(saved), entry: saved };
      }
      case 'autoAllow.history': {
        if (!plugin.dataDir || !plugin.native?.readAutoAllowLog) throw Error('当前版本不支持自动允许日志');
        const limit = Number.isInteger(request.limit) && request.limit > 0 ? Math.min(request.limit, 200) : 50;
        return { ok: true, items: plugin.native.readAutoAllowLog(plugin.dataDir, { limit }) };
      }
      case 'external.workers.list':
        if (!plugin.externalAgent) throw Error('当前版本不支持外部子智能体');
        return plugin.externalAgent.listWorkers({
          forceCodexCatalog: Boolean(request.forceCodexCatalog),
          ...(typeof request.conversationId === 'string' && request.conversationId.trim() ? { conversationId: request.conversationId.trim() } : {}),
          ...(request.includeUnscoped === true ? { includeUnscoped: true } : {}),
        });
      case 'external.workers.status':
        if (!plugin.externalAgent) throw Error('当前版本不支持外部子智能体');
        return plugin.externalAgent.getWorkerStatus({
          ...(typeof request.sessionId === 'string' && request.sessionId.trim() ? { sessionId: request.sessionId.trim() } : {}),
          ...(typeof request.conversationId === 'string' && request.conversationId.trim() ? { conversationId: request.conversationId.trim() } : {}),
          ...(request.includeUnscoped === true ? { includeUnscoped: true } : {}),
        });
      case 'external.workers.detail':
        if (!plugin.externalAgent) throw Error('当前版本不支持外部子智能体');
        return plugin.externalAgent.getSessionDetail({
          sessionId: typeof request.sessionId === 'string' ? request.sessionId.trim() : '',
        });
      case 'external.workers.send': {
        if (!plugin.externalAgent) throw Error('当前版本不支持外部子智能体');
        const sessionId = typeof request.sessionId === 'string' ? request.sessionId.trim() : '';
        const prompt = typeof request.prompt === 'string' ? request.prompt.trim() : '';
        if (!sessionId) return { ok: false, code: 'invalid-session', error: 'sessionId is required' };
        if (!prompt) return { ok: false, code: 'invalid-prompt', error: 'prompt is required' };
        let settled = false;
        let timer = null;
        const handledRun = Promise.resolve(plugin.externalAgent.continueWorker({ sessionId, prompt })).then(
          res => ({ kind: 'resolved', res }),
          err => ({ kind: 'rejected', err }),
        );
        void handledRun.then(outcome => {
          if (settled && outcome.kind === 'rejected') {
            try { plugin.externalAgent.markSessionError?.({ sessionId, error: outcome.err?.message || 'Subagent execution failed' }); } catch {}
          }
        });
        const raceOutcome = await Promise.race([
          handledRun,
          new Promise(resolve => {
            timer = setTimeout(() => resolve({ kind: 'running' }), 20);
            timer.unref?.();
          }),
        ]);
        if (timer) { clearTimeout(timer); timer = null; }
        settled = true;
        if (raceOutcome.kind === 'running') return { ok: true, started: true, sessionId };
        if (raceOutcome.kind === 'rejected') {
          const err = raceOutcome.err;
          return { ok: false, code: err?.code || 'worker-send-failed', error: err?.message || '发送子智能体消息失败' };
        }
        if (raceOutcome.res && raceOutcome.res.ok === false) return raceOutcome.res;
        return { ...(raceOutcome.res && typeof raceOutcome.res === 'object' ? raceOutcome.res : {}), ok: true, started: true, sessionId };
      }
      case 'external.workers.abort':
        if (!plugin.externalAgent) throw Error('当前版本不支持外部子智能体');
        return plugin.externalAgent.abortWorker({
          sessionId: typeof request.sessionId === 'string' ? request.sessionId.trim() : '',
        });
      case 'external.workers.clear': {
        if (!plugin.externalAgent) throw Error('当前版本不支持外部子智能体');
        const conversationId = typeof request.conversationId === 'string' ? request.conversationId.trim() : '';
        return typeof plugin.externalAgent.clearRecentWorkers === 'function'
          ? (conversationId ? plugin.externalAgent.clearRecentWorkers({ conversationId }) : plugin.externalAgent.clearRecentWorkers())
          : { ok: true, cleared: 0 };
      }
      case 'external.workers.delete':
        if (!plugin.externalAgent) throw Error('当前版本不支持外部子智能体');
        return typeof plugin.externalAgent.deleteSession === 'function'
          ? plugin.externalAgent.deleteSession({ sessionId: typeof request.sessionId === 'string' ? request.sessionId.trim() : '' })
          : { ok: false, code: 'unsupported', error: '当前版本不支持删除子智能体会话' };
      case 'update.status':
        return accountClient ? accountClient('plugin_update_status') : { status: 'idle', managedBy: 'web-adapter' };
      case 'update.check': {
        let result = releaseCache?.at > Date.now() - 300000 ? releaseCache.value : null;
        if (!result) {
          if (!releaseChecking) {
            releaseChecking = plugin.updates.checkForUpdates({ currentVersion: plugin.version });
          }
          try {
            result = await releaseChecking;
            if (['available', 'current'].includes(result.status)) releaseCache = { at: Date.now(), value: result };
          } finally { releaseChecking = null; }
        }
        const capability = accountClient ? await accountClient('plugin_update_status') : {};
        return { ...result, canInstall: result.canInstall && capability.canUpdate === true, asset: undefined };
      }
      case 'update.install':
        if (!accountClient || !/^\d+\.\d+\.\d+$/.test(request.version || '')) throw Error('插件更新版本无效');
        return accountClient('plugin_update_start', { version: request.version });
      case 'preview.html':
        return buildPreviewHtml({ path: request.path, basePath: request.basePath, href: request.href });
      default: throw Error('网页版暂不支持此桌面操作；切号请使用内置账号页。');
    }
  };
  const send = (res, status, body, type = 'application/json; charset=utf-8') => {
    res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(type.startsWith('application/json') ? JSON.stringify(body) : body);
  };
  const server = createServer(async (req, res) => {
    try {
      let path;
      try { path = new URL(req.url, 'http://127.0.0.1').pathname; }
      catch { send(res, 400, { error: '请求路径无效' }); return; }
      if (req.method === 'GET' && path === '/healthz') {
        send(res, 200, { ok: true, version: plugin.version, transport: 'same-origin' });
        return;
      }
      if (!authorized(req)) { send(res, 403, { error: '拒绝直接访问插件桥接服务' }); return; }
      if (req.method === 'GET' && path === '/bootstrap.js') { send(res, 200, scriptSource, 'application/javascript; charset=utf-8'); return; }
      if (req.method === 'GET' && path === '/accounts.js') { send(res, 200, accountScript, 'application/javascript; charset=utf-8'); return; }
      if (req.method === 'GET' && path === '/beta-ai.js') { send(res, 200, plugin.betaScript || '', 'application/javascript; charset=utf-8'); return; }
      if (req.method === 'GET' && path === '/ui.js') { send(res, 200, await frontend(), 'application/javascript; charset=utf-8'); return; }
      if (req.method !== 'POST' || path !== '/rpc') { send(res, 404, { error: '未找到接口' }); return; }
      let origin;
      try { origin = new URL(req.headers.origin); } catch { /* Missing or invalid origin. */ }
      if (!origin || !['http:', 'https:'].includes(origin.protocol) || origin.host !== req.headers['x-forwarded-host']
          || req.headers['x-agy-powertools'] !== '1' || !String(req.headers['content-type']).startsWith('application/json')) {
        send(res, 403, { error: '拒绝跨站请求' }); return;
      }
      let raw = '';
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_BODY) { send(res, 413, { error: '请求体过大' }); return; }
        raw += chunk;
      }
      let request;
      try { request = JSON.parse(raw); } catch { send(res, 400, { error: '请求必须是 JSON' }); return; }
      try { send(res, 200, await rpc(request)); }
      catch (error) { send(res, 400, { error: error.message }); }
    } catch (error) {
      console.error('[Powertools web]', error.message);
      if (!res.headersSent) send(res, 503, { error: '插件暂时不可用，原 Antigravity 页面不受影响。' });
    }
  });
  server.on('close', () => {
    abortAll(translateAborts);
    abortAll(predictAborts);
  });
  server.requestTimeout = 75000;
  server.headersTimeout = 10000;
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const home = homedir();
  const pluginDir = process.env.AGY_POWERTOOLS_DIR || join(home, '.gemini', 'config', 'plugins', 'agy-powertools');
  const dataDir = process.env.AGY_POWERTOOLS_DATA || join(home, '.local', 'share', 'agy-accounts', 'powertools-web');
  const appDataDir = join(home, '.gemini', 'antigravity');
  const secret = readFileSync(process.env.AGY_POWERTOOLS_KEY || '/etc/agy-powertools/bridge.key', 'utf8').trim();
  if (!/^[a-f0-9]{64}$/.test(secret)) throw Error('桥接密钥格式无效');
  const plugin = await loadPlugin(pluginDir, dataDir, appDataDir);
  const scriptSource = readFileSync(new URL('./browser.js', import.meta.url), 'utf8');
  const accountScript = readFileSync(new URL('./accounts.js', import.meta.url), 'utf8') + '\n'
    + readFileSync(new URL('./core-update.js', import.meta.url), 'utf8') + '\n'
    + readFileSync(new URL('./html-preview.js', import.meta.url), 'utf8');
  const accountClient = createAccountClient({ base: process.env.AGY_ACCOUNTS_URL || 'http://127.0.0.1:8790' });
  const server = createBridge({ plugin, secret, home, service: process.env.AGY_POWERTOOLS_SERVICE || 'agy-server',
    scriptSource, accountScript, accountClient });
  server.listen(Number(process.env.AGY_POWERTOOLS_PORT || 8791), '127.0.0.1', () => console.log(`Powertools ${plugin.version} 网页桥接就绪`));
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => server.close(() => process.exit(0)));
}
