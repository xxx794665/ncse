#!/usr/bin/env node
/**
 * Google Drive 云文档 → ncse 每日时政自动入库桥接脚本（GitHub Actions 定时调用 + 本地调试，ADR-0015）。
 * 零外部依赖：纯 Node 22 原生 fetch + node:crypto。
 *
 * 用法：
 *   node tools/importer/scripts/sync-gdrive-brief.mjs [--dry-run] [--lookback-days 3] [--local-file <path>] [--self-test]
 *
 * 环境变量（配置于 GitHub Actions Secrets 或本地环境）：
 * - GOOGLE_SERVICE_ACCOUNT_JSON：Google Service Account JSON（将 Drive 时政文件夹共享给其 client_email 只读即可）
 *   或使用 OAuth Refresh Token 三元组：GOOGLE_CLIENT_ID + GOOGLE_CLIENT_SECRET + GOOGLE_OAUTH_REFRESH_TOKEN
 * - GDRIVE_BRIEF_FOLDER_ID：可选；存放 Gemini Agent 每日导出文档的 Google Drive 文件夹 ID。
 *   若留空，将自动按文件名包含 GDRIVE_NAME_PREFIX（默认 ncse-daily-brief）检索近期文档。
 * - NCSE_API_BASE_URL：线上 API 地址（默认 https://ncse-api.249939260.workers.dev）
 * - INGEST_TOKEN：与 Workers secret 一致的入库令牌
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { postIngest, validateBriefPayload } from './ingest-http.mjs'

const DEFAULT_API_BASE_URL = 'https://ncse-api.249939260.workers.dev'

function base64Url(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
}

async function getAccessToken() {
  const saJson = process.env.GOOGLE_SERVICE_ACCOUNT_JSON?.trim()
  if (saJson) {
    const sa = JSON.parse(saJson)
    const now = Math.floor(Date.now() / 1000)
    const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
    const claim = base64Url(
      JSON.stringify({
        iss: sa.client_email,
        scope: 'https://www.googleapis.com/auth/drive.readonly',
        aud: 'https://oauth2.googleapis.com/token',
        exp: now + 3600,
        iat: now,
      }),
    )
    const unsigned = `${header}.${claim}`
    const signer = crypto.createSign('RSA-SHA256')
    signer.update(unsigned)
    const signature = signer
      .sign(sa.private_key, 'base64')
      .replace(/=/g, '')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: `${unsigned}.${signature}`,
      }),
    })
    const data = await res.json()
    if (!res.ok || !data.access_token) {
      throw new Error(`Service Account 换取 token 失败：${JSON.stringify(data)}`)
    }
    return { token: data.access_token, authMode: 'service_account' }
  }

  const clientId = process.env.GOOGLE_CLIENT_ID?.trim()
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim()
  const refreshToken = process.env.GOOGLE_OAUTH_REFRESH_TOKEN?.trim()
  if (clientId && clientSecret && refreshToken) {
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
      }),
    })
    const data = await res.json()
    if (!res.ok || !data.access_token) {
      throw new Error(`OAuth Refresh Token 换取失败：${JSON.stringify(data)}`)
    }
    return { token: data.access_token, authMode: 'oauth_refresh' }
  }

  return null
}

/** 清理零宽字符与 BOM；仅当原样解析失败时才尝试修复 Google Docs 弯引号 */
function stripInvisible(raw) {
  return raw.replace(/^\uFEFF/, '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim()
}

/** 从 Google Docs 导出的纯文本/Markdown 中提取标准 JSON 块（兼容多代码块与裸 JSON） */
export function extractBriefJsonFromText(text) {
  const cleaned = stripInvisible(text)
  const candidates = []

  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi
  let match = fenceRe.exec(cleaned)
  while (match !== null) {
    candidates.push(match[1])
    match = fenceRe.exec(cleaned)
  }
  candidates.push(cleaned)

  let lastError = new Error('文档中未找到合法 JSON 对象')
  for (const rawCandidate of candidates) {
    const base = stripInvisible(rawCandidate)
    for (const attempt of [base, base.replace(/[\u201C\u201D]/g, '"')]) {
      const start = attempt.indexOf('{')
      const end = attempt.lastIndexOf('}')
      if (start === -1 || end <= start) continue
      try {
        const parsed = JSON.parse(attempt.slice(start, end + 1))
        return validateBriefPayload(parsed)
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err))
      }
    }
  }
  throw lastError
}

async function listRecentFiles(accessToken, { folderId, namePrefix, lookbackDays }) {
  const sinceIso = new Date(Date.now() - lookbackDays * 86400 * 1000).toISOString()
  const parts = ['trashed = false', `modifiedTime >= '${sinceIso}'`]
  if (folderId) {
    parts.push(`'${folderId}' in parents`)
  } else {
    const safePrefix = namePrefix.replace(/'/g, "\\'")
    parts.push(`name contains '${safePrefix}'`)
  }
  const q = parts.join(' and ')
  const url = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name,mimeType,modifiedTime)&orderBy=modifiedTime desc&pageSize=15`
  const res = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` } })
  const data = await res.json()
  if (!res.ok) throw new Error(`列出 Drive 文件失败：${JSON.stringify(data)}`)
  return data.files ?? []
}

