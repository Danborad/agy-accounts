import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, resolve, sep } from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const MAX_HTML_BYTES = 2 * 1024 * 1024;
const MAX_ASSET_BYTES = 1 * 1024 * 1024;
const MAX_TOTAL_BYTES = 6 * 1024 * 1024;

const HTML_EXTS = new Set(['.html', '.htm']);
const IMAGE_MIMES = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.svg', 'image/svg+xml'],
  ['.ico', 'image/x-icon'],
]);

const FORBIDDEN_PREFIXES = [
  '/etc', '/proc', '/sys', '/dev', '/boot', '/run', '/var/run', '/var/lib', '/sbin', '/usr/sbin',
];
const FORBIDDEN_SEGMENTS = new Set([
  '.ssh', '.gnupg', '.gemini', '.config', '.local', '.agy-remote', '.aws', '.kube',
]);

function normalizeInputPath(raw) {
  if (typeof raw !== 'string') throw Error('文件路径无效');
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || /[\x00-\x1f]/.test(trimmed)) throw Error('文件路径无效');
  if (trimmed.startsWith('file://')) {
    try { return fileURLToPath(trimmed.split(/[?#]/)[0]); }
    catch { throw Error('file:// 文件路径无效'); }
  }
  const clean = trimmed.split(/[?#]/)[0];
  if (!isAbsolute(clean)) throw Error('仅支持绝对路径');
  return clean;
}

function isForbiddenRealPath(realPath) {
  for (const prefix of FORBIDDEN_PREFIXES) {
    if (realPath === prefix || realPath.startsWith(prefix + sep)) return true;
  }
  const parts = realPath.split(sep).filter(Boolean);
  for (const part of parts) {
    if (FORBIDDEN_SEGMENTS.has(part)) return true;
  }
  return false;
}

function isWithinDir(target, rootDir) {
  return target === rootDir || target.startsWith(rootDir + sep);
}

export function resolvePreviewFile(inputPath, { basePath, href } = {}) {
  let candidate;
  if (typeof href === 'string' && href.trim()) {
    if (!basePath) throw Error('缺少来源文件路径');
    const baseReal = resolvePreviewFile(basePath);
    const baseDir = dirname(baseReal);
    const cleanHref = href.trim().split(/[?#]/)[0];
    if (!cleanHref || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(cleanHref) || cleanHref.startsWith('//')) {
      throw Error('仅支持站内相对 HTML 链接');
    }
    if (isAbsolute(cleanHref)) throw Error('相对链接不能使用绝对路径');
    candidate = resolve(baseDir, decodeURIComponent(cleanHref));
    let realTarget;
    try { realTarget = realpathSync(candidate); }
    catch { throw Error('目标 HTML 文件不存在'); }
    if (!isWithinDir(realTarget, baseDir)) throw Error('相对链接不能跳出当前预览目录');
    candidate = realTarget;
  } else {
    candidate = normalizeInputPath(inputPath);
  }

  let realPath;
  try { realPath = realpathSync(candidate); }
  catch { throw Error('HTML 文件不存在或无法读取'); }
  if (isForbiddenRealPath(realPath)) throw Error('拒绝预览系统或凭据目录中的文件');
  const ext = extname(realPath).toLowerCase();
  if (!HTML_EXTS.has(ext)) throw Error('仅支持预览 .html 或 .htm 文件');
  const stat = statSync(realPath);
  if (!stat.isFile()) throw Error('目标不是普通文件');
  if (stat.size > MAX_HTML_BYTES) throw Error('HTML 文件超过 2 MB 预览上限');
  return realPath;
}

function resolveRelativeAsset(baseDir, rawRef, allowedExts) {
  const ref = String(rawRef || '').trim();
  if (!ref || ref.startsWith('#') || ref.startsWith('/') || ref.startsWith('//')
      || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(ref)) return null;
  const clean = ref.split(/[?#]/)[0];
  let decoded;
  try { decoded = decodeURIComponent(clean); } catch { return null; }
  const target = resolve(baseDir, decoded);
  let realTarget;
  try { realTarget = realpathSync(target); } catch { return null; }
  if (!isWithinDir(realTarget, baseDir) || isForbiddenRealPath(realTarget)) return null;
  const ext = extname(realTarget).toLowerCase();
  if (!allowedExts.has(ext)) return null;
  const stat = statSync(realTarget);
  if (!stat.isFile() || stat.size > MAX_ASSET_BYTES) return null;
  return { realTarget, ext, size: stat.size };
}

function buildNavBridgeScript(nonce) {
  return `<script data-agy-preview-bridge>(function(){
const NONCE=${JSON.stringify(nonce)};
document.addEventListener('click',function(e){
  const a=e.target&&e.target.closest?e.target.closest('a[href]'):null;
  if(!a)return;
  const raw=(a.getAttribute('href')||'').trim();
  if(!raw||raw.startsWith('#'))return;
  if(/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)||raw.startsWith('//'))return;
  const clean=raw.split(/[?#]/)[0].toLowerCase();
  if(clean.endsWith('.html')||clean.endsWith('.htm')){
    e.preventDefault();
    try{window.parent.postMessage({type:'agy-html-preview-nav',nonce:NONCE,href:raw},'*');}catch{}
  }
},true);
})();<\/script>`;
}

export function buildPreviewHtml(options = {}) {
  const realPath = resolvePreviewFile(options.path, options);
  const baseDir = dirname(realPath);
  let html = readFileSync(realPath, 'utf8');
  let totalBytes = Buffer.byteLength(html, 'utf8');
  let inlinedAssets = 0;

  // Inline relative stylesheets within the same directory tree.
  html = html.replace(/<link\b([^>]*?)>/gi, (tag, attrs) => {
    if (!/\brel\s*=\s*(?:"[^"]*\bstylesheet\b[^"]*"|'[^']*\bstylesheet\b[^']*'|stylesheet\b)/i.test(attrs)) {
      return tag;
    }
    const hrefMatch = attrs.match(/\bhref\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i);
    const ref = hrefMatch?.[1] || hrefMatch?.[2] || hrefMatch?.[3];
    const asset = resolveRelativeAsset(baseDir, ref, new Set(['.css']));
    if (!asset || totalBytes + asset.size > MAX_TOTAL_BYTES) return tag;
    const css = readFileSync(asset.realTarget, 'utf8').replace(/<\/style/gi, '<\\/style');
    totalBytes += asset.size;
    inlinedAssets += 1;
    return `<style data-agy-inlined=${JSON.stringify(ref)}>\n${css}\n</style>`;
  });

  // Inline relative scripts within the same directory tree.
  html = html.replace(/<script\b([^>]*?)\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))([^>]*)>\s*<\/script>/gi,
    (tag, before, q1, q2, q3, after) => {
      const ref = q1 || q2 || q3;
      const asset = resolveRelativeAsset(baseDir, ref, new Set(['.js', '.mjs']));
      if (!asset || totalBytes + asset.size > MAX_TOTAL_BYTES) return tag;
      const code = readFileSync(asset.realTarget, 'utf8').replace(/<\/script/gi, '<\\/script');
      totalBytes += asset.size;
      inlinedAssets += 1;
      const attrs = `${before}${after}`.replace(/\s+/g, ' ').trim();
      return `<script${attrs ? ' ' + attrs : ''} data-agy-inlined=${JSON.stringify(ref)}>\n${code}\n</script>`;
    });

  // Inline relative images as data URIs within the same directory tree.
  html = html.replace(/(<img\b[^>]*?\bsrc\s*=\s*)(?:"([^"]+)"|'([^']+)')/gi, (match, prefix, q1, q2) => {
    const ref = q1 || q2;
    const asset = resolveRelativeAsset(baseDir, ref, new Set(IMAGE_MIMES.keys()));
    if (!asset || totalBytes + asset.size * 1.4 > MAX_TOTAL_BYTES) return match;
    const mime = IMAGE_MIMES.get(asset.ext);
    const dataUri = `data:${mime};base64,${readFileSync(asset.realTarget).toString('base64')}`;
    totalBytes += Math.ceil(asset.size * 1.4);
    inlinedAssets += 1;
    return `${prefix}"${dataUri}"`;
  });

  const nonce = randomBytes(16).toString('hex');
  const bridge = buildNavBridgeScript(nonce);
  if (/<\/head>/i.test(html)) html = html.replace(/<\/head>/i, () => `${bridge}\n</head>`);
  else if (/<body\b[^>]*>/i.test(html)) html = html.replace(/<body\b[^>]*>/i, match => `${match}\n${bridge}`);
  else html = `${bridge}\n${html}`;

  const name = realPath.split(sep).pop() || 'preview.html';
  return { path: realPath, name, html, nonce, inlinedAssets };
}
