import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { test } from 'node:test';
import { createBridge, validateSettings, webSettings, localizeStagePrompt, adaptNativeBindings, adaptPluginSource } from '../powertools/server.mjs';
import { createAccountClient } from '../powertools/account-client.mjs';
import { buildPreviewHtml } from '../powertools/preview.mjs';

const secret = 'f'.repeat(64);
const headers = { 'X-Agy-Powertools-Bridge': secret, 'X-Agy-Powertools': '1',
    Origin: 'http://localhost:8766', 'X-Forwarded-Host': 'localhost:8766', 'Content-Type': 'application/json' };

function fixture() {
    let settings = { enabled: true, compact: true, multiAccount: true };
    return {
        version: 'test',
        store: { get: () => settings, set: patch => (settings = { ...settings, ...patch }) },
        parse: id => ({ conversationId: id, requests: [] }),
        usage: () => ({ requests: [], errors: [], totalRequests: 0 }),
        pricing: { get: () => ({ rates: [] }) },
        quota: { samples: () => [] },
        subagents: { estimateRequestsCost: () => 0, summarizeSubagentSession: () => null },
        updates: { checkForUpdates: async () => ({ canInstall: true, asset: { url: 'secret' } }) },
    };
}

test('网页版强制关闭桌面切号与代理，设置保存前拦截', () => {
    assert.equal(webSettings({ multiAccount: true, proxyEnabled: true }).multiAccount, false);
    assert.equal(webSettings({}).fileContextMenu, false);
    assert.throws(() => validateSettings({ multiAccount: true }));
    assert.throws(() => validateSettings({ proxyUrl: 'http://internal-service' }));
    assert.throws(() => validateSettings(null));
    assert.doesNotThrow(() => validateSettings({ compact: false }));
});

test('阶段汇报提示词补充中文计划要求', () => {
    const source = 'const stageUpdateRule="During this task... Use the user language. Never invent progress.";';
    const localized = localizeStagePrompt(source);
    assert.match(localized, /Simplified Chinese/);
    assert.match(localized, /plan item/);
    assert.equal(localizeStagePrompt('no prompt here'), 'no prompt here');
});

test('弹层绑定兼容 2.34 与 2.35，仍拒绝无关组件', () => {
    const source = "s.includes('scrollContainerClassName:')&&s.includes('arrowNavigable:')&&s.includes('matchTriggerWidth:')";
    const matches = new Function('s', `return ${adaptNativeBindings(source)}`);
    assert.equal(matches('scrollContainerClassName: arrowNavigable: matchTriggerWidth:'), true);
    assert.equal(matches('data-popover-popup arrowNavigable: matchTriggerWidth:'), true);
    assert.equal(matches('arrowNavigable: matchTriggerWidth:'), false);
});

test('账号客户端仅访问本机专用接口，不向浏览器提供凭据', async () => {
    assert.throws(() => createAccountClient({ base: 'http://external.test:8790' }));
    const keyFile = join(mkdtempSync(join(tmpdir(), 'agy-account-client-')), 'accounts.key');
    writeFileSync(keyFile, 'a'.repeat(64), { mode: 0o600 });
    const client = createAccountClient({ keyFile, fetcher: async (url, options) => {
        assert.equal(url.href, 'http://127.0.0.1:8790/internal/powertools/accounts');
        assert.equal(options.headers['X-Agy-Accounts-Bridge'], 'a'.repeat(64));
        assert.deepEqual(JSON.parse(options.body), { action: 'list' });
        return { ok: true, json: async () => ({ ok: true, accounts: [] }) };
    } });
    assert.deepEqual(await client('list'), { ok: true, accounts: [] });
});

