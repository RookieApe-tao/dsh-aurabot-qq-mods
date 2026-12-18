import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { createVision,cameraSettings } from '../lib/fish-vision.mjs'
import { installCamera } from '../lib/fish-camera.mjs'

const dir=await fs.mkdtemp(path.join(tmpdir(),'fishvision-'))
const original=globalThis.fetch
try {
  const s=cameraSettings({visionBaseUrl:'http://127.0.0.1:1111/v1/',visionModel:'test'})
  const api={dataDir:n=>path.join(dir,n),settings:()=>s}
  const vision=createVision(api)
  let requests=0, last
  globalThis.fetch=async(url,o)=>{
    requests++
    last={url,headers:o.headers,body:JSON.parse(o.body),redirect:o.redirect}
    return {ok:true,json:async()=>({choices:[{message:{content:'红色和蓝色'}}]})}
  }
  const analyze=cfg=>vision.analyze(cfg,null,'',()=>true,new AbortController().signal)
  assert.equal((await vision.status(s)).keySet,false)
  assert.equal((await vision.status(s)).hostAvailable,false)
  assert.equal((await analyze({...s,visionMode:'host'})).ok,false)
  {
    const calls=[], model={provider:'p',model:'v::1'},cfg={model:{}}
    const lib={canUnderstandImages:async()=>false,visionModelOf:c=>c.model.visionModel,
      askModel:async(_,o)=>{calls.push(o);return '红色、蓝色'}}
    const core={listModels:async()=>[{...model,name:'V',vision:true,hidden:123},
      {provider:'a',model:model.model,vision:null},{provider:'p',model:'text',vision:false}]}
    const host=createVision({...api,core,lib:()=>lib,config:()=>cfg,
      dsh:{llm:{stream(){}},attachments:{admitPromptContent(){}}}})
    const follow={...s,visionMode:'host'}
    const select=(p,m)=>({...follow,visionHostModel:JSON.stringify([p,m])})
    const run=x=>host.analyze(x,null,'',()=>true,new AbortController().signal)
    const choice=select('p',model.model), status=await host.status(choice)
    assert.equal(status.hostModels.length,2)
    assert.ok(status.visionReady && !JSON.stringify(status).includes('hidden'))
    assert.ok((await run(choice)).ok)
    assert.deepEqual(calls[0].model,model)
    assert.match((await host.status(select('a',model.model))).hostReason,/未声明/)
    assert.ok((await run(select('a',model.model))).ok)
    assert.equal(calls[1].model.provider,'a')
    for (const x of [select('p','text'),select('gone',model.model),follow]) {
      assert.equal((await host.prepare(x)).ok,false)
      assert.equal((await run(x)).ok,false)
    }
    lib.canUnderstandImages=async()=>true
    cfg.model.visionModel={provider:'p',model:'text'}
    assert.equal((await run(follow)).ok,false)
    cfg.model.visionModel=model
    assert.ok((await run(follow)).ok)
    assert.equal(calls.length,3)
    assert.equal(calls[2].model,undefined)
    assert.equal(calls[2].cfg,cfg)
  }
  for(const url of ['http://example.org','https://bad:auth@example.org','https://example.org/?key=bad','file:///tmp','http://localhost.invalid','https://example.org/chat/completions'])
    assert.equal((await analyze({...s,visionBaseUrl:url})).ok,false)
  assert.equal(requests,0)
  assert.ok((await analyze(s)).ok)
  assert.equal(last.redirect,'error')
  assert.equal(last.url,'http://127.0.0.1:1111/v1/chat/completions')
  assert.match(last.body.messages[1].content[1].image_url.url,/^data:image\/png;base64,/)
  assert.equal(last.headers.Authorization,undefined)
  // Manual offline integration option. Only synthetic random material, no real provider.
  if(process.env.FISH_TEST_DPAPI==='1' && process.platform==='win32'){
    const dummy=randomUUID()
    const saved=await vision.key(s,dummy)
    assert.deepEqual(saved,{ok:true,keySet:true})
    assert.ok(!(await fs.readFile(api.dataDir('vision-key.dpapi'),'utf8')).includes(dummy))
    assert.ok((await vision.status(s)).keySet)
    assert.ok((await analyze(s)).ok)
    assert.ok(last.headers.Authorization==='Bearer '+dummy)
    const other={...s,visionBaseUrl:'https://example.invalid/v1'}
    assert.ok(!(await vision.status(other)).keySet)
    assert.ok((await analyze(other)).ok)
    assert.ok(!last.headers.Authorization)
    assert.ok((await vision.key(s,'')).ok)
    assert.ok(!(await vision.status(s)).keySet)
  }
  globalThis.fetch=async()=>{throw new Error('do-not-leak-placeholder')}
  assert.ok(!JSON.stringify(await analyze(s)).includes('do-not-leak-placeholder'))

  const routes={}
  api.route=(name,fn,opt)=>{assert.equal(opt.access,'panel');routes[name]=fn}
  let action=0
  const link={isOnline:true,board:{caps:2},connectionGeneration:1,
    request:async(_,payload)=>{
      if(payload.length) action++
      return {ok:true,data:Buffer.from([0,0,12,0])}
    }}
  const svc=installCamera(api,link,()=>false,async()=>({}))
  assert.equal((await routes['/camera/status']()).supported,false)
  assert.equal((await routes['/camera/capture']({method:'POST'})).ok,false)
  assert.equal((await svc.see('voice','拍照',()=>true)).ok,false)
  assert.equal(action,0)
  s.cameraVoiceEnabled=true
  let sent
  link.request=async(cmd,payload,opts)=>{
    if (!payload.length) return {ok:true,data:Buffer.from([0,0,12,1])}
    sent=[...payload]
    return {ok:false,code:5}
  }
  assert.equal((await svc.see('voice','拍照',()=>true)).ok,false)
  assert.deepEqual(sent,[0,12,1,3])
  s.cameraVoiceDisplaySec=0
  await svc.see('voice','拍照',()=>true)
  assert.deepEqual(sent,[0,12,1,0])
  // The socket callback is NOT a child of the tool's platform or persona scope.
  const platform=new AsyncLocalStorage()
  let observed=false,owner=true,captures=0
  s.cameraQqEnabled=true
  const valid=()=>owner && platform.getStore()==='qq'
  link.request=async(cmd,p,opts)=>{
    if(cmd!==0x60) return {ok:true}
    if(!p.length) return {ok:true,data:Buffer.from([0,0,12,1])}
    captures++
    const reply={ok:true,data:Buffer.from([7,0,12,0])}
    platform.run('socket',()=>{
      opts.onReply(reply)
      observed=svc.accept(Buffer.from([7,0]))
      if(observed) svc.assembler.onResult(Buffer.from([7,0,15,0,0,0,0,0,0,0,0,0]))
    })
    return reply
  }
  const result=await platform.run('qq',()=>svc.see('qq','测试',valid))
  assert.equal(observed,true,result.message)
  assert.match(result.message,/等帧超时/)
  assert.equal((await platform.run('other',()=>svc.see('qq','测试',valid))).ok,false)
  owner=false
  assert.equal((await platform.run('qq',()=>svc.see('qq','测试',valid))).ok,false)
  assert.equal(captures,1)
  console.log('camera-vision.test: passed')
} finally {
  globalThis.fetch=original
  await fs.rm(dir,{recursive:true,force:true})
}