async function readDriveFileText(accessToken, file) {
  const isGoogleDoc = file.mimeType === 'application/vnd.google-apps.document'
  const url = isGoogleDoc
    ? `https://www.googleapis.com/drive/v3/files/${file.id}/export?mimeType=text/plain`
    : `https://www.googleapis.com/drive/v3/files/${file.id}?alt=media`
  const res = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` } })
  if (!res.ok) {
    throw new Error(`读取文件 ${file.name} 失败（HTTP ${res.status}）`)
  }
  return res.text()
}

function runSelfTest() {
  const sample = `Gemini 定时简报自动输出：\n\`\`\`json\n{"items":[{"briefDate":"2026-12-21","scope":"hebei","sourceKey":"2026-12-21:hebei:self-test","title":"自检条目","sourceName":"自检源","summary":"自检摘要","shenlunAngles":[{"theme":"自检主题","questionTypes":["归纳概括"],"angle":"自检角度"}]}]}\n\`\`\``
  const parsed = extractBriefJsonFromText(sample)
  if (parsed.items.length !== 1 || parsed.items[0].scope !== 'hebei') {
    throw new Error('自检解析结果不匹配')
  }
  console.log('✓ sync-gdrive-brief.mjs 解析器自检通过（支持 Markdown 代码块与 Google Docs 导出文本）')
}

async function checkApiHealth(apiUrl) {
  const healthUrl = `${apiUrl.replace(/\/+$/, '')}/healthz`
  const res = await fetch(healthUrl)
  if (!res.ok) {
    throw new Error(`API 健康检查失败（HTTP ${res.status}）：${healthUrl}`)
  }
  const data = await res.json()
  console.log(`✓ API 健康检查通过：${healthUrl} -> status=${data.status}, service=${data.service}`)
}

async function main() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      'dry-run': { type: 'boolean', default: false },
      'self-test': { type: 'boolean', default: false },
      'local-file': { type: 'string' },
      'lookback-days': { type: 'string' },
    },
  })

  if (values['self-test']) {
    runSelfTest()
  }

  const dryRun = values['dry-run'] || process.env.DRY_RUN === 'true'
  const apiUrl = process.env.NCSE_API_BASE_URL?.trim() || DEFAULT_API_BASE_URL
  const ingestToken = process.env.INGEST_TOKEN?.trim()

  if (values['local-file']) {
    const raw = fs.readFileSync(path.resolve(values['local-file']), 'utf8')
    const payload = extractBriefJsonFromText(raw)
    console.log(`本地文件解析成功：${payload.items.length} 条时政（dryRun=${dryRun}）`)
    if (!dryRun) {
      if (!ingestToken) throw new Error('非 dry-run 模式缺少 INGEST_TOKEN')
      const res = await postIngest(apiUrl, ingestToken, '/api/ingest/daily-briefs', payload)
      console.log(`已推送至 ${apiUrl}：${JSON.stringify(res)}`)
    }
    return
  }

  await checkApiHealth(apiUrl)

  const folderId = process.env.GDRIVE_BRIEF_FOLDER_ID?.trim() || ''
  const namePrefix = process.env.GDRIVE_NAME_PREFIX?.trim() || 'ncse-daily-brief'
  const lookbackDays = Number(values['lookback-days'] || process.env.LOOKBACK_DAYS || 3)

  console.log(
    `环境检查：API=${apiUrl} | INGEST_TOKEN=${ingestToken ? '已配置' : '未配置'} | DriveFolder=${folderId || `按前缀(${namePrefix})`} | dryRun=${dryRun}`,
  )

  const auth = await getAccessToken()
  if (!auth) {
    console.log(
      '提示：尚未配置 Google Drive 凭证（GOOGLE_SERVICE_ACCOUNT_JSON 或 GOOGLE_OAUTH_REFRESH_TOKEN 三元组），本次跳过 Drive 拉取并正常退出。',
    )
    return
  }
  if (!dryRun && !ingestToken) {
    console.log('提示：缺少 INGEST_TOKEN，无法写入线上 API，跳过本次同步。')
    return
  }

  console.log(`✓ Google Drive 鉴权成功（模式：${auth.authMode}）`)
  const files = await listRecentFiles(auth.token, { folderId, namePrefix, lookbackDays })
  console.log(`在 Google Drive 中找到 ${files.length} 个近 ${lookbackDays} 天内的候选文档`)
  let totalUpserted = 0

  for (const file of files) {
    try {
      const text = await readDriveFileText(auth.token, file)
      const payload = extractBriefJsonFromText(text)
      if (dryRun) {
        console.log(`[dry-run] 解析成功：${file.name}（${payload.items.length} 条，日期 ${payload.items[0]?.briefDate}）`)
        totalUpserted += payload.items.length
      } else {
        const res = await postIngest(apiUrl, ingestToken, '/api/ingest/daily-briefs', payload)
        totalUpserted += res.upserted ?? 0
        console.log(`✓ 已同步 ${file.name} → 入库 ${res.upserted} 条`)
      }
    } catch (err) {
      console.warn(`跳过文件 ${file.name}：${err instanceof Error ? err.message : String(err)}`)
    }
  }
  console.log(`同步完成，本次共${dryRun ? '演练解析' : '入库/更新'} ${totalUpserted} 条每日时政`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
}
