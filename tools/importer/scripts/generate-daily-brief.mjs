#!/usr/bin/env node
/**
 * Gemini API（Google Search Grounding）→ ncse 每日时政自动生成与入库脚本（ADR-0015）。
 * 零外部依赖：纯 Node 22 原生 fetch，复用 sync-gdrive-brief.mjs 解析器与 ingest-http.mjs 推送逻辑。
 *
 * 用法：
 *   node tools/importer/scripts/generate-daily-brief.mjs [--dry-run] [--self-test] [--date YYYY-MM-DD] [--model gemini-4-neon]
 *
 * 环境变量：
 * - GEMINI_API_KEY：必填（Google AI Studio API Key）
 * - GEMINI_MODEL：可选，默认 gemini-4-neon
 * - BRIEF_DATE：可选，YYYY-MM-DD，默认按北京时间（Asia/Shanghai）当天
 * - NCSE_API_BASE_URL：线上 API 地址（默认 https://ncse-api.249939260.workers.dev）
 * - INGEST_TOKEN：非 dry-run 必填，与 Workers secret 一致的入库令牌
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { postIngest } from './ingest-http.mjs'
import { extractBriefJsonFromText } from './sync-gdrive-brief.mjs'

const DEFAULT_API_BASE_URL = 'https://ncse-api.249939260.workers.dev'
const DEFAULT_MODEL = 'gemini-4-neon'
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

export function getBeijingDate(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now)
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]))
  return `${map.year}-${map.month}-${map.day}`
}

export function buildBriefPrompt(briefDate) {
  return `你是中国公务员考试（国考及河北省省考申论）每日时政采编专家。
请使用 Google 搜索检索北京时间 ${briefDate} 及此前 24–36 小时内国内及河北省权威官方信源发布的最新重要时政与政策文件，绝不编造新闻、数据或链接。

检索与筛选范围：
1. 国内（scope: "national"，精选 3–5 条）：新华社、人民网、中国政府网、求是及国家部委发布的国务院会议、政策文件、新质生产力、科技创新、营商环境、乡村振兴、基层治理、生态文明、就业与民生保障等重要内容。
2. 河北省（scope: "hebei"，精选 3–5 条）：河北省人民政府网、河北日报、河北新闻网发布的省委省政府最新会议、政策文件、产业集群、营商环境、民生工程，以及京津冀协同发展、雄安新区建设、港产城融合等河北联考高频母题。
3. 严格剔除：娱乐八卦、体育赛事、偶发交通事故、无政策含义的地方琐事。

输出要求：
- 总计精选 6–10 条，仅输出一个合法 JSON 对象（不要输出 JSON 以外的解释文字），结构严格如下：
\`\`\`json
{
  "items": [
    {
      "briefDate": "${briefDate}",
      "scope": "national 或 hebei",
      "sourceKey": "${briefDate}:national:english-short-slug",
      "title": "准确客观的新闻或政策标题",
      "sourceName": "权威信源名称（如：新华社、河北省人民政府网、河北日报）",
      "sourceUrl": "核实后的真实 https 原文链接，无法核实时填 null",
      "summary": "120–220字核心内容、关键数据与政策抓手",
      "shenlunAngles": [
        {
          "theme": "高频申论母题（如：新质生产力、京津冀协同、基层治理、优化营商环境）",
          "questionTypes": ["归纳概括", "对策建议", "文章写作"],
          "angle": "80–150字可直接化用的申论论证切入点或对策思路",
          "quote": "一句可直接背诵化用的规范表述或金句"
        }
      ],
      "tags": ["关键词1", "关键词2", "关键词3"]
    }
  ]
}
\`\`\`
注意：
- 每条 briefDate 必须严格为 "${briefDate}"；
- sourceKey 必须唯一，格式为 "${briefDate}:{scope}:{英文短slug}"；
- 每条至少包含 1 个 shenlunAngles 对象；
- 确保 JSON 语法完全合法，字符串内的双引号正确转义。`
}

/** 仅拼接非 thinking 的正文 parts，避免思考模型把中间推理混入 JSON 提取 */
export function extractGeminiResponseText(data) {
  const parts = data?.candidates?.[0]?.content?.parts
  if (!Array.isArray(parts) || parts.length === 0) {
    const reason = data?.candidates?.[0]?.finishReason || data?.promptFeedback?.blockReason || '未知原因'
    throw new Error(`Gemini 未返回有效内容（${reason}）`)
  }
  const text = parts
    .filter((p) => !p?.thought && typeof p?.text === 'string')
    .map((p) => p.text)
    .join('\n')
    .trim()
  if (!text) throw new Error('Gemini 响应仅包含空文本或思考内容')
  return text
}

function normalizePayload(payload, briefDate) {
  const seenKeys = new Set()
  const items = payload.items.map((item, idx) => {
    const rawUrl = typeof item.sourceUrl === 'string' ? item.sourceUrl.trim() : ''
    const sourceUrl = /^https?:\/\//i.test(rawUrl) ? rawUrl : null
    let sourceKey = String(item.sourceKey).trim()
    if (seenKeys.has(sourceKey)) sourceKey = `${sourceKey}-${idx + 1}`
    seenKeys.add(sourceKey)
    return {
      ...item,
      briefDate: DATE_RE.test(item.briefDate ?? '') ? item.briefDate : briefDate,
      sourceKey,
      sourceUrl,
      tags: Array.isArray(item.tags) ? item.tags.filter(Boolean).map(String) : [],
    }
  })
  return { items }
}

