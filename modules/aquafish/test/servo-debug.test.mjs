import assert from 'node:assert/strict'
import {servoDebug} from '../lib/servo-debug.mjs'

const sent=[]
let armed=false,y=1500,p=1500,malformed=false,wide=false,full=false
const link={board:{boardId:2},connectionGeneration:1,isOnline:true,
  async request(cmd,b,o){
    assert.equal(cmd,18)
    assert.equal(o.retries,0)
    await Promise.resolve()
    if(!o.stillValid()) return {ok:false}
    sent.push(b.toString('hex'))
    if(b.length){
      assert.equal(b.subarray(0,3).toString('hex'),'535601')
      assert.equal(b.length,b[3]>=4?10:4)
      if(b[3]===1) armed=true
      if(b[3]===3) armed=false
      if(b[3]>=4){y=b.readUInt16LE(4);p=b.readUInt16LE(6)}
      else y=p=1500
    }
    const payload=Buffer.alloc(15)
    payload.set([0,83,86,malformed?0:1,+armed|(full?192:wide?128:0)])
    ;[y,p,y,p,b[3]>=4?b.readUInt16LE(8):100].forEach((n,i)=>payload.writeUInt16LE(n,5+i*2))
    return {ok:true,payload}
  }}
const run=servoDebug(link,()=>false)
let s=await run({action:'status'})
const call=(action,unloaded)=>run({action,token:s.token,unloaded})
assert.equal(s.armed,false)
assert.equal((await call('arm')).ok,false)
assert.ok(sent.every(v=>!v))
s=await call('status')
s=await call('arm',true)
assert.ok(s.armed)
const stale=s.token
for(let i=0;i<5;i++)s=await call('yawPlus')
assert.equal(s.yaw,1600)
assert.equal(sent.at(-1),'535601044006dc053c00')
assert.equal((await run({action:'center',token:stale})).ok,false)
assert.equal((await call('yawPlus')).ok,false)
s=await call('status')
s=await call('center')
assert.equal(s.yaw,1500)
s=await call('pitchMinus')
assert.equal(s.pitch,1480)
const pending=call('pitchPlus')
assert.equal((await call('stop')).armed,false)
assert.equal((await pending).ok,false)
assert.equal(sent.at(-1),'53560103')
s=await call('status')
link.connectionGeneration++
assert.equal((await call('arm',true)).ok,false)
malformed=true
assert.equal((await call('status')).ok,false)
link.board.boardId=1
assert.equal((await call('stop')).ok,false)
malformed=false
link.board.boardId=2
s=await call('status')
s=await call('arm',true)
const before=sent.length
for(const target of [null,1399,1601,1500.1,'1500']) assert.equal((await run({action:'yawTarget',token:s.token,target})).ok,false)
assert.equal(sent.length,before)
s=await run({action:'yawTarget',token:s.token,target:1599})
assert.deepEqual([s.yaw,s.pitch,s.speed],[1599,1500,60])
s=await run({action:'pitchTarget',token:s.token,target:1400})
assert.deepEqual([s.yaw,s.pitch,s.speed],[1599,1400,60])
const inflight=run({action:'pitchTarget',token:s.token,target:1567})
assert.equal((await call('stop')).armed,false)
assert.equal((await inflight).ok,false)
assert.equal(sent.at(-1),'53560103')
for (const [response,pattern] of [[{timeout:true},/超时/],[{offline:true},/中断/],[{code:255},/0xff/]]) {
  const fake=servoDebug({...link,request:async()=>({ok:false,...response})},()=>false)
  assert.match((await fake({action:'status'})).message,pattern)
}
const wideAction=(action,target)=>run({action,token:s.token,unloaded:true,target})
s=await call('status')
assert.equal(s.supportsExtended,false)
assert.equal((await wideAction('yawTarget',2000)).ok,false)
wide=true
s=await call('status')
assert.equal(s.supportsExtended,true)
s=await call('arm',true)
assert.equal(s.canMove,true)
for(const n of [999,2001,1200.5,'1800']) assert.equal((await wideAction('yawTarget',n)).ok,false)
s=await wideAction('yawTarget',2000)
assert.deepEqual([s.yaw,s.pitch,s.speed],[2000,1500,120])
assert.equal(sent.at(-1),'53560105d007dc057800')
s=await wideAction('pitchTarget',1000)
assert.deepEqual([s.yaw,s.pitch,s.speed],[2000,1000,120])
s=await wideAction('yawMinus')
assert.equal(s.yaw,1980)
link.connectionGeneration++
s=await call('status')
assert.equal(s.canMove,false)
assert.equal((await wideAction('yawTarget',1000)).ok,false)
s=await call('stop')
assert.equal(s.armed,false)
full=true
s=await call('status')
assert.equal(s.fullRange,true)
s=await call('arm',true)
const move=(target,speed,confirmEdge=false)=>run({token:s.token,action:'yawTarget',target,speed,confirmEdge})
for(const n of [499,2501])assert.equal((await move(n,200,true)).ok,false)
for(const speed of [0,199,1001,400.1,'300']){
  assert.equal((await move(1700,speed)).ok,false)
  s=await call('status')
}
assert.equal((await move(500,200)).ok,false)
s=await call('status')
s=await move(500,200,true)
assert.equal(s.edgeConfirmed,true)
assert.equal(sent.at(-1),'53560106f401dc05c800')
s=await move(2500,1000)
assert.equal(sent.at(-1),'53560106c409dc05e803')
s=await run({action:'yawMinus',token:s.token,speed:520})
assert.equal(sent.at(-1),'53560106b009dc050802')
s=await call('stop')
assert.equal(s.edgeConfirmed,false)
console.log('servo-debug.test: passed')

