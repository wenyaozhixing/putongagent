#!/usr/bin/env node
/**
 * 品牌图标生成器 —— 唯一主图 → 全端产物。
 *
 *   主图        common/brand/icon.svg            （全彩应用图标：平台 UI、官网、安装包、托盘）
 *   小尺寸图    common/brand/icon-small.svg      （≤48px 专用：去涟漪、水滴放大、心跳加粗，避免糊成一团）
 *                                          —— 三方评审结论：16/24px 直接用主图缩小读不出图形
 *   托盘模板图  common/brand/trayTemplate.svg    （macOS 菜单栏的单色水滴，仅作彩色主图的回退）
 *   菜单栏彩图  ← 主图缩尺寸（trayColor.png 32px / @2x 64px，壳里 isTemplate = false）
 *
 *   node common/scripts/brand-icons.mjs                 # 写入仓库各处
 *   node common/scripts/brand-icons.mjs --preview DIR   # 只渲染尺寸样张到 DIR（检查小尺寸可读性）
 *
 * 依赖 sharp（动态解析：先看根 node_modules，再看 website/node_modules —— 官网源码不在本仓库，
 * 所以开源仓里默认没有它；重装图标时 `npm i -D sharp` 即可，不新增常驻根依赖）；
 * ICO / ICNS 容器在本文件内自己拼，不引额外依赖。
 *
 * 全部产物已提交在仓库里，运行平台不需要这个脚本。`website/` 不存在时跳过官网那两份产物。
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '../..');
const BRAND = join(repo, 'common', 'brand');

async function loadSharp() {
  try {
    return (await import('sharp')).default;
  } catch {
    // 根 package.json 不常驻 sharp（原生依赖）；开发机上的官网源码里有（astro 自带），按路径导入。
    const fallback = join(repo, 'website/node_modules/sharp/lib/index.js');
    if (!existsSync(fallback)) {
      console.error(
        '找不到 sharp。这个脚本只用于重新生成图标（现有图标已提交在仓库里），\n' +
          '需要时临时装一个即可：npm i -D sharp',
      );
      process.exit(2);
    }
    return (await import(pathToFileURL(fallback).href)).default;
  }
}
const sharp = await loadSharp();

const iconSvg = readFileSync(join(BRAND, 'icon.svg'));
const iconSmallSvg = readFileSync(join(BRAND, 'icon-small.svg'));
/** ≤SMALL_MAX 一律用小尺寸图：图形简化过，缩到 16px 仍读得出来 */
const SMALL_MAX = 48;
const forSize = (size) => (size <= SMALL_MAX ? iconSmallSvg : iconSvg);
const traySvg = readFileSync(join(BRAND, 'trayTemplate.svg'));

const png = (svg, size) =>
  sharp(svg, { density: Math.max(72, Math.round((size / 96) * 72 * 2)) })
    .resize(size, size, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .png()
    .toBuffer();
const put = async (svg, size, file) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, await png(svg, size));
};
const copy = (file, data) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data);
};

/* ---------- ICO / ICNS 容器（自己拼，零依赖） ---------- */
function ico(images) {
  const head = Buffer.alloc(6);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(images.length, 4);
  let offset = 6 + 16 * images.length;
  const entries = [];
  const blobs = [];
  for (const { size, data } of images) {
    const e = Buffer.alloc(16);
    e.writeUInt8(size >= 256 ? 0 : size, 0);
    e.writeUInt8(size >= 256 ? 0 : size, 1);
    e.writeUInt16LE(1, 4);
    e.writeUInt16LE(32, 6);
    e.writeUInt32LE(data.length, 8);
    e.writeUInt32LE(offset, 12);
    entries.push(e);
    blobs.push(data);
    offset += data.length;
  }
  return Buffer.concat([head, ...entries, ...blobs]);
}
const ICNS = { 16: 'icp4', 32: 'icp5', 64: 'icp6', 128: 'ic07', 256: 'ic08', 512: 'ic09', 1024: 'ic10' };
function icns(images) {
  const chunks = images.map(({ size, data }) => {
    const h = Buffer.alloc(8);
    h.write(ICNS[size], 0, 4, 'ascii');
    h.writeUInt32BE(data.length + 8, 4);
    return Buffer.concat([h, data]);
  });
  const body = Buffer.concat(chunks);
  const head = Buffer.alloc(8);
  head.write('icns', 0, 4, 'ascii');
  head.writeUInt32BE(body.length + 8, 4);
  return Buffer.concat([head, body]);
}

