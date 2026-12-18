import { randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { CameraAssembler, cameraErrorText } from './camera.mjs'
import { CAP, CMD, readU16, u16 } from './protocol.mjs'
import { cameraSettings, createVision, SIZES } from './fish-vision.mjs'

const failure = message => ({ ok:false,message })
const stale = () => failure('拍照请求已取消或设置已更改')
const busy = () => failure('摄像头或视觉识别正在工作，请稍后再试')

function validJPEG(jpeg,w,h) {
  if (!jpeg || jpeg.length < 16 || jpeg.readUInt16BE(0)!==0xffd8 || jpeg.readUInt16BE(jpeg.length-2)!==0xffd9) return false
  let start = false
  for (let i=2; i+4<=jpeg.length-2 && jpeg[i]===255;) {
    if (jpeg[i+1]===255) { i++; continue }
    const tag=jpeg[i+1]
    i+=2
    const len=jpeg.readUInt16BE(i)
    if (len<2 || i+len>jpeg.length-2) return false
    if (tag===0xc0) {
      if (len<8 || jpeg.readUInt16BE(i+3)!==h || jpeg.readUInt16BE(i+5)!==w) return false
      start=true
    }
    if (tag===0xda) return start && len>=6 && i+len<jpeg.length-2
    i+=len
  }
  return false
}

export function installCamera(api,link,isStopped,body) {
  const dir=api.dataDir('camera')
  const settings=()=>cameraSettings(api.settings())
  const vision=createVision(api)
  let waiter=null, last=null, panel=null, expiry=null, operation=null, generation=0
  let verified=-1
  const capable=()=>!!(Number(link.board?.caps) & CAP.CAMERA)
  function finish(session,result) {
    if (!waiter || waiter.session!==session) return
    clearTimeout(waiter.timer)
    waiter.resolve(result)
    waiter=null
  }
  const camera=new CameraAssembler({
    // The extended firmware can pause transfer for 15s after sensor startup.
    idleMs:28000,
    onDone(st) {finish(st.session,{ok:true,...st})},
    onFail(ev) {finish(ev.session,failure(ev.message))},
  })
  function forget() {
    clearTimeout(expiry)
    panel=null
  }
  function reset(message) {
    generation++
    verified=-1
    operation?.abort()
    forget()
    camera.reset()
    if (waiter) finish(waiter.session,failure(message))
  }
  async function save(jpeg) {
    await fs.mkdir(dir,{recursive:true})
    const name='fishcam-'+Date.now()+'.jpg'
    const file=path.join(dir,name)
    await fs.writeFile(file,jpeg,{mode:0o600,flag:'wx'})
    const photos=(await fs.readdir(dir)).filter(n=>/^fishcam-\d+\.jpg$/.test(n)).sort()
    for (const old of photos.slice(0,-20)) await fs.unlink(path.join(dir,old))
    return file
  }

  async function probe(current) {
    if (!link.isOnline || !capable()) return false
    const g=link.connectionGeneration
    if (verified===g) return true
    const r=await link.request(CMD.CAM_CAPTURE,Buffer.alloc(0),{retries:0,timeoutMs:2000,stillValid:current})
    if (!r.ok || !current() || !link.isOnline || link.connectionGeneration!==g ||
        r.data?.length!==4 || readU16(r.data,0)!==0 || r.data[3]!==1) return false
    verified=g
    return true
  }

  async function capture(s,voice,current) {
    if (!link.isOnline) return failure('机器鱼当前离线')
    if (!await probe(current)) return failure('请确认固件支持远程拍照且设备在线')
    if (!current()) return stale()
    let photo, session
    const payload=Buffer.from([0,s.cameraQuality,SIZES.indexOf(s.cameraSize),voice?s.cameraVoiceDisplaySec:0])
    // Register synchronously in ACK dispatch. The very next frame can share the same WS packet.
    const reply=await link.request(CMD.CAM_CAPTURE,payload,{retries:0,timeoutMs:3000,stillValid:current,
      // Socket delivery runs in its connection context, not the caller's platform
      // or persona. Recheck live authorization under the original tool scope.
      onReply:AsyncLocalStorage.bind(r=>{
        if (!r.ok || r.data?.length!==4 || !(session=readU16(r.data,0))) return
        if (!current()) return
        camera.register(session,{quality:r.data[2]})
        photo=new Promise(resolve=>{
          const timer=setTimeout(()=>finish(session,failure('等待画面超时，请等对讲或音频结束后重试')),27000)
          waiter={resolve,timer,session}
        })
      })})
    if (!reply.ok) return {...failure(reply.cancelled ? '拍照已取消' : cameraErrorText(reply.code)),code:reply.code}
    const result=photo ? await photo : !current() ? stale() :
      failure('拍照应答无效（数据长度 '+(reply.data?.length ?? 0)+'，'+(session?'会话登记失败':'无有效会话号')+'）')
    if (!result.ok) {
      camera.reset()
      if (session && link.isOnline && !isStopped() && !operation?.signal.aborted)
        await link.request(CMD.CAM_ABORT,u16(session),{retries:0}).catch(()=>{})
      return result
    }
    if (!current()) return stale()
    const {jpeg,width,height,bytes,quality}=result
    if (width+'x'+height!==s.cameraSize || !validJPEG(jpeg,width,height)) return failure('照片格式或尺寸校验未通过')
    let file=null
    if (s.cameraSave) {
      try {file=await save(jpeg)} catch {return failure('拍摄成功，但本机照片保存或清理失败，请检查目录权限')}
    }
    if (!current()) return stale()
    last={width,height,bytes,quality,at:Date.now(),file}
    return {ok:true,jpeg,meta:{width,height,bytes,quality,file,saved:!!file}}
  }

  async function run(action,valid=()=>true) {
    if (operation) return busy()
    const s=settings(), gen=generation
    const ctl=operation=new AbortController()
    const current=()=>!isStopped() && gen===generation && valid() && JSON.stringify(settings())===JSON.stringify(s)
    try {
      if (!current()) return stale()
      const result=await action(s,current,ctl.signal)
      return current()?result:stale()
    } catch { return failure('相机请求失败，请检查连接和设置') }
    finally {operation=null}
  }
  const see=(source,question,valid)=>run(async(s,current,signal)=>{
    if (!(source==='voice'?s.cameraVoiceEnabled:s.cameraQqEnabled)) return failure('尚未授权此来源使用摄像头')
    const prepared=await vision.prepare(s)
    if (!prepared.ok) return prepared
    if (!current()) return stale()
    const got=await capture(s,source==='voice',current)
    if (!got.ok) return got
    return vision.analyze(s,got.jpeg,question,current,signal,prepared)
  },valid)

  function route(name,action) {
    api.route('/camera/'+name,async req=>{
      if (req?.method && req.method.toUpperCase()!=='POST') return failure('请使用面板操作')
      try {const args=await body(req); return await run((s,current,signal)=>action(s,current,signal,args))}
      catch {return failure('摄像头请求无效')}
    },{access:'panel'})
  }
  api.route('/camera/status',async()=>{
    const s=settings()
    const gen=generation
    try {
      const info=await vision.status(s)
      const supported=operation?capable() && verified===link.connectionGeneration:await probe(()=>gen===generation && !isStopped())
      return {ok:true,...s,...info,online:link.isOnline,supported,busy:!!operation,flashSupported:false,
        saveDir:dir,width:Number(s.cameraSize.split('x')[0]),height:Number(s.cameraSize.split('x')[1])}
    } catch {return failure('无法读取摄像头配置')}
  },{access:'panel'})
  route('key',(s,_,__,args)=>vision.key(s,args.key))
  route('test',(s,current,signal)=>vision.analyze(s,null,'',current,signal))
  // Explicit local display test. Never retain this JPEG, even with normal auto-save on.
  route('preview-once',async(s,current)=>{
    forget()
    const test={...s,cameraSize:'640x480',cameraQuality:12,cameraVoiceDisplaySec:3,cameraSave:false}
    const got=await capture(test,true,current)
    if (!got.ok) return got
    return {ok:true,photo:{...got.meta,id:randomUUID(),previewOnly:true,dataUrl:'data:image/jpeg;base64,'+got.jpeg.toString('base64')}}
  })
  route('capture',async(s,current)=>{
    forget()
    const got=await capture(s,false,current)
    if (!got.ok) return got
    const id=randomUUID()
    panel={id,jpeg:got.jpeg,until:Date.now()+300000}
    expiry=setTimeout(forget,300000)
    expiry.unref?.()
    return {ok:true,photo:{...got.meta,id,dataUrl:'data:image/jpeg;base64,'+got.jpeg.toString('base64')}}
  })
  route('analyze',(s,current,signal,args)=>{
    if (!panel || panel.id!==args.id || Date.now()>=panel.until) return failure('照片已失效，请重新拍摄')
    return vision.analyze(s,panel.jpeg,args.question,current,signal)
  })
  return {
    assembler:camera,reset,capable,see,
    accept:p=>!!waiter && p.length>=2 && readU16(p,0)===waiter.session,
    diagnostic:{get last(){return last && {...last}},dir:()=>dir,busy:()=>!!operation,stats:()=>({...camera.stats})}
  }
}
