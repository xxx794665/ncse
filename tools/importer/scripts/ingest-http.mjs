#!/usr/bin/env node
/**
 * 申论卷与每日时政简报统一校验、HTTP 入库与离线 SQL/Markdown 导出 CLI（ADR-0015）。
 * 用法：
 *   node tools/importer/scripts/ingest-http.mjs essay --file <papers.json> [--api-url <url>] [--token <token>] [--emit-sql <out.sql>] [--dry-run]
 *   node tools/importer/scripts/ingest-http.mjs brief --file <briefs.json> [--api-url <url>] [--token <token>] [--markdown-out <out.md>] [--emit-sql <out.sql>] [--dry-run]
 */
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const VALID_Q_TYPES = new Set(['summary', 'analysis', 'execution', 'essay'])
const VALID_SCOPES = new Set(['national', 'hebei', 'international', 'ai'])
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

function sqlLit(value) {
  if (value === null || value === undefined) return 'NULL'
  if (typeof value === 'number') return String(value)
  return `'${String(value).replace(/'/g, "''")}'`
}

export function validateEssayPayload(payload) {
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.papers) || payload.papers.length === 0) {
    throw new Error('申论 JSON 必须包含非空 papers 数组')
  }
  for (const [idx, paper] of payload.papers.entries()) {
    if (!paper?.sourceKey || !paper?.title || !Array.isArray(paper.material) || paper.material.length === 0) {
      throw new Error(`papers[${idx}] 缺少 sourceKey / title / material`)
    }
    if (!Array.isArray(paper.questions) || paper.questions.length === 0) {
      throw new Error(`papers[${idx}] 缺少非空 questions 数组`)
    }
    for (const [qIdx, q] of paper.questions.entries()) {
      if (!q?.qid || typeof q.sequence !== 'number' || !VALID_Q_TYPES.has(q.questionType) || !Array.isArray(q.stem)) {
        throw new Error(`papers[${idx}].questions[${qIdx}] 字段不合法`)
      }
    }
  }
  return payload
}

export function validateBriefPayload(payload) {
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.items) || payload.items.length === 0) {
    throw new Error('时政 JSON 必须包含非空 items 数组')
  }
  for (const [idx, item] of payload.items.entries()) {
    if (!DATE_RE.test(item?.briefDate ?? '')) {
      throw new Error(`items[${idx}].briefDate 必须为 YYYY-MM-DD`)
    }
    if (!VALID_SCOPES.has(item?.scope)) {
      throw new Error(`items[${idx}].scope 必须为 national / hebei / international / ai`)
    }
    if (!item?.sourceKey || !item?.title || !item?.sourceName || !item?.summary) {
      throw new Error(`items[${idx}] 缺少 sourceKey / title / sourceName / summary`)
    }
    if (!Array.isArray(item.shenlunAngles) || item.shenlunAngles.length === 0) {
      throw new Error(`items[${idx}].shenlunAngles 必须为非空数组`)
    }
  }
  return payload
}

export function renderBriefsMarkdown(payload) {
  const date = payload.items[0]?.briefDate ?? new Date().toISOString().slice(0, 10)
  const hebei = payload.items.filter((i) => i.scope === 'hebei')
  const national = payload.items.filter((i) => i.scope === 'national')
  const international = payload.items.filter((i) => i.scope === 'international')
  const ai = payload.items.filter((i) => i.scope === 'ai')

  const renderGroup = (heading, list) => {
    if (list.length === 0) return ''
    const blocks = list.map((item, idx) => {
      const link = item.sourceUrl ? `（[原文](${item.sourceUrl})）` : ''
      const angles = item.shenlunAngles
        .map(
          (a) =>
            `- **${a.theme}**（适用：${(a.questionTypes ?? []).join(' / ') || '申论通用'}）：${a.angle}${a.quote ? `\n  > 规范表述：${a.quote}` : ''}`,
        )
        .join('\n')
      return `### ${idx + 1}. ${item.title}\n\n- 来源：${item.sourceName}${link}\n- 标签：${(item.tags ?? []).join('、') || '无'}\n- 要点：${item.summary}\n\n**可直接积累的申论切入角度**：\n${angles}\n`
    })
    return `## ${heading}\n\n${blocks.join('\n')}`
  }

  return (
    [
      `# 公考每日时政简报（${date}）`,
      renderGroup('一、河北省重点时政与政策', hebei),
      renderGroup('二、国内重要时政与政策文件', national),
      renderGroup('三、国际重要时政与经贸动态', international),
      renderGroup('四、AI 前沿与科技治理动态', ai),
    ]
      .filter(Boolean)
      .join('\n\n')
      .trim() + '\n'
  )
}

