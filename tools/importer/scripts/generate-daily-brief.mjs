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

export function buildBriefPrompt(briefDate, recentBriefs = []) {
  const dedupeBlock =
    recentBriefs.length > 0
      ? `\n\n近 7 天已收录时政清单（严禁重复收录同一事件或仅换标题/换信源复述，请跳过并挑选全新事件）：\n` +
        recentBriefs.slice(0, 50).map((b) => `- [${b.briefDate}] ${b.title}`).join('\n')
      : ''

  return `你是中国公务员考试（国考及河北省省考申论）每日时政采编专家。
请使用 Google 搜索检索北京时间 ${briefDate} 及此前 24–36 小时内国内、河北省、国际及 AI 前沿领域权威信源发布的最新重要时政、政策与科技动态，绝不编造新闻、数据或链接。${dedupeBlock}

检索与筛选范围（共四个板块）：
1. 国内（scope: "national"，精选 3–4 条）：新华社、人民网、中国政府网、求是及国家部委发布的国务院会议、政策文件、新质生产力、科技创新、营商环境、乡村振兴、基层治理、生态文明、就业与民生保障等重要内容。
2. 河北省（scope: "hebei"，精选 3–4 条）：河北省人民政府网、河北日报、河北新闻网发布的省委省政府最新会议、政策文件、产业集群、营商环境、民生工程，以及京津冀协同发展、雄安新区建设、港产城融合等河北联考高频母题。
3. 国际（scope: "international"，精选 3–4 条）：新华社国际、央视新闻、路透社、彭博社、联合国及重要国际组织发布的重大国际政治外交、大国关系、全球经贸、多边峰会与全球治理动态（提炼高水平对外开放、人类命运共同体、全球产业链等申论视角）。
4. AI 前沿（scope: "ai"，精选 3–4 条）：国内外权威科技媒体与头部机构（新华社科技、工信部、OpenAI/Google/Anthropic/DeepSeek 等官方动态）发布的重大大模型/算力芯片/具身智能/AI 应用突破、AI 安全治理与“人工智能+”产业落地（提炼新质生产力、科技自立自强、数字治理与伦理规范等申论视角）。
5. 严格剔除：娱乐八卦、体育赛事、偶发交通事故、营销软文与无政策/行业含义的琐事。

输出要求：
- 总计精选 12–16 条，仅输出一个合法 JSON 对象（不要输出 JSON 以外的解释文字），结构严格如下：
\`\`\`json
{
  "items": [
    {
      "briefDate": "${briefDate}",
      "scope": "national | hebei | international | ai",
      "sourceKey": "${briefDate}:national:english-short-slug",
      "title": "准确客观的新闻或政策标题",
      "sourceName": "唯一一个最权威的大媒体或官方主信源名称（多信源报道时优先选新华社、人民网、中国政府网、央视网、河北日报、河北省人民政府网、路透社、彭博社、OpenAI/Anthropic官方等，不要拼接多个媒体名）",
      "sourceUrl": "必须填写该权威大媒体对应的真实 https 原文报道链接（从 Google 搜索结果中直接选取；多源时优先官媒/大媒体链接；仅当搜索结果确实无任何链接时填 null）",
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

function normalizeUrl(url) {
  if (typeof url !== 'string') return ''
  const s = url.trim()
  if (!/^https?:\/\//i.test(s)) return ''
  try {
    const u = new URL(s)
    return `${u.origin}${u.pathname.replace(/\/+$/, '')}`.toLowerCase()
  } catch {
    return s.toLowerCase()
  }
}

function normalizeTitle(title) {
  return String(title || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '')
}

function toBigrams(str) {
  const set = new Set()
  for (let i = 0; i < str.length - 1; i++) set.add(str.slice(i, i + 2))
  return set
}

function isDuplicateTitle(a, b) {
  const na = normalizeTitle(a)
  const nb = normalizeTitle(b)
  if (!na || !nb) return false
  if (na === nb) return true
  const shorter = na.length <= nb.length ? na : nb
  const longer = na.length <= nb.length ? nb : na
  if (shorter.length >= 8 && longer.includes(shorter)) return true
  const ba = toBigrams(na)
  const bb = toBigrams(nb)
  const minSize = Math.min(ba.size, bb.size)
  if (minSize < 4) return false
  let overlap = 0
  for (const g of ba) if (bb.has(g)) overlap++
  return overlap / minSize >= 0.55
}

/** 按归一化 URL 与中文标题 bigram 重合度，过滤与近期已入库或同批重复的事件 */
export function dedupeBriefItems(items, recentBriefs = []) {
  const seen = recentBriefs.map((b) => ({
    briefDate: b.briefDate,
    title: b.title,
    url: normalizeUrl(b.sourceUrl),
  }))
  const kept = []
  const skipped = []
  for (const item of items) {
    const itemUrl = normalizeUrl(item.sourceUrl)
    const hit = seen.find((prev) => (itemUrl && prev.url && itemUrl === prev.url) || isDuplicateTitle(item.title, prev.title))
    if (hit) {
      skipped.push({ item, matched: hit })
    } else {
      kept.push(item)
      seen.push({ briefDate: item.briefDate, title: item.title, url: itemUrl })
    }
  }
  return { kept, skipped }
}

async function fetchRecentBriefs(apiUrl, ingestToken, days = 7) {
  if (!ingestToken) return []
  const url = `${apiUrl.replace(/\/+$/, '')}/api/ingest/daily-briefs/recent?days=${days}`
  try {
    const res = await fetch(url, { headers: { 'X-Ingest-Token': ingestToken } })
    if (!res.ok) {
      console.warn(`提示：拉取近 ${days} 天已收录列表失败（HTTP ${res.status}），本次跳过跨天去重`)
      return []
    }
    const data = await res.json()
    return Array.isArray(data.items) ? data.items : []
  } catch (err) {
    console.warn(`提示：拉取近 ${days} 天已收录列表异常，跳过跨天去重：${err instanceof Error ? err.message : String(err)}`)
    return []
  }
}

const TIER1_MEDIA_DOMAINS = [
  'gov.cn',
  'news.cn',
  'xinhuanet.com',
  'people.com.cn',
  'peopleapp.com',
  'cctv.com',
  'qstheory.cn',
  'gmw.cn',
  'hebei.gov.cn',
  'xiongan.gov.cn',
  'hebnews.cn',
  'hebei.com.cn',
  'un.org',
  'worldbank.org',
  'openai.com',
  'anthropic.com',
  'blog.google',
  'deepmind.google',
  'deepseek.com',
]

const TIER2_MEDIA_DOMAINS = [
  'reuters.com',
  'bloomberg.com',
  'apnews.com',
  'ft.com',
  'bbc.com',
  'chinadaily.com.cn',
  'cnr.cn',
  'chinanews.com.cn',
  'stdaily.com',
  'thepaper.cn',
  'caixin.com',
  'yicai.com',
  'stcn.com',
  'cls.cn',
  'nbd.com.cn',
  'zaobao.com',
]

function scoreAuthorityHost(hostOrLabel) {
  const s = String(hostOrLabel || '').toLowerCase()
  if (!s) return 0
  if (TIER1_MEDIA_DOMAINS.some((d) => s === d || s.endsWith(`.${d}`) || s.includes(d))) return 30
  if (TIER2_MEDIA_DOMAINS.some((d) => s === d || s.endsWith(`.${d}`) || s.includes(d))) return 20
  return 0
}

function getHostname(url) {
  try {
    return new URL(url).hostname.toLowerCase()
  } catch {
    return ''
  }
}

async function resolveRedirectUrl(uri) {
  if (!uri || !uri.includes('grounding-api-redirect')) return uri
  try {
    const res = await fetch(uri, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(4000) })
    res.body?.cancel?.().catch(() => {})
    const loc = res.headers.get('location')
    if (loc && /^https?:\/\//i.test(loc)) return loc
  } catch {
    // 解析超时或被目标站拦截时保留原始 grounding redirect 链接
  }
  return uri
}

async function extractGroundingSources(data) {
  const chunks = data?.candidates?.[0]?.groundingMetadata?.groundingChunks
  if (!Array.isArray(chunks) || chunks.length === 0) return []
  const rawList = chunks
    .map((c) => ({ uri: c?.web?.uri?.trim() || '', title: c?.web?.title?.trim() || '' }))
    .filter((c) => /^https?:\/\//i.test(c.uri))
  const resolved = await Promise.all(
    rawList.map(async (c) => {
      const url = await resolveRedirectUrl(c.uri)
      const host = getHostname(url)
      return {
        url,
        title: c.title,
        authority: Math.max(scoreAuthorityHost(host), scoreAuthorityHost(c.title)),
      }
    }),
  )
  return resolved
}

function bigramOverlapScore(a, b) {
  const na = normalizeTitle(a)
  const nb = normalizeTitle(b)
  if (!na || !nb) return 0
  const ba = toBigrams(na)
  const bb = toBigrams(nb)
  const minSize = Math.min(ba.size, bb.size)
  if (minSize < 2) return 0
  let hit = 0
  for (const g of ba) if (bb.has(g)) hit++
  return hit / minSize
}

/** 优先为缺链接或非权威小站链接的条目匹配回填 grounding 中的大媒体原文链接 */
export function enrichSourceUrls(items, groundingSources = []) {
  if (groundingSources.length === 0) return items
  return items.map((item) => {
    const currentAuth = item.sourceUrl ? scoreAuthorityHost(getHostname(item.sourceUrl)) : 0
    if (item.sourceUrl && currentAuth >= 20) return item

    let best = null
    let bestScore = 0
    for (const src of groundingSources) {
      const titleSim = bigramOverlapScore(item.title, src.title)
      const sourceMatch = item.sourceName && src.title && normalizeTitle(src.title).includes(normalizeTitle(item.sourceName)) ? 0.35 : 0
      const relevance = Math.max(titleSim, sourceMatch)
      if (relevance < 0.25) continue
      const score = relevance * 100 + src.authority
      if (score > bestScore) {
        bestScore = score
        best = src
      }
    }

    if (best && (!item.sourceUrl || best.authority > currentAuth)) {
      return { ...item, sourceUrl: best.url }
    }
    return item
  })
}

async function generateBriefViaGemini({ apiKey, model, briefDate, recentBriefs = [] }) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`
  const body = {
    contents: [{ role: 'user', parts: [{ text: buildBriefPrompt(briefDate, recentBriefs) }] }],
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
      const groundingSources = await extractGroundingSources(data)
      const normalized = normalizePayload(extractBriefJsonFromText(text), briefDate)
      // 先把模型直接填入的 grounding-api-redirect 链接解包为大媒体直链，再按大媒体权威度优选回填
      const unwrappedItems = await Promise.all(
        normalized.items.map(async (item) =>
          item.sourceUrl ? { ...item, sourceUrl: await resolveRedirectUrl(item.sourceUrl) } : item,
        ),
      )
      const payload = { items: enrichSourceUrls(unwrappedItems, groundingSources) }
      return {
        payload,
        usage: data.usageMetadata ?? null,
        searchQueries: data.candidates?.[0]?.groundingMetadata?.webSearchQueries ?? [],
        groundingCount: groundingSources.length,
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

export function resolveTaskMeta(env = process.env, overrides = {}) {
  if (overrides.taskSource || env.TASK_SOURCE) {
    return {
      taskSource: (overrides.taskSource || env.TASK_SOURCE).trim(),
      taskId: (overrides.taskId || env.TASK_ID || '').trim() || null,
      taskUrl: (overrides.taskUrl || env.TASK_URL || '').trim() || null,
    }
  }
  if (env.GITHUB_ACTIONS === 'true') {
    const taskSource = env.GITHUB_EVENT_NAME === 'schedule' ? 'github_action_schedule' : 'github_action_manual'
    const runId = env.GITHUB_RUN_ID?.trim() || null
    const server = (env.GITHUB_SERVER_URL || 'https://github.com').replace(/\/+$/, '')
    const repo = env.GITHUB_REPOSITORY?.trim()
    const taskUrl = runId && repo ? `${server}/${repo}/actions/runs/${runId}` : null
    return { taskSource, taskId: runId, taskUrl }
  }
  return {
    taskSource: 'manual_cli',
    taskId: (overrides.taskId || env.TASK_ID || '').trim() || null,
    taskUrl: null,
  }
}

function runSelfTest() {
  assert.equal(getBeijingDate(new Date('2026-12-21T16:30:00Z')), '2026-12-22')
  const ghMeta = resolveTaskMeta({
    GITHUB_ACTIONS: 'true',
    GITHUB_EVENT_NAME: 'schedule',
    GITHUB_RUN_ID: '50946161628',
    GITHUB_REPOSITORY: 'xxx794665/ncse',
  })
  assert.equal(ghMeta.taskSource, 'github_action_schedule')
  assert.equal(ghMeta.taskId, '50946161628')
  assert.equal(ghMeta.taskUrl, 'https://github.com/xxx794665/ncse/actions/runs/50946161628')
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
  const deduped = dedupeBriefItems(
    [
      { briefDate: '2026-12-22', title: '财政部、应急管理部下达36.6亿元中央冬春临时生活困难救助资金', sourceUrl: 'https://news.cn/a' },
      { briefDate: '2026-12-22', title: '十四届全国人大常委会审议人工智能法草案', sourceUrl: 'https://news.cn/b' },
    ],
    [{ briefDate: '2026-12-21', title: '两部门下达36.6亿元中央冬春救助资金', sourceUrl: 'https://gov.cn/old' }],
  )
  assert.equal(deduped.kept.length, 1)
  assert.equal(deduped.skipped.length, 1)
  const enriched = enrichSourceUrls(
    [
      {
        title: '十四届全国人大常委会审议人工智能法草案',
        sourceName: '新华社',
        sourceUrl: null,
      },
    ],
    [
      { url: 'https://random-blog.example.com/ai-law', title: '十四届全国人大常委会审议人工智能法草案', authority: 0 },
      { url: 'https://www.news.cn/politics/20261222/ai-law.html', title: '十四届全国人大常委会审议人工智能法草案-新华网', authority: 30 },
    ],
  )
  assert.equal(enriched[0].sourceUrl, 'https://www.news.cn/politics/20261222/ai-law.html')
  console.log('✓ generate-daily-brief.mjs 自检通过（北京时间换算、thinking 过滤、跨天去重与大媒体链接优选）')
}

async function main() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      'dry-run': { type: 'boolean', default: false },
      'self-test': { type: 'boolean', default: false },
      date: { type: 'string' },
      model: { type: 'string' },
      'task-source': { type: 'string' },
      'task-id': { type: 'string' },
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

  const recentBriefs = await fetchRecentBriefs(apiUrl, ingestToken, 7)
  if (recentBriefs.length > 0) {
    console.log(`✓ 已拉取近 7 天已收录简报 ${recentBriefs.length} 条用于去重避重`)
  }

  console.log(`正在调用 Gemini API（${model} + google_search）采集 ${briefDate} 每日时政...`)
  const { payload, usage, searchQueries, groundingCount } = await generateBriefViaGemini({ apiKey, model, briefDate, recentBriefs })
  const { kept, skipped } = dedupeBriefItems(payload.items, recentBriefs)
  for (const s of skipped) {
    console.log(`⊘ 已去重跳过：「${s.item.title}」（与 ${s.matched.briefDate}「${s.matched.title}」重复）`)
  }
  const finalPayload = { items: kept }
  const nationalCount = finalPayload.items.filter((i) => i.scope === 'national').length
  const hebeiCount = finalPayload.items.filter((i) => i.scope === 'hebei').length
  const intlCount = finalPayload.items.filter((i) => i.scope === 'international').length
  const aiCount = finalPayload.items.filter((i) => i.scope === 'ai').length
  const withUrlCount = finalPayload.items.filter((i) => Boolean(i.sourceUrl)).length
  console.log(
    `✓ 生成完成：原始 ${payload.items.length} 条，去重后保留 ${finalPayload.items.length} 条（国内 ${nationalCount} / 河北 ${hebeiCount} / 国际 ${intlCount} / AI ${aiCount}，跳过 ${skipped.length} 条）` +
      ` | 原文链接 ${withUrlCount}/${finalPayload.items.length}（grounding ${groundingCount}）` +
      ` | 搜索查询 ${searchQueries.length} 次` +
      (usage ? ` | tokens: in=${usage.promptTokenCount ?? '?'} out=${usage.candidatesTokenCount ?? '?'} total=${usage.totalTokenCount ?? '?'}` : ''),
  )

  if (finalPayload.items.length === 0) {
    console.log('去重后无新增时政条目，跳过入库。')
    return
  }

  if (dryRun) {
    for (const item of finalPayload.items) {
      console.log(`  - [${item.scope}] ${item.title} (${item.sourceName}) -> ${item.sourceUrl ?? '无链接'}`)
    }
    console.log('[dry-run] 仅演练校验，未写入数据库')
    return
  }

  const taskMeta = resolveTaskMeta(process.env, {
    taskSource: values['task-source'],
    taskId: values['task-id'],
  })
  const ingestBody = { ...finalPayload, ...taskMeta }
  const res = await postIngest(apiUrl, ingestToken, '/api/ingest/daily-briefs', ingestBody)
  console.log(
    `✓ 已入库 ${apiUrl} → upserted=${res.upserted ?? finalPayload.items.length}（来源=${taskMeta.taskSource}${taskMeta.taskId ? ` #${taskMeta.taskId}` : ''}）`,
  )
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
}