test('桥接认证、Origin 校验和 RPC 白名单', async t => {
    const calls = [];
    const accountClient = async (action, payload) => { calls.push({ action, payload }); return { ok: true, canUpdate: true }; };
    const server = createBridge({ plugin: fixture(), secret, scriptSource: '/* test */', accountClient });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise(resolve => server.close(resolve)));
    const base = `http://127.0.0.1:${server.address().port}`;
    const rpc = (method, extra = {}, override = {}) => fetch(`${base}/rpc`, {
        method: 'POST', headers: { ...headers, ...override }, body: JSON.stringify({ id: 1, method, ...extra }),
    });
    assert.equal((await fetch(`${base}/bootstrap.js`)).status, 403);
    assert.equal((await fetch(`${base}/healthz`)).status, 200);
    const get = (path, override = {}) => fetch(`${base}${path}`, { headers: { ...headers, ...override } });
    assert.equal((await get('/bootstrap.js?v=2')).status, 200);
    assert.equal((await get('/accounts.js?v=2')).status, 200);
    assert.equal((await rpc('settings.get', {}, { 'X-Agy-Powertools-Bridge': 'invalid' })).status, 403);
    assert.equal((await rpc('settings.get', {}, { Origin: 'https://evil.test' })).status, 403);
    assert.equal((await rpc('settings.get', {}, { 'X-Agy-Powertools': '' })).status, 403);
    assert.equal((await (await rpc('settings.get')).json()).multiAccount, false);
    assert.equal((await (await rpc('settings.set', { settings: { compact: false } })).json()).compact, false);
    assert.equal((await rpc('settings.set', { settings: { multiAccount: true } })).status, 400);
    for (const method of ['accounts.switch', 'proxy.relaunch', 'file.open']) {
        assert.equal((await rpc(method)).status, 400);
    }
    assert.equal((await rpc('serverAccounts.list')).status, 200);
    assert.equal(calls[0].action, 'list');
    assert.equal((await rpc('coreUpdate.status')).status, 200);
    assert.equal(calls.at(-1).action, 'core_update_status');
    assert.equal((await rpc('coreUpdate.check')).status, 200);
    assert.equal(calls.at(-1).action, 'core_update_check');
    const count = calls.length;
    assert.equal((await rpc('coreUpdate.apply')).status, 400);
    assert.equal(calls.length, count);
    assert.equal((await rpc('coreUpdate.apply', { version: '2.35.1', confirmed: false })).status, 400);
    assert.equal((await rpc('coreUpdate.apply', { version: '2.35.1', confirmed: true })).status, 200);
    assert.deepEqual(calls.at(-1), { action: 'core_update_apply', payload: { version: '2.35.1', confirmed: true } });
    assert.equal((await rpc('serverAccounts.switch', { accountId: 'a' })).status, 400);
    assert.equal((await rpc('serverAccounts.switch', { accountId: '../../etc/passwd', confirmed: true, expectedCurrentId: '' })).status, 400);
    assert.equal((await rpc('serverAccounts.switch', { accountId: '主账号', confirmed: true, expectedCurrentId: 'previous' })).status, 200);
    assert.deepEqual(calls.at(-1), { action: 'switch', payload: { accountId: '主账号', confirmed: true, expectedCurrentId: 'previous' } });
    assert.equal((await rpc('serverAccounts.alias', { accountId: '主账号', alias: '新备注' })).status, 200);
    assert.deepEqual(calls.at(-1), { action: 'alias', payload: { accountId: '主账号', alias: '新备注' } });
    assert.equal((await rpc('serverAccounts.alias', { accountId: '主账号', alias: 'x'.repeat(61) })).status, 400);
    assert.equal((await rpc('serverAccounts.alias', { accountId: '../x', alias: 'a' })).status, 400);
    assert.equal((await rpc('serverAccounts.failoverGet')).status, 200);
    assert.equal(calls.at(-1).action, 'failover_status');
    assert.equal((await rpc('serverAccounts.failoverSet', { enabled: 'no' })).status, 400);
    assert.equal((await rpc('serverAccounts.failoverSet', { enabled: false })).status, 200);
    assert.deepEqual(calls.at(-1), { action: 'failover_set', payload: { enabled: false } });
    assert.equal((await rpc('state', { conversationId: '../../etc/passwd' })).status, 400);
    assert.equal((await rpc('subagents.stats', { conversationIds: Array(33).fill('id') })).status, 400);
    assert.equal((await (await rpc('update.check')).json()).canInstall, true);
    assert.equal((await rpc('update.install', { version: '2.14.3' })).status, 200);
    assert.deepEqual(calls.at(-1), { action: 'plugin_update_start', payload: { version: '2.14.3' } });
    assert.equal((await rpc('update.install', { version: '../shell' })).status, 400);
    assert.equal((await rpc('dashboard')).status, 200);
    const invalid = await fetch(`${base}/rpc`, { method: 'POST', headers, body: 'not-json' });
    assert.equal(invalid.status, 400);
    const large = await rpc('settings.get', { ignored: 'x'.repeat(524288) });
    assert.equal(large.status, 413);
});

