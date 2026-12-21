import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { eq } from 'drizzle-orm'
import type { AiSettingsDto } from '@ncse/shared'
import { createDb } from '../db'
import { aiSettings } from '../db/schema'
import { requireAuth } from '../auth/middleware'
import { decryptApiKey, encryptApiKey, maskApiKey } from '../ai/crypto'
import { validatePublicAiBaseUrl } from '../ai/client'
import type { AppEnv } from '../types'

const DEFAULT_MAX_TOKENS = 16384
const MIN_MAX_TOKENS = 256
const MAX_MAX_TOKENS = 65536

export function resolveAiMasterSecret(env: AppEnv['Bindings']): string {
  return env.AI_KEY_SECRET?.trim() || env.JWT_SECRET
}

export const settingsRoute = new Hono<AppEnv>()
settingsRoute.use(requireAuth)

settingsRoute.get('/ai', async (c) => {
  const authUser = c.get('authUser')
  const db = createDb(c.env)
  const rows = await db.select().from(aiSettings).where(eq(aiSettings.userId, authUser.id))
  const row = rows[0]
  if (row === undefined) {
    const empty: AiSettingsDto = {
      configured: false,
      baseUrl: '',
      apiKeyMasked: '',
      model: '',
      maxTokens: DEFAULT_MAX_TOKENS,
      updatedAt: null,
    }
    return c.json(empty, 200)
  }

  let masked = '****'
  try {
    const plain = await decryptApiKey(row.apiKeyEncrypted, resolveAiMasterSecret(c.env))
    masked = maskApiKey(plain)
  } catch {
    // 密钥不可解时仍回掩码占位，不阻断页面重配
  }
  const dto: AiSettingsDto = {
    configured: true,
    baseUrl: row.baseUrl,
    apiKeyMasked: masked,
    model: row.model,
    maxTokens: row.maxTokens,
    updatedAt: row.updatedAt,
  }
  return c.json(dto, 200)
})

settingsRoute.put('/ai', async (c) => {
  let rawBody: unknown
  try {
    rawBody = await c.req.json()
  } catch {
    throw new HTTPException(400, { message: '请求体必须是合法 JSON' })
  }
  if (typeof rawBody !== 'object' || rawBody === null) {
    throw new HTTPException(400, { message: '请求体须为 JSON 对象' })
  }
  const { baseUrl, apiKey, model, maxTokens } = rawBody as Record<string, unknown>
  if (typeof baseUrl !== 'string' || !baseUrl.trim()) {
    throw new HTTPException(400, { message: 'baseUrl 不能为空' })
  }
  const safeBaseUrl = validatePublicAiBaseUrl(baseUrl)

  if (typeof model !== 'string' || !model.trim()) {
    throw new HTTPException(400, { message: 'model 不能为空' })
  }
  const safeModel = model.trim()

  let safeMaxTokens = DEFAULT_MAX_TOKENS
  if (maxTokens !== undefined) {
    if (
      typeof maxTokens !== 'number' ||
      !Number.isSafeInteger(maxTokens) ||
      maxTokens < MIN_MAX_TOKENS ||
      maxTokens > MAX_MAX_TOKENS
    ) {
      throw new HTTPException(400, {
        message: `maxTokens 必须是 ${MIN_MAX_TOKENS} 到 ${MAX_MAX_TOKENS} 之间的整数`,
      })
    }
    safeMaxTokens = maxTokens
  }

  const authUser = c.get('authUser')
  const db = createDb(c.env)
  const existing = (await db.select().from(aiSettings).where(eq(aiSettings.userId, authUser.id)))[0]

  const masterSecret = resolveAiMasterSecret(c.env)
  const trimmedKey = typeof apiKey === 'string' ? apiKey.trim() : ''
  let apiKeyEncrypted: string
  let apiKeyMasked: string

  if (trimmedKey.length > 0) {
    apiKeyEncrypted = await encryptApiKey(trimmedKey, masterSecret)
    apiKeyMasked = maskApiKey(trimmedKey)
  } else if (existing !== undefined) {
    apiKeyEncrypted = existing.apiKeyEncrypted
    try {
      apiKeyMasked = maskApiKey(await decryptApiKey(existing.apiKeyEncrypted, masterSecret))
    } catch {
      apiKeyMasked = '****'
    }
  } else {
    throw new HTTPException(400, { message: '首次配置 AI 设置时必须填写 API Key' })
  }

  const now = new Date().toISOString()
  await db
    .insert(aiSettings)
    .values({
      userId: authUser.id,
      baseUrl: safeBaseUrl,
      apiKeyEncrypted,
      model: safeModel,
      maxTokens: safeMaxTokens,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: aiSettings.userId,
      set: {
        baseUrl: safeBaseUrl,
        apiKeyEncrypted,
        model: safeModel,
        maxTokens: safeMaxTokens,
        updatedAt: now,
      },
    })

  const dto: AiSettingsDto = {
    configured: true,
    baseUrl: safeBaseUrl,
    apiKeyMasked,
    model: safeModel,
    maxTokens: safeMaxTokens,
    updatedAt: now,
  }
  return c.json(dto, 200)
})