const icoSizes = [16, 24, 32, 48, 64, 256];
const icnsSizes = [16, 32, 64, 128, 256, 512, 1024];
const map = async (sizes) =>
  Promise.all(sizes.map(async (s) => ({ size: s, data: await png(forSize(s), s) })));

/* ---------- 尺寸样张：按真实像素渲染再放大，检查小尺寸是否还读得出水滴 ---------- */
const previewAt = process.argv.indexOf('--preview');
if (previewAt > -1) {
  const dir = resolve(process.argv[previewAt + 1] ?? '/tmp/brand-preview');
  const sizes = [16, 20, 24, 32, 48, 96, 256];
  const rows = await Promise.all(
    sizes.map(async (s) => ({
      size: s,
      buf: await sharp(await png(iconSvg, s)).resize(s * 6, s * 6, { kernel: 'nearest' }).png().toBuffer(),
    })),
  );
  let x = 0;
  const width = rows.reduce((w, r) => w + r.buf.length && w + r.size * 6 + 16, 16);
  const height = Math.max(...rows.map((r) => r.size * 6)) + 32;
  const base = sharp({ create: { width, height, channels: 4, background: '#08080a' } });
  const composite = rows.map((r) => ({ input: r.buf, left: (x += r.size * 6 + 16) - r.size * 6, top: 16 }));
  await base.composite(composite).png().toFile(join(dir, 'sizes.png'));
  console.log(`尺寸样张 → ${join(dir, 'sizes.png')}（16/20/24/32/48/96/256，6 倍最近邻放大）`);
  process.exit(0);
}

/* ---------- 产出 ---------- */
// 1) 桌面壳资源：应用图标（win/mac/linux 共用一张主图）
await put(iconSvg, 1024, join(repo, 'common/desktop/resources/icon.png'));
copy(join(repo, 'common/desktop/resources/icon.ico'), ico(await map(icoSizes)));
copy(join(repo, 'common/desktop/resources/icon.icns'), icns(await map(icnsSizes)));
// Windows 托盘：同样是小尺寸全彩图标（单色模板图只给 macOS）
copy(join(repo, 'common/desktop/resources/tray.ico'), ico(await map([16, 24, 32, 48])));
// 2) 托盘模板图（macOS 菜单栏单色回退）
await put(traySvg, 16, join(repo, 'common/desktop/resources/trayTemplate.png'));
await put(traySvg, 32, join(repo, 'common/desktop/resources/trayTemplate@2x.png'));
// 2b) macOS 菜单栏彩色主图：与 App 图标同一张（产品定稿），壳里显式 isTemplate = false；
//      32/64 只是为了 18pt 槽位上不变糊，勿当模板图使用。
await put(iconSmallSvg, 32, join(repo, 'common/desktop/resources/trayColor.png'));
await put(iconSvg, 64, join(repo, 'common/desktop/resources/trayColor@2x.png'));
// 3) 平台 UI（vite 直接把 public/ 拷进 dist）
copy(join(repo, 'common/ui/public/favicon.ico'), ico(await map([16, 32, 48])));
await put(iconSvg, 180, join(repo, 'common/ui/public/apple-touch-icon.png'));
// 4) 官网（官网源码不随本仓库分发；缺席时跳过，别在检出目录里造出一个空的 website/）
if (existsSync(join(repo, 'website'))) {
  copy(join(repo, 'website/public/favicon.svg'), iconSmallSvg);
  await put(iconSvg, 180, join(repo, 'website/public/apple-touch-icon.png'));
}

console.log(`品牌图标已生成（主图 common/brand/icon.svg；≤${SMALL_MAX}px 用 common/brand/icon-small.svg）`);
console.log('  common/desktop/resources/{icon.png 1024, icon.ico, icon.icns, tray.ico, trayTemplate.png, trayTemplate@2x.png, trayColor.png, trayColor@2x.png}');
console.log('  common/ui/public/{favicon.ico, apple-touch-icon.png}');
if (existsSync(join(repo, 'website'))) console.log('  website/public/{favicon.svg, apple-touch-icon.png}');
