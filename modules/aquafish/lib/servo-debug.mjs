import { randomUUID } from 'node:crypto'
import { BOARD_ID } from './board.mjs'
import { CMD, ERR } from './protocol.mjs'

const fail = message => ({ok:false,message})
const signature = Buffer.from([0x53,0x56,1])
const steps = new Map([['yawMinus',[-20,0]],['yawPlus',[20,0]],['pitchMinus',[0,-20]],['pitchPlus',[0,20]]])
const within = (n,wide=false,full=false) => full ? n>=500 && n<=2500 : wide ? n>=1000 && n<=2000 : n>=1400 && n<=1600
function decode(r) {
  const b=r?.payload
  if(!r?.ok || !Buffer.isBuffer(b) || b.length!==15 || b[0]!==0 ||
     !signature.equals(b.subarray(1,4)) || ![0,128,192].includes(b[4]&254)) return null
  const fullRange=!!(b[4]&64)
  const supportsExtended=!!(b[4]&128)
  const [yaw,pitch,targetYaw,targetPitch,speed]=[5,7,9,11,13].map(i=>b.readUInt16LE(i))
  if(![yaw,pitch,targetYaw,targetPitch].every(n=>within(n,supportsExtended,fullRange))||speed<20||speed>(fullRange?1000:300)) return null
  return {armed:!!(b[4]&1),fullRange,supportsExtended,yaw,pitch,targetYaw,targetPitch,speed}
}

// Only this panel handler may construct SV1 packets. A fresh, single-use
// readback binds the next movement to the same link and target positions.
export function servoDebug(link,disposed) {
  let extendedGen=null, edgeConfirmed=false, token, generation, previous, busy=false, epoch=0
  return async body=>{
    const action=body?.action
    const stop=action==='stop'
    const extended=!!previous?.supportsExtended
    const absolute=action==='yawTarget'||action==='pitchTarget'
    if(absolute && (!Number.isInteger(body.target)||!within(body.target,extended,previous?.fullRange))) return fail('目标脉宽超出调试范围或不是整数')
    if(!stop && !['status','arm','center'].includes(action) && !absolute && !steps.has(action)) return fail('未知调试指令')
    const gen=link.connectionGeneration
    const online=()=>!disposed() && link.isOnline && link.board?.boardId===BOARD_ID.ESP32S3 && gen===link.connectionGeneration
    if(!online()) return fail('请先连接 ESP32-S3 并确认在线')
    if(busy && !stop) return fail('上一条调试指令尚未完成')
    if(!stop && action!=='status' && (!token || token!==body.token || generation!==gen)) return fail('请先重新读取状态')
    if(stop) { extendedGen=null; edgeConfirmed=false }
    const turn=++epoch, start=Date.now()
    busy=true
    token=null
    const valid=()=>turn===epoch && online()
    const send=bytes=>link.request(CMD.SERVO_GET,bytes,{timeoutMs:1300,retries:0,
      stillValid:()=>valid() && (stop || Date.now()-start<1800)})
    const uncertain=fail('设备状态未确认，请检查连接')
    const explain=(stage,r)=>{
      if(!valid() || r?.offline) return fail(stage+'时连接已中断或切换')
      if(r?.cancelled) return fail(stage+'已过期或被停止操作取消')
      if(r?.timeout) return fail(stage+'超时，设备未应答')
      if(Number.isInteger(r?.code)) return fail(stage+'被设备拒绝，错误码 0x'+r.code.toString(16).padStart(2,'0'))
      return r?.ok ? fail(stage+'返回的状态格式异常') : uncertain
    }
    try {
      // STOP is signed and idempotent. Do not queue a probe in front of it.
      let state
      if(!stop) {
        const probe=await send(Buffer.alloc(0))
        if(!valid()) return explain("读取状态",probe)
        state=decode(probe)
        if(!state) return [ERR.ERR_LEN,ERR.ERR_UNSUPPORTED,ERR.ERR_CMD].includes(probe?.code)
          ? fail('当前固件不支持双舵机调试') : explain('读取状态',probe)
      }
      if(action!=='status') {
        const op=stop ? 3 : action==='arm' ? 1 : action==='center' ? 2 : 4
        const bytes=Buffer.alloc(op===4?10:4)
        signature.copy(bytes)
        bytes[3]=op
        if(!stop) {
          if(state.fullRange!==previous.fullRange || state.supportsExtended!==previous.supportsExtended || state.armed!==previous.armed || state.targetYaw!==previous.targetYaw || state.targetPitch!==previous.targetPitch)
            return fail('设备状态已变化，请重新读取')
          if(op===1 && (state.armed || body.unloaded!==true)) return fail('使能前须断开负载并确认')
          if(op!==1 && !state.armed) return fail('请先使能')
        }
        if(op===4) {
          if(extended && extendedGen!==gen) return fail('请先停止输出，重新确认空载并使能')
          if(state.yaw!==state.targetYaw || state.pitch!==state.targetPitch) return fail('等待上次移动结束后再试')
          const [dy,dp]=steps.get(action) || [0,0]
          const y=action==='yawTarget'?body.target:state.yaw+dy
          const p=action==='pitchTarget'?body.target:state.pitch+dp
          if(!within(y,extended,state.fullRange)||!within(p,extended,state.fullRange)) return fail('已到调试限位')
          bytes.writeUInt16LE(y,4)
          bytes.writeUInt16LE(p,6)
          const speed=body.speed===undefined ? (state.fullRange?200:extended?120:60) : body.speed
          if(!Number.isInteger(speed) || (state.fullRange ? speed<200||speed>1000 : extended ? speed!==120 : speed<20||speed>300)) return fail('速度超出固件限制')
          if(state.fullRange && (!within(y,true)||!within(p,true)) && !edgeConfirmed && body.confirmEdge!==true)
            return fail('端点尚未标定，请先确认空载及端点风险')
          bytes[3]=state.fullRange?6:extended?5:4
          bytes.writeUInt16LE(speed,8)
        }
        const ack=await send(bytes)
        if(!valid()) return explain("执行指令",ack)
        if(ack?.code===ERR.ERR_BUSY) return fail('舵机忙或由其他连接控制')
        state=decode(ack)
        if(!state) return explain('执行指令',ack)
        if(state.armed===stop) return fail(stop?'设备仍在输出':'设备未使能或已停止输出')
        if(!stop && (state.targetYaw!==(op===4?bytes.readUInt16LE(4):1500) ||
             state.targetPitch!==(op===4?bytes.readUInt16LE(6):1500))) return uncertain
        if(op===4 && state.fullRange && body.confirmEdge===true &&
           (!within(state.targetYaw,true)||!within(state.targetPitch,true))) edgeConfirmed=true
      }
      if(!state.armed || !state.supportsExtended || extendedGen!==gen || action==='arm') {
        extendedGen=action==='arm' && state.armed && state.supportsExtended ? gen : null
        edgeConfirmed=false
      }
      token=randomUUID()
      generation=gen
      previous=state
      return {ok:true,token,edgeConfirmed,canMove:state.armed && (!state.supportsExtended || extendedGen===gen),...state}
    } catch {return uncertain}
    finally {if(turn===epoch) busy=false}
  }
}
