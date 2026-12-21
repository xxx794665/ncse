/**
 * 用户 AI 密钥加密工具（ADR-0005 / ADR-0015）：
 * 使用 Web Crypto AES-256-GCM 加密存 D1，主钥由 Workers secret 经 SHA-256 派生；
 * 密文格式 `v1$<12B-iv-hex>$<ciphertext-hex>`，绝不以明文出库或回传客户端。
 */

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) {
    throw new Error('无效的十六进制密文')
  }
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  }
  return out
}

async function deriveAesKey(masterSecret: string): Promise<CryptoKey> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(masterSecret))
  return crypto.subtle.importKey('raw', hash, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt'])
}

export async function encryptApiKey(plainKey: string, masterSecret: string): Promise<string> {
  const key = await deriveAesKey(masterSecret)
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const cipherBuffer = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    new TextEncoder().encode(plainKey),
  )
  return `v1$${bytesToHex(iv)}$${bytesToHex(new Uint8Array(cipherBuffer))}`
}

export async function decryptApiKey(encrypted: string, masterSecret: string): Promise<string> {
  const parts = encrypted.split('$')
  if (parts.length !== 3 || parts[0] !== 'v1') {
    throw new Error('未知的密钥密文格式')
  }
  const key = await deriveAesKey(masterSecret)
  const iv = hexToBytes(parts[1])
  const cipherBytes = hexToBytes(parts[2])
  const plainBuffer = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: iv.buffer as ArrayBuffer },
    key,
    cipherBytes.buffer as ArrayBuffer,
  )
  return new TextDecoder().decode(plainBuffer)
}

/** 掩码展示密钥（最多保留首 3 位与末 4 位，短密钥统一打码） */
export function maskApiKey(plainKey: string): string {
  const trimmed = plainKey.trim()
  if (trimmed.length <= 8) return '****'
  return `${trimmed.slice(0, 3)}****${trimmed.slice(-4)}`
}
