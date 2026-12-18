// 一次性/可重跑工具：把桌宠素材 WebM 转成 AFP1 帧包，落到本模块数据目录。
//
// 用法（模块目录下）：
//   node scripts/build-anim-packs.mjs                # 只转三池（idle/click/speak）26 段
//   node scripts/build-anim-packs.mjs --all          # 转全部 106 段（扩展用）
//   node scripts/build-anim-packs.mjs --only anim-058,anim-003
//   node scripts/build-anim-packs.mjs --force        # 已存在也重转
//   node scripts/build-anim-packs.mjs --fps 10 --only anim-058  # 按需生成独立高帧率包
//
// 三池口径（§5.4.4 R38 + default-config.json）：
//   idle 13 段（主路线，一期转码）/ click 8 段 / speak 5 段（协议弃用，仅备将来，pool=2 不上传）
// 产出：<dataDir>/anim/<animId>.afp1 + <dataDir>/anim/manifest.json（id/version/crc/size/pool/frames）
// version 规则（§5.4.4 0x3F 对账依据）：产物字节变了就 +1，否则沿用旧 manifest 里的值。

import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { transcodeWebm, verifyAfp1, readAfp1Header, POOL } from '../lib/anim-transcode.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const MODULE_DIR = path.resolve(HERE, '..')
const FFMPEG = process.env.AQUAFISH_FFMPEG || 'D:\\FFmpeg\\bin\\ffmpeg.exe'
const PACK_SRC = process.env.AQUAFISH_PACK_SRC
  || 'C:\\Users\\Administrator\\.dsh\\plugins-data\\aurabot\\modules-data\\pet\\packs'
const OUT_DIR_ROOT = process.env.AQUAFISH_ANIM_OUT
  || 'C:\\Users\\Administrator\\.dsh\\plugins-data\\aurabot\\modules-data\\aquafish\\anim'

/** 三池（与 modules-data/pet/packs/default-config.json 的 animations 段一致）。 */
export const POOLS = {
  idle: ['anim-058', 'anim-003', 'anim-018', 'anim-101', 'anim-046', 'anim-059', 'anim-061', 'anim-021', 'anim-050', 'anim-082', 'anim-066', 'anim-091', 'anim-106'],
  click: ['anim-077', 'anim-078', 'anim-079', 'anim-080', 'anim-081', 'anim-096', 'anim-098', 'anim-085'],
  speak: ['anim-086', 'anim-087', 'anim-088', 'anim-076', 'anim-073'],
}
const POOL_OF = (id) => (POOLS.idle.includes(id) ? POOL.IDLE : POOLS.click.includes(id) ? POOL.CLICK : POOLS.speak.includes(id) ? POOL.SPEAK : POOL.NONE)

const arg = (name) => {
  const i = process.argv.indexOf(name)
  return i >= 0 ? (process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : true) : null
}

const requestedFps = Number(arg('--fps') || 8)
if (![8, 10, 12].includes(requestedFps)) {
  console.error(`--fps 只支持 8 / 10 / 12（收到 ${requestedFps}）`)
  process.exit(2)
}
// 不同帧率使用不同目录，避免覆盖 8fps 默认包；manifest/version/CRC 各自独立。
const OUT_DIR = requestedFps === 8 ? OUT_DIR_ROOT : `${OUT_DIR_ROOT}-fps${requestedFps}`

async function readManifest(file) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')) } catch { return { version: 1, items: {} } }
}

async function listSourceIds() {
  const dir = path.join(PACK_SRC, 'default-animation')
  const names = await fs.readdir(dir)
  return names.filter((n) => /^anim-\d{3}\.webm$/.test(n)).map((n) => n.replace(/\.webm$/, '')).sort()
}

async function main() {
  const all = arg('--all')
  const force = !!arg('--force')
  const only = arg('--only')
  const srcDir = path.join(PACK_SRC, 'default-animation')
  if (!(await fs.stat(srcDir).catch(() => null))) {
    console.error(`素材目录不存在：${srcDir}`)
    process.exit(1)
  }
  await fs.mkdir(OUT_DIR, { recursive: true })
  const manifestFile = path.join(OUT_DIR, 'manifest.json')
  const manifest = await readManifest(manifestFile)

  let ids
  if (only) ids = String(only).split(',').map((s) => s.trim()).filter(Boolean)
  else if (all) ids = await listSourceIds()
  else ids = [...POOLS.idle, ...POOLS.click, ...POOLS.speak]

  const out = []
  let failed = 0
  for (const id of ids) {
    const src = path.join(srcDir, `${id}.webm`)
    const dst = path.join(OUT_DIR, `${id}.afp1`)
    const pool = POOL_OF(id)
    try {
      const r = await transcodeWebm(FFMPEG, src, { fps: requestedFps })
      if (!r.ok) throw new Error(r.message)
      const old = manifest.items[id]
      const sameBytes = old && old.size === r.pack.length && old.crc32 === (readAfp1Header(r.pack).packCrc32 >>> 0)
      if (!force && sameBytes && (await fs.stat(dst).catch(() => null))) {
        out.push({ id, pool, frames: r.frames, bytes: r.pack.length, version: old.version, skipped: true })
        console.log(`= ${id} 未变，跳过（v${old.version}）`)
        continue
      }
      const version = old && sameBytes ? old.version : ((old?.version || 0) + 1)
      await fs.writeFile(dst, r.pack)
      const h = readAfp1Header(r.pack)
      manifest.items[id] = {
        id, pool, version, size: r.pack.length, crc32: h.packCrc32 >>> 0,
        frames: h.frameCount, fps: h.fps, width: h.width, height: h.height, frameBytes: h.frameBytes,
      }
      out.push({ id, pool, frames: r.frames, bytes: r.pack.length, version })
      console.log(`✓ ${id} pool=${pool} ${h.frameCount}f ${h.width}x${h.height} ${(r.pack.length / 1024).toFixed(0)}KB v${version}`)
    } catch (error) {
      failed++
      console.error(`✗ ${id}：${error.message}`)
    }
  }
  manifest.version = 1
  manifest.generatedAt = new Date().toISOString()
  manifest.geometry = { width: 64, height: 80, fps: requestedFps }
  manifest.pools = POOLS
  manifest.ffmpeg = FFMPEG
  await fs.writeFile(manifestFile, JSON.stringify(manifest, null, 2) + '\n')
  const total = out.reduce((a, b) => a + b.bytes, 0)
  console.log(`\n三段池：${out.length} 段（失败 ${failed}）合计 ${(total / 1024 / 1024).toFixed(2)} MB → ${OUT_DIR}`)
  // 二次自检：每个产物都能过头部 + 帧区 CRC
  for (const o of out) {
    const v = verifyAfp1(await fs.readFile(path.join(OUT_DIR, `${o.id}.afp1`)))
    if (!v.ok) { console.error(`✗ 自检失败 ${o.id}：${v.message}`); failed++ }
  }
  console.log(failed ? `有 ${failed} 段失败` : '全部产物自检通过（头 CRC16 + 帧区 CRC32）')
  process.exit(failed ? 1 : 0)
}

main().catch((error) => { console.error(error); process.exit(1) })
