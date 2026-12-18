// Run with node test/camera-panel.browser.mjs <directory containing node_modules> [Chrome path]
// Isolated Chrome, React 18 UMD and playwright-core. No host, device or network access.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'

const deps = createRequire(path.resolve(process.argv[2] || '.', 'package.json'))
const { chromium } = deps('playwright-core')
const src = fs.readFileSync(new URL('../panel.js', import.meta.url), 'utf8')
const browser = await chromium.launch({ executablePath: process.argv[3] || 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  headless: true, args: ['--disable-background-networking'] })
try {
  const page = await browser.newPage({ viewport: { width: 540, height: 800 } })
  page.setDefaultTimeout(4000)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  await page.route('**/*', route => route.request().url() === 'http://fixture.invalid/'
    ? route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta charset="utf-8"><main></main>' }) : route.abort())
  await page.goto('http://fixture.invalid/')
  for (const lib of ['react', 'react-dom']) {
    await page.addScriptTag({ path: path.join(path.dirname(deps.resolve(lib)), 'umd', lib + '.production.min.js') })
  }
  await page.evaluate(source => {
    const h = React.createElement
    const ui = new Proxy({
      Card: ({ title, desc, children }) => h('section', null, h('h3', null, title), desc, children),
      Row: ({ label, hint, children }) => h('div', null, label, children, h('small', null, hint)),
      Btn: ({ onClick, disabled, children }) => h('button', { onClick, disabled }, children),
      Switch: ({ label, checked, onChange, disabled }) => h('input', { type: 'checkbox', checked, 'aria-label': label, disabled, onChange: e => onChange(e.target.checked) }),
      Seg: ({ options, onChange }) => options.map(o => h('button', { key: o.value, onClick: () => onChange(o.value) }, o.label)),
    }, { get: (o,k) => o[k] || (({ children }) => h('div', null, children)) })
    const canvas = document.createElement('canvas')
    canvas.width = 320; canvas.height = 240
    const dataUrl = canvas.toDataURL('image/jpeg')
    const state = window.cameraState = { ok: true, online: true, supported: true, busy: false, keySet: false, hostAvailable: false,
      visionHostModel:'', hostModels:[true,null,false].map((vision,i)=>({
        value:JSON.stringify(['dsh-'+i,'id::'+i]), label:'视觉助手',provider:'dsh-'+i,model:'id::'+i,vision })),
      hostReason: '宿主服务未启用', visionReady: false, cameraSize: '640x480', cameraQuality: 12, cameraVoiceEnabled: false,
      cameraVoiceDisplaySec: 3, cameraQqEnabled: false, cameraSave: false, visionMode: 'independent', visionBaseUrl: '', visionModel: '' }
    window.actions = []
    async function call(route, body) {
      if (route === '/camera/status') return { ...state }
      if (!route.startsWith('/camera/')) return { ok: false }
      actions.push([route,route === '/camera/key' ? !!body.key : body])
      if (route === '/camera/preview-once') return { ok:true, photo:{ id:'once', dataUrl, width:640, height:480, bytes:3500, quality:12, saved:false } }
      if (route === '/camera/capture') {
        if (window.failPhoto) return { ok: false, message:'图像超限' }
        return { ok: true, photo: { id:'fixture', dataUrl, width:320,height:240, bytes:2350, quality:state.cameraQuality, saved:state.cameraSave } }
      }
      if (route === '/camera/key') {
        state.keySet = !!body.key
        return { ok:true, keySet:state.keySet }
      }
      if (route === '/camera/analyze') return { ok:true, answer:'蓝色的鱼' }
      if (route === '/camera/test') { window.tested = state.visionHostModel; return { ok:true, message:'合成图测试成功' } }
      throw Error('unexpected request')
    }
    const Panel = new Function('React','h','ui','call',source)(React,h,ui,call)
    window.fields = Panel.__fields.filter(f => f.tab === 'camera').map(f => f.key)
    function Fixture() {
      const [draft,set] = React.useState(Object.fromEntries(fields.map(k=>[k,state[k]])))
      window.draft = draft
      return h(Panel, { draftSettings:draft, setSettings:v => set(old=>({...old,...v})),
        save:async v => { Object.assign(state,v)
          state.hostAvailable = !!state.visionHostModel
          state.hostReason = state.hostAvailable ? '请验证未声明的识图能力' : '宿主服务未启用'
          state.visionReady = state.visionMode === 'host' ? state.hostAvailable : !!(state.visionBaseUrl && state.visionModel) }, toast:()=>{} })
    }
    const root = ReactDOM.createRoot(document.querySelector('main'))
    window.reloadSettings = () => root.render(h(Fixture, { key: 'restored' }))
    root.render(h(Fixture))
  },src)
  const button = name => page.getByRole('button', { name, exact:true })
  const field = name => page.getByLabel(name,{exact:true})
  const click = name => button(name).click()
  const show = text => page.getByText(text,{exact:true}).first().waitFor()
  const log = () => page.evaluate(()=>actions)
  await click('摄像头')
  await show('设备已就绪')
  assert.equal(await page.evaluate(()=>new Set(fields).size),10)
  assert.deepEqual(await log(),[])
  assert.equal(await field('语音拍照上屏时间').inputValue(),'3')
  assert.equal(await field('分辨率').inputValue(),'640x480')
  assert.equal(await field('分辨率').locator('option').count(),6)
  for(const name of ['允许语音拍照','允许 QQ 主人私聊拍照','保存照片到本机']) assert.equal(await field(name).isChecked(),false)
  assert(await button('已关闭').isDisabled())
  await click('拍一张')
  const img = page.getByRole('img',{name:'本次拍照预览'})
  await img.waitFor()
  assert.equal(await img.evaluate(i=>i.naturalWidth),320)
  assert.deepEqual(await log(),[['/camera/capture',{}]])
  assert(await button('识别这张照片').isDisabled())
  await field('服务地址').fill('https://example.invalid/v1')
  await field('视觉模型').fill('fixture')
  assert(await button('拍一张').isDisabled())
  assert(await button('试拍并上屏 3 秒').isDisabled())
  await click('保存设置')
  await click('测试模型')
  await show('合成图测试成功')
  await field('API 密钥').fill('test-secret')
  assert.equal(await field('API 密钥').getAttribute('type'),'password')
  assert(!JSON.stringify(await page.evaluate(()=>draft)).includes('test-secret'))
  await click('保存密钥')
  await click('测试模型')
  await show('合成图测试成功')
  assert.equal(await field('API 密钥').inputValue(),'')
  assert(!await page.locator('body').innerText().then(t=>t.includes('test-secret')))
  await field('照片问题').fill('什么颜色')
  await click('识别这张照片')
  await show('蓝色的鱼')
  assert.deepEqual(await log(),[['/camera/capture',{}],['/camera/test',{}],['/camera/key',true],['/camera/test',{}],['/camera/analyze',{id:'fixture',question:'什么颜色'}]])
  await field('模型来源').selectOption('host')
  await show('宿主服务未启用')
  assert.equal(await field('API 密钥').count(),0)
  const picker = field('识图模型')
  const choice = JSON.stringify(['dsh-1','id::1'])
  assert.equal(await picker.inputValue(),'')
  assert.deepEqual(await picker.locator('option').allTextContents(),['跟随宿主识图设置','视觉助手 · dsh-0','视觉助手 · dsh-1（识图能力未声明）'])
  await picker.selectOption(choice)
  assert(await button('测试模型').isDisabled())
  await click('保存设置')
  await show('请验证未声明的识图能力')
  await click('测试模型')
  await show('合成图测试成功')
  assert.equal(await page.evaluate(()=>tested),choice)
  await page.evaluate(()=>reloadSettings())
  await click('摄像头')
  await show('请验证未声明的识图能力')
  assert.equal(await picker.inputValue(),choice)
  await page.evaluate(()=>{ cameraState.hostModels=[] })
  await click('刷新状态')
  await show('所选模型不可用。请重新选择并保存，不会自动切换。')
  assert.equal(await picker.inputValue(),choice)
  assert(await button('测试模型').isDisabled())
  await field('模型来源').selectOption('independent')
  assert.equal(await field('视觉模型').inputValue(),'fixture')
  assert.equal(await field('服务地址').inputValue(),'https://example.invalid/v1')
  await click('保存设置')
  assert(await page.evaluate(()=>cameraState.keySet))
  await click('清除密钥')
  await page.waitForFunction(()=>!cameraState.keySet)
  await field('模型来源').selectOption('host')
  assert.equal(await picker.inputValue(),choice)
  await picker.selectOption('')
  await field('允许语音拍照').check()
  await field('语音拍照上屏时间').selectOption('0')
  await field('允许 QQ 主人私聊拍照').check()
  await field('保存照片到本机').check()
  await field('分辨率').selectOption('320x240')
  await field('JPEG 质量参数').selectOption('30')
  await click('保存设置')
  assert.deepEqual(await page.evaluate(()=>[cameraState.cameraVoiceEnabled,cameraState.cameraVoiceDisplaySec,cameraState.cameraQqEnabled,cameraState.cameraSave,cameraState.cameraQuality,cameraState.cameraSize]),[true,0,true,true,30,'320x240'])
  assert(await button('测试模型').isDisabled())
  const before = await log()
  await click('试拍并上屏 3 秒')
  await show('试拍照片仅供预览。要识别照片，请点击「拍一张」。')
  assert.deepEqual(await log(),[...before,['/camera/preview-once',{}]])
  assert.equal(await field('照片问题').count(),0)
  assert.equal(await button('识别这张照片').count(),0)
  assert(await field('保存照片到本机').isChecked())
  assert.equal(await field('语音拍照上屏时间').inputValue(),'0')
  await click('拍一张')
  await button('识别这张照片').waitFor()
  assert.deepEqual(await log(),[...before,['/camera/preview-once',{}],['/camera/capture',{}]])
  await page.evaluate(()=>{window.failPhoto=true})
  await click('拍一张')
  await show('图像超限 请降低分辨率或调大 JPEG 质量参数。')
  assert.equal(await img.count(),0)
  await page.evaluate(()=>{cameraState.online=false})
  await click('刷新状态')
  await show('设备离线')
  assert(await button('拍一张').isDisabled())
  assert(await button('试拍并上屏 3 秒').isDisabled())
  await click('关于')
  await click('摄像头')
  await show('设备离线')
  assert.equal(await img.count(),0)
  assert.deepEqual(errors,[])
  console.log('Camera panel DOM: explicit capture, preview, source settings, masked key, model test, analysis, offline and stale photo OK')
} finally { await browser.close() }

