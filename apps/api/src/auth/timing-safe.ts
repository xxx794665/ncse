/** 常量时间字符串比对：避免邀请码、入库令牌等秘密比较产生时序侧信道 */
export function timingSafeEqualStrings(left: string, right: string): boolean {
  const encoder = new TextEncoder()
  const leftBytes = encoder.encode(left)
  const rightBytes = encoder.encode(right)
  const maxLen = Math.max(leftBytes.length, rightBytes.length)
  let diff = leftBytes.length ^ rightBytes.length
  for (let i = 0; i < maxLen; i += 1) {
    diff |= (leftBytes[i] ?? 0) ^ (rightBytes[i] ?? 0)
  }
  return diff === 0
}