export function emitEssaySql(payload) {
  const lines = [
    '-- 申论卷幂等导入 SQL（由 ingest-http.mjs 生成，遵循 ADR-0004 不入 Git）',
    "INSERT INTO exam_types (code, name) VALUES ('civil_service', '公务员') ON CONFLICT(code) DO NOTHING;",
    "INSERT INTO subjects (exam_type_id, code, name) SELECT id, 'shenlun', '申论' FROM exam_types WHERE code = 'civil_service' ON CONFLICT(exam_type_id, code) DO NOTHING;",
  ]
  for (const paper of payload.papers) {
    lines.push(
      `INSERT INTO essay_materials (subject_id, source_key, title, content, year, region, paper_type, theme, updated_at) ` +
        `SELECT s.id, ${sqlLit(paper.sourceKey)}, ${sqlLit(paper.title)}, ${sqlLit(JSON.stringify(paper.material))}, ` +
        `${sqlLit(paper.year ?? null)}, ${sqlLit(paper.region ?? null)}, ${sqlLit(paper.paperType ?? null)}, ${sqlLit(paper.theme ?? null)}, strftime('%Y-%m-%dT%H:%M:%fZ','now') ` +
        `FROM subjects s JOIN exam_types e ON e.id = s.exam_type_id WHERE e.code='civil_service' AND s.code='shenlun' ` +
        `ON CONFLICT(source_key) DO UPDATE SET title=excluded.title, content=excluded.content, year=excluded.year, region=excluded.region, paper_type=excluded.paper_type, theme=excluded.theme, updated_at=excluded.updated_at;`,
    )
    for (const q of paper.questions) {
      lines.push(
        `INSERT INTO essay_questions (material_id, qid, sequence, question_type, stem, word_limit, max_score, reference_answer, updated_at) ` +
          `SELECT id, ${sqlLit(q.qid)}, ${sqlLit(q.sequence)}, ${sqlLit(q.questionType)}, ${sqlLit(JSON.stringify(q.stem))}, ` +
          `${sqlLit(q.wordLimit ?? null)}, ${sqlLit(q.maxScore ?? 20)}, ${sqlLit(q.referenceAnswer ?? null)}, strftime('%Y-%m-%dT%H:%M:%fZ','now') ` +
          `FROM essay_materials WHERE source_key=${sqlLit(paper.sourceKey)} ` +
          `ON CONFLICT(qid) DO UPDATE SET material_id=excluded.material_id, sequence=excluded.sequence, question_type=excluded.question_type, stem=excluded.stem, word_limit=excluded.word_limit, max_score=excluded.max_score, reference_answer=excluded.reference_answer, updated_at=excluded.updated_at;`,
      )
      if (Array.isArray(q.samples)) {
        lines.push(`DELETE FROM essay_samples WHERE question_id = (SELECT id FROM essay_questions WHERE qid=${sqlLit(q.qid)});`)
        for (const s of q.samples) {
          lines.push(
            `INSERT INTO essay_samples (question_id, category, content, score, updated_at) ` +
              `SELECT id, ${sqlLit(s.category)}, ${sqlLit(s.content)}, ${sqlLit(s.score ?? null)}, strftime('%Y-%m-%dT%H:%M:%fZ','now') ` +
              `FROM essay_questions WHERE qid=${sqlLit(q.qid)};`,
          )
        }
      }
    }
  }
  return lines.join('\n') + '\n'
}

export function emitBriefSql(payload) {
  const lines = ['-- 每日时政简报幂等导入 SQL（由 ingest-http.mjs 生成）']
  for (const item of payload.items) {
    const taskSource = item.taskSource ?? payload.taskSource ?? null
    const taskId = item.taskId ?? payload.taskId ?? null
    const taskUrl = item.taskUrl ?? payload.taskUrl ?? null
    lines.push(
      `INSERT INTO daily_briefs (brief_date, scope, source_key, title, source_name, source_url, summary, shenlun_angles, tags, task_source, task_id, task_url, updated_at) VALUES (` +
        `${sqlLit(item.briefDate)}, ${sqlLit(item.scope)}, ${sqlLit(item.sourceKey)}, ${sqlLit(item.title)}, ` +
        `${sqlLit(item.sourceName)}, ${sqlLit(item.sourceUrl ?? null)}, ${sqlLit(item.summary)}, ` +
        `${sqlLit(JSON.stringify(item.shenlunAngles))}, ${sqlLit(JSON.stringify(item.tags ?? []))}, ` +
        `${sqlLit(taskSource)}, ${sqlLit(taskId)}, ${sqlLit(taskUrl)}, strftime('%Y-%m-%dT%H:%M:%fZ','now')) ` +
        `ON CONFLICT(source_key) DO UPDATE SET brief_date=excluded.brief_date, scope=excluded.scope, title=excluded.title, source_name=excluded.source_name, source_url=excluded.source_url, summary=excluded.summary, shenlun_angles=excluded.shenlun_angles, tags=excluded.tags, task_source=excluded.task_source, task_id=excluded.task_id, task_url=excluded.task_url, updated_at=excluded.updated_at;`,
    )
  }
  return lines.join('\n') + '\n'
}

