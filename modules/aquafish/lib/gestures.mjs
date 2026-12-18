// 语义 → 动作宏的映射表
// 协议里 MOTION_PLAY 的宏只调度两路舵机、不含语义（ARCHITECTURE.md §5.4），
// "开心 / 撒娇 / 点头"这类语义全在 PC 侧这一层翻译。

import { MOTION, SERVO, SERVO_LIMIT } from './protocol.mjs'

/** 语义字典：name → { macro, strength, ms, desc }。 */
export const GESTURES = {
  center:  { macro: MOTION.CENTER,      strength: 100, ms: 600,  desc: '回中，别动了' },
  look:    { macro: MOTION.LOOK_AROUND, strength: 70,  ms: 1200, desc: '左右张望一下' },
  nod:     { macro: MOTION.NOD,         strength: 80,  ms: 900,  desc: '点头' },
  shake:   { macro: MOTION.TREMBLE,     strength: 60,  ms: 700,  desc: '抖一抖（否定 / 撒娇）' },
  survey:  { macro: MOTION.SURVEY,      strength: 90,  ms: 1800, desc: '环顾四周' },
  stretch: { macro: MOTION.STRETCH,     strength: 100, ms: 1500, desc: '伸懒腰' },
  happy:   { macro: MOTION.STRETCH,     strength: 100, ms: 1200, desc: '开心（伸懒腰 + 轻摆）' },
  shy:     { macro: MOTION.TREMBLE,     strength: 40,  ms: 900,  desc: '害羞（轻抖）' },
  sleep:   { macro: MOTION.CENTER,      strength: 20,  ms: 2000, desc: '趴下不动' },
  wake:    { macro: MOTION.SURVEY,      strength: 80,  ms: 1200, desc: '醒过来，看看周围' },
  think:   { macro: MOTION.TREMBLE,     strength: 30,  ms: 800,  desc: '思考（小幅晃动）' },
}

export const GESTURE_NAMES = Object.keys(GESTURES)

export function clamp(v, lo, hi) {
  const n = Number(v)
  if (!Number.isFinite(n)) return lo
  return Math.min(hi, Math.max(lo, n))
}

/** 语义 → 宏参数；不认识的语义返回 null（调用方决定报错还是回中）。 */
export function resolveGesture(name) {
  const key = String(name || '').trim().toLowerCase()
  const g = GESTURES[key]
  if (!g) return null
  return { name: key, macro: g.macro, strength: clamp(g.strength, 0, 100), ms: clamp(g.ms, 0, 65535), desc: g.desc }
}

/** 按两路角度（度）算 servo 指令；超出 ±60° / ±30° 会被夹住。 */
export function resolveLook(panDeg, tiltDeg) {
  const pan = clamp(Math.round(Number(panDeg) * 10) || 0, -SERVO_LIMIT.PAN, SERVO_LIMIT.PAN)
  const tilt = clamp(Math.round(Number(tiltDeg) * 10) || 0, -SERVO_LIMIT.TILT, SERVO_LIMIT.TILT)
  return { pan, tilt }
}

/** 被动联动映射（回复 / 收到消息 / 心情），后期接 reply / activity / mood 事件用。 */
export function reactionFor(kind, value) {
  switch (kind) {
    case 'reply': return resolveGesture(Number(value) > 0 ? 'nod' : 'look')
    case 'activity': return resolveGesture(value === 'in' ? 'look' : 'nod')
    case 'mood': {
      const v = Number(value) || 0
      if (v >= 20) return resolveGesture('happy')
      if (v <= -20) return resolveGesture('sleep')
      return null
    }
    default: return null
  }
}
