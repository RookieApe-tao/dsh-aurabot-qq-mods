// 构建独立运行包（npm run build）：esbuild 把全部 JS（含 serialport / ws 依赖树）打进
// .build/index.mjs，外加原生串口 prebuilds、语音 Python 脚本与面板。用户机器上不跑 npm install。
import { build } from 'esbuild'
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const out = join(root, '.build')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const manifest = JSON.parse(readFileSync(join(root, 'module.json'), 'utf8'))
if (manifest.version !== pkg.version) throw new Error(`module.json 与 package.json 版本不一致：${manifest.version} / ${pkg.version}`)

rmSync(out, { recursive: true, force: true })
mkdirSync(out, { recursive: true })

await build({
  absWorkingDir: root,
  entryPoints: [join(root, 'index.mjs')],
  outfile: join(out, 'index.mjs'),
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  charset: 'utf8',
  legalComments: 'eof',
  // node-gyp-build 以变量路径 require() 加载原生 prebuilds：ESM 产物里注入真 require
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
})

// 原生串口绑定：bundle 后 node-gyp-build 的 __dirname 解析到产物根，prebuilds 就位
cpSync(join(root, 'node_modules', '@serialport', 'bindings-cpp', 'prebuilds'), join(out, 'prebuilds'), { recursive: true })
// 本地 ASR 的 Python 脚本：voice/lib/asr.mjs 以 import.meta.url 定位，bundle 后同样解析到产物根
cpSync(join(root, 'voice', 'lib', 'asr_local.py'), join(out, 'asr_local.py'))
cpSync(join(root, 'panel.js'), join(out, 'panel.js'))

// 把随包发布的依赖许可证一并写入产物，保留各项目版权声明
const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'))
const notices = []
for (const [rel, item] of Object.entries(lock.packages)) {
  if (!rel || item.dev) continue
  const dir = join(root, rel)
  const meta = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  const file = readdirSync(dir).find((name) => /^licen[sc]e(\.(md|txt))?$/i.test(name))
  if (!file) throw new Error(`依赖 ${meta.name} 缺许可证文件`)
  notices.push(`## ${meta.name} ${meta.version}（${meta.license}）\n\n${readFileSync(join(dir, file), 'utf8').trim()}\n`)
}
writeFileSync(join(out, 'THIRD-PARTY-NOTICES.md'), '# 第三方许可证\n\n' + notices.sort().join('\n---\n\n'))

writeFileSync(join(out, 'package.json'), JSON.stringify({ name: pkg.name, version: pkg.version, private: true, type: 'module' }, null, 2) + '\n')

// 自检：加载产物核对入口元数据（stub 与打包脚本 smokeTest 同款）
globalThis.aurabot = { lib: () => new Proxy({}, { get: () => () => {} }), src: 'file:///' }
const mod = (await import(pathToFileURL(join(out, 'index.mjs')).href + '?build=' + Date.now())).default
for (const key of ['id', 'version', 'api']) {
  if (mod[key] !== manifest[key]) throw new Error(`产物入口 ${key}（${mod[key]}）与 module.json（${manifest[key]}）不一致`)
}
console.log(`aquafish ${pkg.version} 独立运行包已生成：.build/`)