test('插件成功检查合并并发请求并缓存，避免重复打 GitHub', async t => {
    const plugin = fixture();
    let count = 0;
    plugin.updates.checkForUpdates = async () => { count++; return { status: 'current', canInstall: false }; };
    const server = createBridge({ plugin, secret, scriptSource: '' });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise(resolve => server.close(resolve)));
    const rpc = () => fetch(`http://127.0.0.1:${server.address().port}/rpc`, {
        method: 'POST', headers, body: JSON.stringify({ id: 1, method: 'update.check' }),
    });
    await Promise.all([rpc(), rpc()]);
    await rpc();
    assert.equal(count, 1);
});

test('设置页只放自动切换开关与核心更新，不再重复放账号列表（兼容 2.16 与 2.19 多分支 About）', () => {
    const sample = [
        'if(location.origin==="https://agy-powertools.invalid"){',
        'globalThis.__agyInitialSettings={};',
        'if(!options.enabled){return h("div",null,',
        '          h(About),',
        ');}',
        "const t1=['quota',opts.multiAccount?text('账号与额度','Accounts & Quota'):'额度'];",
        "const t2=['quota',opts.multiAccount?text('账号与额度','Accounts & Quota'):text('额度','Quota')];",
        "const p1=tab==='quota'?h(Quotas):h(Settings);",
        "const p2=tab==='quota'?h(Quotas):h(Settings);",
        '        h(About)),',
    ].join('\n');
    const out = adaptPluginSource(sample, { compact: true });
    assert.equal(out.split('__agyWebAccountsPanel').length - 1, 2);
    assert.equal(out.split('h(globalThis.__agyWebFailoverSetting),h(globalThis.__agyWebCoreUpdate),h(About)').length - 1, 2);
    assert.ok(out.includes('h(globalThis.__agyWebFailoverSetting),h(globalThis.__agyWebCoreUpdate),h(About)),'));
    assert.ok(!out.includes('__agyWebAccountsPanel),h(globalThis.__agyWebCoreUpdate)'));
    assert.ok(!out.includes('h(Quotas)'));
});