async function generateBriefViaGemini({ apiKey, model, briefDate }) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`
  const body = {
    contents: [{ role: 'user', parts: [{ text: buildBriefPrompt(briefDate) }] }],
    // 不传 responseMimeType：部分模型与 google_search grounding 混用会报 400；不固定低 temperature 以免影响思考模型发挥
    tools: [{ google_search: {} }],
  }

  let lastErr
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify(body),
      })
      const raw = await res.text()
      if (!res.ok) {
        const retryable = res.status === 429 || res.status >= 500
        const err = new Error(`Gemini API HTTP ${res.status}: ${raw.slice(0, 400)}`)
        if (retryable && attempt < 2) {
          lastErr = err
          await new Promise((r) => setTimeout(r, 3000))
          continue
        }
        throw err
      }
      const data = JSON.parse(raw)
      const text = extractGeminiResponseText(data)
      const payload = normalizePayload(extractBriefJsonFromText(text), briefDate)
      return {
        payload,
        usage: data.usageMetadata ?? null,
        searchQueries: data.candidates?.[0]?.groundingMetadata?.webSearchQueries ?? [],
      }
    } catch (err) {
      lastErr = err instanceof Error ? err : new Error(String(err))
      if (attempt < 2) {
        console.warn(`第 ${attempt} 次调用/解析失败，重试中：${lastErr.message}`)
        await new Promise((r) => setTimeout(r, 2000))
      }
    }
  }
  throw lastErr
}

async function checkApiHealth(apiUrl) {
  const healthUrl = `${apiUrl.replace(/\/+$/, '')}/healthz`
  const res = await fetch(healthUrl)
  if (!res.ok) throw new Error(`API 健康检查失败（HTTP ${res.status}）：${healthUrl}`)
  const data = await res.json()
  console.log(`✓ API 健康检查通过：${healthUrl} -> status=${data.status}, service=${data.service}`)
}

function runSelfTest() {
  assert.equal(getBeijingDate(new Date('2026-12-21T16:30:00Z')), '2026-12-22')
  const mockResp = {
    candidates: [
      {
        content: {
          parts: [
            { thought: true, text: '先搜索今天的新闻 {invalid' },
            {
              text: '```json\n{"items":[{"briefDate":"2026-12-22","scope":"hebei","sourceKey":"2026-12-22:hebei:test","title":"测试标题","sourceName":"河北日报","sourceUrl":"not-a-url","summary":"测试摘要","shenlunAngles":[{"theme":"京津冀协同","questionTypes":["对策建议"],"angle":"测试角度","quote":"测试金句"}]}]}\n```',
            },
          ],
        },
      },
    ],
  }
  const parsed = normalizePayload(extractBriefJsonFromText(extractGeminiResponseText(mockResp)), '2026-12-22')
  assert.equal(parsed.items.length, 1)
  assert.equal(parsed.items[0].sourceUrl, null)
  console.log('✓ generate-daily-brief.mjs 自检通过（北京时间换算、thinking 过滤与 JSON 规范化）')
}

async function main() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      'dry-run': { type: 'boolean', default: false },
      'self-test': { type: 'boolean', default: false },
      date: { type: 'string' },
      model: { type: 'string' },
    },
  })

  if (values['self-test']) runSelfTest()

  const dryRun = values['dry-run'] || process.env.DRY_RUN === 'true'
  const apiUrl = process.env.NCSE_API_BASE_URL?.trim() || DEFAULT_API_BASE_URL
  const ingestToken = process.env.INGEST_TOKEN?.trim()
  const apiKey = process.env.GEMINI_API_KEY?.trim()
  const model = values.model?.trim() || process.env.GEMINI_MODEL?.trim() || DEFAULT_MODEL
  const briefDate = values.date?.trim() || process.env.BRIEF_DATE?.trim() || getBeijingDate()

  if (!DATE_RE.test(briefDate)) {
    throw new Error(`BRIEF_DATE 格式不合法（应为 YYYY-MM-DD）：${briefDate}`)
  }

  console.log(
    `环境检查：Date=${briefDate} | Model=${model} | API=${apiUrl} | GEMINI_API_KEY=${apiKey ? '已配置' : '未配置'} | INGEST_TOKEN=${ingestToken ? '已配置' : '未配置'} | dryRun=${dryRun}`,
  )

  if (!apiKey) {
    throw new Error('缺少 GEMINI_API_KEY：请配置 GitHub Secret GEMINI_API_KEY（或运行 setup-brief-sync.mjs set-gemini-key）')
  }
  if (!dryRun && !ingestToken) {
    throw new Error('非 dry-run 模式缺少 INGEST_TOKEN')
  }

  await checkApiHealth(apiUrl)

  console.log(`正在调用 Gemini API（${model} + google_search）采集 ${briefDate} 每日时政...`)
  const { payload, usage, searchQueries } = await generateBriefViaGemini({ apiKey, model, briefDate })
  const nationalCount = payload.items.filter((i) => i.scope === 'national').length
  const hebeiCount = payload.items.filter((i) => i.scope === 'hebei').length
  console.log(
    `✓ 生成完成：共 ${payload.items.length} 条（国内 ${nationalCount} / 河北 ${hebeiCount}）` +
      ` | 搜索查询 ${searchQueries.length} 次` +
      (usage ? ` | tokens: in=${usage.promptTokenCount ?? '?'} out=${usage.candidatesTokenCount ?? '?'} total=${usage.totalTokenCount ?? '?'}` : ''),
  )

  if (dryRun) {
    for (const item of payload.items) {
      console.log(`  - [${item.scope}] ${item.title} (${item.sourceName})`)
    }
    console.log('[dry-run] 仅演练校验，未写入数据库')
    return
  }

  const res = await postIngest(apiUrl, ingestToken, '/api/ingest/daily-briefs', payload)
  console.log(`✓ 已入库 ${apiUrl} → upserted=${res.upserted ?? payload.items.length}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
}
