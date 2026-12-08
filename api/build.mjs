// ─────────────────────────────────────────────────────────────────────────────
// 把 api/src/index.ts 编译成 worker-dist/index.js
//
// 为什么要这一步：
//   1. worker-dist/index.js 以前是手工维护的 JS 副本，容易落后于 src
//      （旧副本里连 /api/device/activate 都没有，GitHub Actions 却会拿它去部署）。
//      现在统一由这个脚本生成，产物永远和源码一致。
//   2. 产物做压缩 + 标识符混淆（去注释、去空白、局部变量改名），
//      公开仓库/产物里看到的不再是带完整中文注释的可读逻辑。
//
// 用法：
//   cd api && npm run build      （或 node build.mjs）
// ─────────────────────────────────────────────────────────────────────────────

import { build } from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const API_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(API_DIR, '..');

const result = await build({
    absWorkingDir: API_DIR,
    entryPoints: ['src/index.ts'],
    outfile: path.resolve(ROOT, 'worker-dist/index.js'),
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
    minify: true,          // 去注释 / 去空白 / 局部标识符改名
    keepNames: false,
    legalComments: 'none',
    charset: 'utf8',       // 中文提示保持原样，不转 \u 转义（体积更小）
    metafile: true,
    logLevel: 'warning',
});

const out = result.metafile.outputs['../worker-dist/index.js'];
const kb = out ? (out.bytes / 1024).toFixed(1) : '?';
console.log(`✔ worker-dist/index.js 已生成（${kb} KB，已压缩混淆）`);