test('HTML 沙箱预览支持同目录内联与跳转，并拒绝敏感目录与路径穿越', async t => {
    const root = mkdtempSync(join(tmpdir(), 'agy-preview-test-'));
    const work = join(root, 'site');
    const secretDir = join(root, '.gemini');
    mkdirSync(work, { recursive: true });
    mkdirSync(secretDir, { recursive: true });
    writeFileSync(join(root, 'outside.html'), '<h1>outside</h1>');
    writeFileSync(join(secretDir, 'leak.html'), '<h1>secret</h1>');
    writeFileSync(join(work, 'style.css'), 'body { color: lime; }');
    writeFileSync(join(work, 'app.js'), 'window.ran = true;');
    writeFileSync(join(work, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    writeFileSync(join(work, 'sub.html'), '<!doctype html><html><body><h2>Sub</h2></body></html>');
    writeFileSync(join(work, 'index.html'), [
        '<!doctype html><html><head>',
        '<link rel="stylesheet" href="./style.css">',
        '<link rel="stylesheet" href="../outside.html">',
        '</head><body>',
        '<img src="./icon.svg">',
        '<a href="./sub.html">next</a>',
        '<script src="./app.js"></script>',
        '</body></html>',
    ].join('\n'));
    symlinkSync(join(secretDir, 'leak.html'), join(work, 'evil-link.html'));

    const page = buildPreviewHtml({ path: `file://${join(work, 'index.html')}` });
    assert.equal(page.name, 'index.html');
    assert.equal(page.inlinedAssets, 3);
    assert.match(page.html, /body \{ color: lime; \}/);
    assert.match(page.html, /window\.ran = true;/);
    assert.match(page.html, /data:image\/svg\+xml;base64,/);
    assert.match(page.html, /agy-html-preview-nav/);
    assert.ok(!page.html.includes('<h1>outside</h1>'));

    const sub = buildPreviewHtml({ basePath: page.path, href: './sub.html#top' });
    assert.equal(sub.name, 'sub.html');
    assert.match(sub.html, /<h2>Sub<\/h2>/);

    assert.throws(() => buildPreviewHtml({ basePath: page.path, href: '../outside.html' }));
    assert.throws(() => buildPreviewHtml({ basePath: page.path, href: 'https://example.com/a.html' }));
    assert.throws(() => buildPreviewHtml({ path: join(work, 'evil-link.html') }));
    assert.throws(() => buildPreviewHtml({ path: join(secretDir, 'leak.html') }));
    assert.throws(() => buildPreviewHtml({ path: '/etc/passwd' }));
    assert.throws(() => buildPreviewHtml({ path: join(work, 'app.js') }));

    const server = createBridge({ plugin: fixture(), secret, scriptSource: '' });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise(resolve => server.close(resolve)));
    const resp = await fetch(`http://127.0.0.1:${server.address().port}/rpc`, {
        method: 'POST', headers, body: JSON.stringify({ id: 1, method: 'preview.html', path: join(work, 'index.html') }),
    });
    assert.equal(resp.status, 200);
    const data = await resp.json();
    assert.equal(data.name, 'index.html');
});

test('网页版支持自定义供应商、翻译/预测及自定义 CSS，同时防止 SSRF 与密钥泄露', async t => {
    const dataDir = mkdtempSync(join(tmpdir(), 'agy-beta-test-'));
    const plugin = fixture();
    const providers = [];
    plugin.dataDir = dataDir;
    plugin.betaScript = 'globalThis.__agyBetaAi={mountBetaAi(){return{sync(){},dispose(){}};}};';
    plugin.store = {
        state: {
            enabled: true, compact: true, language: 'zh-CN', customCssEnabled: true,
            betaThinkingTranslate: true, betaThinkingEngine: 'ai', betaAiModel: 'p1::gpt-4o',
            betaComposerPredict: true,
        },
        get() { return this.state; },
        set(patch) { return (this.state = { ...this.state, ...patch }); },
        reset() { return (this.state = { enabled: true, compact: true, language: 'zh-CN', customCssEnabled: false }); },
    };
    plugin.aiProviders = {
        list: () => [...providers],
        get: id => providers.find(p => p.id === id) || null,
        upsert: item => {
            const saved = { ...item, id: item.id || 'p1' };
            const idx = providers.findIndex(p => p.id === saved.id);
            if (idx >= 0) providers[idx] = saved; else providers.push(saved);
            return { ok: true, provider: saved, providers: [...providers] };
        },
        remove: id => {
            const idx = providers.findIndex(p => p.id === id);
            if (idx >= 0) providers.splice(idx, 1);
            return { removed: idx >= 0, providers: [...providers] };
        },
        resolveModel: ref => {
            const [providerId, model] = String(ref || '').split('::');
            const p = providers.find(item => item.id === providerId);
            if (!p) return { ok: false, code: 'provider-not-found', error: '供应商不存在' };
            return { ok: true, protocol: p.protocol, baseUrl: p.baseUrl, apiKey: p.apiKey, model };
        },
    };
    plugin.aiProvider = {
        DEFAULT_BASE_URLS: { openai: 'https://api.openai.com/v1' },
        isLoopbackHost: host => ['localhost', '127.0.0.1', '[::1]', '::1'].includes(String(host).toLowerCase()),
        validateAiEndpoint: ({ protocol, baseUrl, apiKey, requireKeyForRemote }) => {
            if (!['openai', 'openai-responses', 'anthropic', 'gemini'].includes(protocol)) {
                return { ok: false, code: 'invalid-provider', error: '协议无效' };
            }
            if (requireKeyForRemote && !String(baseUrl || '').includes('127.0.0.1') && !apiKey) {
                return { ok: false, code: 'api-key-required', error: '需要密钥' };
            }
            return { ok: true, protocol, baseUrl: baseUrl || 'https://api.openai.com/v1' };
        },
        listModels: async ({ apiKey }) => apiKey === 'secret-bad'
            ? { ok: false, code: 'auth', error: `rejected key ${apiKey}` }
            : { ok: true, models: ['gpt-4o', 'gpt-4o-mini'] },
        testConnection: async ({ model }) => ({ ok: true, latencyMs: 12, model: model || 'gpt-4o' }),
    };
    plugin.thinkingTranslator = {
        translate: async ({ text, aiConfig }) => ({ ok: true, text: `译:${text}(${aiConfig?.model})`, engine: 'ai' }),
        translateBatch: async ({ items }) => ({ ok: true, results: items.map(t => ({ text: `译:${t}` })) }),
        purgeCache: () => {},
    };
    plugin.intentPredictor = {
        predict: async ({ aiConfig }) => ({ ok: true, suggestion: `继续(${aiConfig?.model})` }),
    };
    plugin.native = {
        CUSTOM_CSS_MAX_BYTES: 256 * 1024,
        loadCustomCss: dir => {
            try { return readFileSync(join(dir, 'custom.css'), 'utf8'); } catch { return ''; }
        },
        saveCustomCss: (dir, css) => {
            writeFileSync(join(dir, 'custom.css'), css, 'utf8');
            return { ok: true, css, path: join(dir, 'custom.css'), bytes: Buffer.byteLength(css), maxBytes: 256 * 1024 };
        },
    };
    plugin.settingsMod = {
        exportSettingsPayload: s => ({ format: 'agy-powertools-settings', schemaVersion: 1, settings: s }),
        sanitizeImportedSettings: raw => {
            const obj = JSON.parse(raw);
            return { patch: obj.settings, appliedCount: 1, importedKeys: ['compact'], skippedKeys: [], strippedProxyAuth: false };
        },
    };

    const server = createBridge({ plugin, secret, scriptSource: '' });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise(resolve => server.close(resolve)));
    const base = `http://127.0.0.1:${server.address().port}`;
    const rpc = (method, extra = {}) => fetch(`${base}/rpc`, {
        method: 'POST', headers, body: JSON.stringify({ id: 1, method, ...extra }),
    });

    assert.equal((await fetch(`${base}/beta-ai.js`)).status, 403);
    assert.match(await (await fetch(`${base}/beta-ai.js`, { headers })).text(), /mountBetaAi/);

    const ssrf = await rpc('beta.aiListModels', { protocol: 'openai', baseUrl: 'http://127.0.0.1:8790', apiKey: 'sk-x' });
    assert.equal(ssrf.status, 400);

    const leaked = await (await rpc('beta.aiListModels', {
        protocol: 'openai', baseUrl: 'http://192.168.31.63:3500', apiKey: 'secret-bad',
    })).json();
    assert.equal(leaked.ok, false);
    assert.ok(!leaked.error.includes('secret-bad'));
    assert.ok(leaked.error.includes('[REDACTED]'));

    const listed = await (await rpc('beta.aiListModels', {
        protocol: 'openai', baseUrl: 'http://192.168.31.63:3500', apiKey: 'sk-valid-key',
    })).json();
    assert.deepEqual(listed, { ok: true, models: ['gpt-4o', 'gpt-4o-mini'] });

    const saved = await (await rpc('beta.providerSave', {
        name: 'Mexai', protocol: 'openai', baseUrl: 'http://192.168.31.63:3500', apiKey: 'sk-valid-key', models: ['gpt-4o'],
    })).json();
    assert.equal(saved.ok, true);
    assert.equal((await (await rpc('beta.providersList')).json()).providers.length, 1);

    const tested = await (await rpc('beta.aiTest', { model: 'p1::gpt-4o' })).json();
    assert.equal(tested.ok, true);

    const tr = await (await rpc('beta.translateThinking', { text: 'hello' })).json();
    assert.equal(tr.text, '译:hello(gpt-4o)');

    const pr = await (await rpc('beta.predictIntent', { turns: [] })).json();
    assert.equal(pr.suggestion, '继续(gpt-4o)');

    const cssSet = await (await rpc('customCss.set', { css: 'body{opacity:0.99}' })).json();
    assert.equal(cssSet.ok, true);
    assert.equal((await (await rpc('customCss.get')).json()).css, 'body{opacity:0.99}');

    const exported = await (await rpc('settings.export')).json();
    assert.equal(exported.format, 'agy-powertools-settings');
    const imported = await (await rpc('settings.import', { payload: JSON.stringify(exported) })).json();
    assert.equal(imported.settings.multiAccount, false);

    const deleted = await (await rpc('beta.providerDelete', { providerId: 'p1' })).json();
    assert.equal(deleted.removed, true);
    assert.equal(deleted.settings.betaAiModel, '');
});
