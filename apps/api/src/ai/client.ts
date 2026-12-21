import { HTTPException } from 'hono/http-exception'

/**
 * 服务端公网 URL 安全校验（CLAUDE.md 硬性安全约束）：
 * 仅允许公网 http/https，拒绝 localhost、环回、私有与保留地址（含 IPv4/IPv6）。
 */
function isPrivateOrReservedIpv4(host: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (!match) return false
  const [a, b, c, d] = match.slice(1).map((part) => Number(part))
  if ([a, b, c, d].some((n) => n < 0 || n > 255)) return true
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a >= 224) return true
  return false
}

export function validatePublicAiBaseUrl(rawUrl: string): string {
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    throw new HTTPException(400, { message: 'AI 接口地址不是合法 URL' })
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new HTTPException(400, { message: 'AI 接口地址仅支持 http 或 https 协议' })
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (
    host === '' ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === '::1' ||
    host === '::' ||
    host.startsWith('fe80:') ||
    host.startsWith('fc') ||
    host.startsWith('fd') ||
    host.startsWith('::ffff:') ||
    isPrivateOrReservedIpv4(host)
  ) {
    throw new HTTPException(400, { message: 'AI 接口地址必须为公网域名或公网 IP，禁止访问内网地址' })
  }
  return parsed.toString().replace(/\/+$/, '')
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export interface OpenAiCallConfig {
  baseUrl: string
  apiKey: string
  model: string
  maxTokens: number
}

interface OpenAiChatResponse {
  choices?: Array<{ message?: { content?: string } }>
  error?: { message?: string }
}

/** 服务端代发 OpenAI 兼容 /chat/completions 请求（内置公网校验与 60s 超时） */
export async function callOpenAiChat(
  config: OpenAiCallConfig,
  messages: ChatMessage[],
  temperature = 0.3,
): Promise<string> {
  const safeBase = validatePublicAiBaseUrl(config.baseUrl)
  const endpoint = safeBase.endsWith('/chat/completions') ? safeBase : `${safeBase}/chat/completions`

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 60_000)
  let response: Response
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify({
        model: config.model,
        messages,
        max_tokens: config.maxTokens,
        temperature,
      }),
      signal: controller.signal,
    })
  } catch {
    throw new HTTPException(502, { message: 'AI 服务请求失败或超时，请检查接口地址与网络' })
  } finally {
    clearTimeout(timer)
  }

  let data: OpenAiChatResponse
  try {
    data = (await response.json()) as OpenAiChatResponse
  } catch {
    throw new HTTPException(502, { message: `AI 服务返回了非 JSON 响应（HTTP ${response.status}）` })
  }
  if (!response.ok) {
    const upstreamMsg = data.error?.message ? `：${data.error.message}` : ''
    throw new HTTPException(502, { message: `AI 服务调用失败（HTTP ${response.status}）${upstreamMsg}` })
  }
  const content = data.choices?.[0]?.message?.content?.trim()
  if (!content) {
    throw new HTTPException(502, { message: 'AI 服务返回内容为空，请稍后重试' })
  }
  return content
}