export async function postIngest(apiBaseUrl, token, endpointPath, payload) {
  const url = `${apiBaseUrl.replace(/\/+$/, '')}${endpointPath}`
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Ingest-Token': token,
    },
    body: JSON.stringify(payload),
  })
  const text = await res.text()
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${url}: ${text}`)
  }
  return JSON.parse(text)
}

async function runCli() {
  const [subcommand, ...rest] = process.argv.slice(2)
  if (subcommand !== 'essay' && subcommand !== 'brief') {
    console.error('用法：node ingest-http.mjs <essay|brief> --file <json> [--api-url <url>] [--token <token>] [--emit-sql <sql>] [--markdown-out <md>] [--dry-run]')
    process.exit(2)
  }
  const { values } = parseArgs({
    args: rest,
    options: {
      file: { type: 'string' },
      'api-url': { type: 'string' },
      token: { type: 'string' },
      'emit-sql': { type: 'string' },
      'markdown-out': { type: 'string' },
      'task-source': { type: 'string' },
      'task-id': { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
    },
  })
  if (!values.file) {
    console.error('缺少 --file 参数')
    process.exit(2)
  }

  const rawText = fs.readFileSync(path.resolve(values.file), 'utf8')
  const json = JSON.parse(rawText)
  if (subcommand === 'essay') {
    validateEssayPayload(json)
    if (values['emit-sql']) {
      const outAbs = path.resolve(values['emit-sql'])
      fs.mkdirSync(path.dirname(outAbs), { recursive: true })
      fs.writeFileSync(outAbs, emitEssaySql(json), 'utf8')
      console.log(`已生成申论离线 SQL：${outAbs}`)
    }
    if (values['dry-run']) {
      console.log(`校验通过（dry-run）：共 ${json.papers.length} 套申论卷`)
      return
    }
    const apiUrl = values['api-url'] || process.env.NCSE_API_BASE_URL || 'https://ncse-api.xxx794665.party'
    const token = values.token || process.env.INGEST_TOKEN
    if (!token) {
      throw new Error('缺少入库令牌：请传 --token 或设置环境变量 INGEST_TOKEN')
    }
    const result = await postIngest(apiUrl, token, '/api/ingest/essay-papers', json)
    console.log(`申论卷入库成功：${JSON.stringify(result)}`)
  } else {
    validateBriefPayload(json)
    if (!json.taskSource) {
      json.taskSource = values['task-source']?.trim() || process.env.TASK_SOURCE?.trim() || 'antigravity_manual'
    }
    if (!json.taskId && (values['task-id']?.trim() || process.env.TASK_ID?.trim())) {
      json.taskId = (values['task-id'] || process.env.TASK_ID).trim()
    }
    if (values['markdown-out']) {
      const mdAbs = path.resolve(values['markdown-out'])
      fs.mkdirSync(path.dirname(mdAbs), { recursive: true })
      fs.writeFileSync(mdAbs, renderBriefsMarkdown(json), 'utf8')
      console.log(`已生成时政简报 Markdown：${mdAbs}`)
    }
    if (values['emit-sql']) {
      const outAbs = path.resolve(values['emit-sql'])
      fs.mkdirSync(path.dirname(outAbs), { recursive: true })
      fs.writeFileSync(outAbs, emitBriefSql(json), 'utf8')
      console.log(`已生成时政离线 SQL：${outAbs}`)
    }
    if (values['dry-run']) {
      console.log(`校验通过（dry-run）：共 ${json.items.length} 条时政简报`)
      return
    }
    const apiUrl = values['api-url'] || process.env.NCSE_API_BASE_URL || 'https://ncse-api.xxx794665.party'
    const token = values.token || process.env.INGEST_TOKEN
    if (!token) {
      throw new Error('缺少入库令牌：请传 --token 或设置环境变量 INGEST_TOKEN')
    }
    const result = await postIngest(apiUrl, token, '/api/ingest/daily-briefs', json)
    console.log(`每日时政入库成功：${JSON.stringify(result)}`)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
}
