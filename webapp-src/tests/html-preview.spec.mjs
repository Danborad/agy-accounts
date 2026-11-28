import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';

const previewScript = readFileSync(new URL('../../powertools/html-preview.js', import.meta.url), 'utf8');
const browserScript = readFileSync(new URL('../../powertools/browser.js', import.meta.url), 'utf8');
const css = browserScript.match(/accountStyle\.textContent = `([\s\S]*?)`;/)?.[1] || '';

test('文件查看器打开 HTML 显示沙箱预览、支持手机视角切换与相对链接跳转', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.route('http://localhost:4173/preview-test', route => route.fulfill({
        contentType: 'text/html',
        body: [
            '<div id="pane" style="position:relative;width:900px;height:700px;">',
            '  <div class="file-viewer-root" data-viewer-tab-id="file__file:///work/index.html">',
            '    <div class="code-line" data-file-uri="file:///work/index.html">&lt;h1&gt;Index&lt;/h1&gt;</div>',
            '  </div>',
            '</div>',
        ].join(''),
    }));
    await page.goto('http://localhost:4173/preview-test');
    await page.addStyleTag({ content: css });
    await page.evaluate(() => {
        window.previewCalls = [];
        window.__agyPowertoolsWeb = {
            rpc: async (method, payload) => {
                window.previewCalls.push({ method, payload });
                if (method !== 'preview.html') throw Error('unexpected');
                const isSub = payload.href === './scheme-a.html' || payload.path === '/work/scheme-a.html';
                const nonce = isSub ? 'nonce-sub' : 'nonce-index';
                const body = isSub
                    ? '<h1>Scheme A</h1>'
                    : '<h1>Index Page</h1><a id="go" href="./scheme-a.html">Open Scheme A</a>';
                const bridge = `<script>document.addEventListener('click',e=>{const a=e.target.closest('a[href]');if(a){e.preventDefault();window.parent.postMessage({type:'agy-html-preview-nav',nonce:'${nonce}',href:a.getAttribute('href')},'*');}},true);<\/script>`;
                return {
                    path: isSub ? '/work/scheme-a.html' : '/work/index.html',
                    name: isSub ? 'scheme-a.html' : 'index.html',
                    nonce,
                    html: `<!doctype html><html><head>${bridge}</head><body>${body}</body></html>`,
                };
            },
        };
    });
    await page.addScriptTag({ content: previewScript });

    const toggle = page.getByTestId('agy-html-preview-toggle');
    await expect(toggle).toBeVisible();
    await toggle.click();

    const iframe = page.getByTestId('agy-html-preview-iframe');
    await expect(iframe).toBeVisible();
    await expect(iframe).toHaveAttribute('sandbox', 'allow-scripts allow-forms');
    expect((await iframe.getAttribute('sandbox')) || '').not.toContain('allow-same-origin');

    const frame = page.frameLocator('[data-testid="agy-html-preview-iframe"]');
    await expect(frame.locator('h1')).toHaveText('Index Page');
    await expect(page.getByTestId('agy-html-preview-title')).toHaveText('index.html');

    // 切换多种常用视口预设（纯图标分段按钮：全宽 / 1024 / 768 / 390 / 360）
    await expect(page.getByTestId('agy-html-preview-size')).toHaveText('100%');
    await page.getByTestId('agy-html-preview-vp-tablet').click();
    await expect(page.getByTestId('agy-html-preview-size')).toHaveText('768px');
    const tabletBox = await iframe.boundingBox();
    expect(Math.round(tabletBox.width)).toBeLessThanOrEqual(770);
    expect(Math.round(tabletBox.width)).toBeGreaterThanOrEqual(760);

    await page.getByTestId('agy-html-preview-vp-mobile').click();
    await expect(page.getByTestId('agy-html-preview-size')).toHaveText('390px');
    const mobileBox = await iframe.boundingBox();
    expect(Math.round(mobileBox.width)).toBeLessThanOrEqual(392);
    expect(Math.round(mobileBox.width)).toBeGreaterThanOrEqual(386);

    await page.getByTestId('agy-html-preview-vp-compact').click();
    await expect(page.getByTestId('agy-html-preview-size')).toHaveText('360px');
    const compactBox = await iframe.boundingBox();
    expect(Math.round(compactBox.width)).toBeLessThanOrEqual(362);
    expect(Math.round(compactBox.width)).toBeGreaterThanOrEqual(356);

    // 伪造错误 nonce 不触发跳转
    await page.evaluate(() => {
        window.postMessage({ type: 'agy-html-preview-nav', nonce: 'wrong', href: './scheme-a.html' }, '*');
    });
    await expect(page.getByTestId('agy-html-preview-title')).toHaveText('index.html');

    // 真实点击相对 HTML 链接跳转并可返回
    await frame.locator('#go').click();
    await expect(page.getByTestId('agy-html-preview-title')).toHaveText('scheme-a.html');
    await expect(frame.locator('h1')).toHaveText('Scheme A');
    await expect(page.getByTestId('agy-html-preview-back')).toBeVisible();
    await page.getByTestId('agy-html-preview-back').click();
    await expect(page.getByTestId('agy-html-preview-title')).toHaveText('index.html');

    // 切回非 HTML 文件自动清理预览
    await page.evaluate(() => {
        const viewer = document.querySelector('.file-viewer-root');
        viewer.setAttribute('data-viewer-tab-id', 'file__file:///work/app.ts');
        viewer.querySelector('.code-line').setAttribute('data-file-uri', 'file:///work/app.ts');
    });
    await expect(page.getByTestId('agy-html-preview-host')).toHaveCount(0);
});
