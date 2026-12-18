// Optional integration check against a local Aurabot source tree.
// node test/voice-host.test.mjs <Aurabot source tree>
import assert from 'node:assert/strict'
import cp from 'node:child_process'
import {syncBuiltinESMExports} from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'

if (!process.argv[2]) throw new Error('Pass the local Aurabot source tree')
const load = file => import(pathToFileURL(resolve(process.argv[2],file)).href)
const root = mkdtempSync(join(tmpdir(),'aquafish-host-'))
process.env.AURABOT_WORKSPACE = join(root,'workspace')
process.env.AURABOT_DATA_DIR = join(root,'data')
process.env.DSH_HOME = join(root,'home')
const previousExec = cp.execFile
cp.execFile=(cmd,args,opts,done)=>{
  assert.equal(cmd,'icacls')
  assert.ok(args[0].startsWith(root))
  done(null) // fake Windows ACL operation, never run an external command
}
syncBuiltinESMExports()
try {
  const {createFakeDsh} = await load('test/helpers/fake-dsh.js')
  const {makeTestIdentity} = await load('test/helpers/identity.js')
  const {normalize} = await load('src/core/config.js')
  const {scopeCoreForModule} = await load('src/core/modules.js')
  const {createHub} = await load('src/chat/hub.js')
  const {defineTool} = await load('src/tools/tools.js')
  for (const chatId of ['', 'private:10000001']) for (const cancel of [false,true]) {
    process.env.AURABOT_DATA_DIR=mkdtempSync(join(root,'data-'))
    const identity=makeTestIdentity('10000001')
    const cfg=normalize({workspaceDir:join(root,'workspace'),enabled:true,dryRun:true,setupDone:true,ownerQQ:'10000001',botQQ:'20000002',
      merge:{enabled:false},voice:{enabled:false},snowluma:{autoStart:false,autoAttach:false}})
    let shots=0, last, mode='use', enter, resume, authorized=true
    const seen=[]
    const fake=createFakeDsh({brain:async({callTool,toolNames})=>{
      const a=[...fake.agents.values()][0]
      if(mode==='plain'){
        assert.deepEqual(toolNames,[])
        assert.ok(a.guestLocked && a.guard({name:'fish_photo'}))
        return '<voice>普通回答</voice>'
      }
      assert.deepEqual(toolNames,['fish_photo'])
      assert.ok(a.guestLocked)
      assert.ok(a.guard({name:'other'}))
      assert.equal(a.guard({name:'fish_photo'}),undefined)
      const old=last
      last=a.tools.get('fish_photo')
      if(old) assert.equal((await old.execute({question:'stale'})).ok,false)
      if(mode==='wait') {enter();await new Promise(r=>{resume=r});return ''}
      if(mode==='use'||mode==='failure'){
        const values=await Promise.all([1,2].map(()=>callTool('fish_photo',{question:'物品颜色'})))
        assert.deepEqual(values[0],values[1])
        assert.deepEqual(await callTool('fish_photo',{question:'再试'}),values[0])
        assert.equal(values[0].message,mode==='use'?'测试观察':'测试首次失败')
        assert.equal((await last.execute({}, {signal:AbortSignal.abort()})).ok,false)
        authorized=false
        assert.equal((await callTool('fish_photo',{})).ok,false)
        assert.equal((await callTool('fish_photo',{})).message.includes('测试'),false)
      }
      seen.push(a.session.id)
      return mode==='skip' ? '' : '本轮回答'
    }})
    const create=fake.ctx.services.sessionController.create
    fake.ctx.services.sessionController.create=async args=>{
      const created=await create(args)
      const a=fake.agents.get(created.sessionId)
      a.ctx.tools.guard=fn=>{a.guard=fn;return ()=>{a.guard=null}}
      return created
    }
    const hub=createHub({dsh:fake.ctx,getConfig:()=>cfg,identity,routeOwner:identity.routeOwner,defaultPlatform:'qq',
      log:{info(){},warn(){},debug(){},error(){}},
      onebot:{connected:true,async call(){return {message_id:1}}},
      buildTools:()=>[{name:'other',execute(){throw Error('not allowed')}},{name:'fish_photo',execute(){throw Error('QQ collision')}}]})
    fake.ctx.effect(()=>fake.ctx.on('session/event',hub.onSessionEvent))
    try {
      assert.equal(scopeCoreForModule({hub},'another').hub.runFishVoiceTurn,undefined)
      const api=scopeCoreForModule({hub},'aquafish').hub
      const request=(overrides={})=>api.runFishVoiceTurn({
        chatId,userText:'再来一张',prompt:'模拟语音',timeoutMs:2000,signal:new AbortController().signal,
        photoCurrent:()=>authorized,
        tool:defineTool({name:'fish_photo',execute:async()=>{shots++;return mode==='failure'?{ok:false,message:'测试首次失败'}:{ok:true,message:'测试观察'}}}),...overrides})
      assert.equal((await request({chatId:'private:10000002'})).ok,false)
      assert.equal((await request({chatId:'group:10000001'})).ok,false)
      mode='plain'
      const plain=await request({tool:null})
      assert.equal(plain.raw,'<voice>普通回答</voice>')
      assert.equal(shots,0)
      for(mode of ['use','skip','use','failure']){
        authorized=true
        const r=await request()
        assert.equal(r.ok,true,r.reason)
        assert.equal(!!r.photoUsed,mode!=='skip')
        if(mode==='use') assert.equal(r.raw,'本轮回答')
        assert.equal((await last.execute({question:'expired'})).ok,false)
      }
      authorized=true
      assert.equal(shots,3)
      assert.equal(new Set(seen).size,1)
      const agent=[...fake.agents.values()][0]
      assert.equal(agent.guestLocked,0)
      if(chatId) assert.ok(agent.tools.has('other'))
      mode='wait'
      const ready=new Promise(r=>{enter=r})
      const abort=new AbortController()
      const pending=request({signal:abort.signal,timeoutMs:250}).catch(()=>({ok:false}))
      await ready
      if(cancel){
        abort.abort()
        assert.equal(agent.tools.has('fish_photo'),false)
        assert.equal((await last.execute({question:'cancelled'})).ok,false)
        hub.dispose()
        assert.equal((await pending).ok,false)
        assert.equal(agent.guestLocked,0)
        assert.equal(agent.guard,null)
        resume()
        continue
      }
      assert.equal((await pending).ok,false)
      assert.equal(agent.tools.has('fish_photo'),false)
      assert.ok(agent.guestLocked)
      assert.equal((await last.execute({question:'timeout'})).ok,false)
      resume()
      for(let i=0;i<20;i++) await new Promise(setImmediate)
      assert.equal(agent.guestLocked,0)
      assert.equal(shots,3)
    } finally {hub.dispose();fake.dispose()}
  }
  console.log('voice-host.test: dedicated and owner private, same agent, isolated tools, one shot, timeout and restoration passed')
 } finally {cp.execFile=previousExec;syncBuiltinESMExports();rmSync(root,{recursive:true,force:true})}
