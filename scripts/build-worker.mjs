#!/usr/bin/env bun
/**
 * 把 SharedWorker 入口预构建成固定路径的静态文件：public/routing-worker.js。
 *
 * 为什么必须预构建：furin 的客户端是 `Bun.build` 打的（不是 vite），
 * `new SharedWorker(new URL('./routing.worker.ts', import.meta.url))` 里的 URL 会被原样
 * 保留、worker 产物根本不产出，dev 下直接 404。所以这里单独打一份**固定文件名**（不带
 * hash）的产物，页面用字符串常量 `/public/routing-worker.js` 加载。
 *
 * 为什么是 `format: 'iife'`：页面用的是 `new SharedWorker(url, { name })`，没有传
 * `{ type: 'module' }`，加载方式就是经典脚本——iife 产物不依赖 import/export，
 * 在这种经典脚本形态下最稳（esm 产物在经典 worker 里会因为顶层 import 直接语法报错）。
 *
 * 产物是生成物（.gitignore 已忽略）：dev / build / `--compile embed` 三种形态都靠
 * package.json 的脚本先跑一遍这个文件，`/public/*` 在三种形态下都挂在同一条静态前缀上。
 */
import { statSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ENTRY = 'src/features/routing/routing.worker.ts'
/** 固定命名：路径要跟 src/features/routing/routing.tsx 的 WORKER_URL 对齐，不许带 hash。 */
const OUTDIR = 'public'
const OUTPUT_NAME = 'routing-worker.js'

const result = await Bun.build({
  entrypoints: [path.join(ROOT, ENTRY)],
  outdir: path.join(ROOT, OUTDIR),
  naming: OUTPUT_NAME,
  target: 'browser',
  format: 'iife',
  // 不压缩：这个产物只在浏览器里跑一次，保留可读性对排查“worker 没连上”更有用。
  minify: false,
  sourcemap: 'none',
})

if (!result.success) {
  for (const log of result.logs) console.error(log)
  console.error(`[worker] 构建失败：${ENTRY}`)
  process.exit(1)
}

// 产物是“脚本真的写出来了”才算数：没有这个文件，dev 下就是一条 404 的 worker。
const outfile = path.join(ROOT, OUTDIR, OUTPUT_NAME)
const { size } = statSync(outfile)
console.log(`[worker] ${path.relative(ROOT, outfile)} (${(size / 1024).toFixed(1)} KiB)`)
