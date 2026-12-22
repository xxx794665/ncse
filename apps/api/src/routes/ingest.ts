import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { and, desc, eq, gte } from 'drizzle-orm'
import type {
  BriefScope,
  EssayQuestionType,
  EssaySampleCategory,
  IngestDailyBriefInput,
  IngestDailyBriefsResponse,
  IngestEssayPaperInput,
  IngestEssayPapersResponse,
  RichContent,
  ShenlunAngleItem,
} from '@ncse/shared'
import { createDb, type DbClient } from '../db'
import {
  dailyBriefs,
  essayMaterials,
  essayQuestions,
  essaySamples,
  examTypes,
  subjects,
} from '../db/schema'
import { timingSafeEqualStrings } from '../auth/timing-safe'
import type { AppEnv } from '../types'

/**
 * 受保护 HTTP 入库路由（ADR-0015，挂载于 /api/ingest）：
 * 使用独立 Workers secret `INGEST_TOKEN` 经 `X-Ingest-Token` 请求头常量时间校验，
 * 与普通用户登录 JWT 隔离；支持幂等重复调用。
 */

const VALID_QUESTION_TYPES: readonly EssayQuestionType[] = ['summary', 'analysis', 'execution', 'essay']
const VALID_SAMPLE_CATEGORIES: readonly EssaySampleCategory[] = ['excellent', 'average', 'low', 'commentary']
const VALID_SCOPES: readonly BriefScope[] = ['national', 'hebei', 'international', 'ai']
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/

function isRichContent(value: unknown): value is RichContent {
  if (!Array.isArray(value) || value.length === 0) return false
  return value.every((seg) => {
    if (typeof seg !== 'object' || seg === null) return false
    const s = seg as Record<string, unknown>
    if (s.type === 'text') return typeof s.text === 'string'
    if (s.type === 'image') return typeof s.path === 'string'
    return false
  })
}

/** 确保 civil_service / shenlun 分类种子存在（幂等，免去手工初始化） */
async function ensureShenlunSubjectId(db: DbClient): Promise<number> {
  await db
    .insert(examTypes)
    .values({ code: 'civil_service', name: '公务员' })
    .onConflictDoNothing({ target: examTypes.code })
  const [et] = await db.select({ id: examTypes.id }).from(examTypes).where(eq(examTypes.code, 'civil_service'))

  await db
    .insert(subjects)
    .values({ examTypeId: et.id, code: 'shenlun', name: '申论' })
    .onConflictDoNothing({ target: [subjects.examTypeId, subjects.code] })
  const [sub] = await db
    .select({ id: subjects.id })
    .from(subjects)
    .where(and(eq(subjects.examTypeId, et.id), eq(subjects.code, 'shenlun')))
  return sub.id
}

function validatePaperInput(raw: unknown, idx: number): IngestEssayPaperInput {
  if (typeof raw !== 'object' || raw === null) {
    throw new HTTPException(400, { message: `papers[${idx}] 须为对象` })
  }
  const p = raw as Record<string, unknown>
  if (typeof p.sourceKey !== 'string' || !p.sourceKey.trim()) {
    throw new HTTPException(400, { message: `papers[${idx}].sourceKey 不能为空` })
  }
  if (typeof p.title !== 'string' || !p.title.trim()) {
    throw new HTTPException(400, { message: `papers[${idx}].title 不能为空` })
  }
  if (!isRichContent(p.material)) {
    throw new HTTPException(400, { message: `papers[${idx}].material 须为非空富片段数组` })
  }
  if (!Array.isArray(p.questions) || p.questions.length === 0) {
    throw new HTTPException(400, { message: `papers[${idx}].questions 须为非空数组` })
  }
  const questions = p.questions.map((rawQ, qIdx) => {
    if (typeof rawQ !== 'object' || rawQ === null) {
      throw new HTTPException(400, { message: `papers[${idx}].questions[${qIdx}] 须为对象` })
    }
    const q = rawQ as Record<string, unknown>
    if (typeof q.qid !== 'string' || !q.qid.trim()) {
      throw new HTTPException(400, { message: `papers[${idx}].questions[${qIdx}].qid 不能为空` })
    }
    if (typeof q.sequence !== 'number' || !Number.isSafeInteger(q.sequence) || q.sequence <= 0) {
      throw new HTTPException(400, { message: `papers[${idx}].questions[${qIdx}].sequence 须为正整数` })
    }
    if (typeof q.questionType !== 'string' || !(VALID_QUESTION_TYPES as readonly string[]).includes(q.questionType)) {
      throw new HTTPException(400, { message: `papers[${idx}].questions[${qIdx}].questionType 非法` })
    }
    if (!isRichContent(q.stem)) {
      throw new HTTPException(400, { message: `papers[${idx}].questions[${qIdx}].stem 须为非空富片段数组` })
    }
    const samples = Array.isArray(q.samples)
      ? q.samples.map((rawS, sIdx) => {
          if (typeof rawS !== 'object' || rawS === null) {
            throw new HTTPException(400, { message: `papers[${idx}].questions[${qIdx}].samples[${sIdx}] 非法` })
          }
          const s = rawS as Record<string, unknown>
          if (typeof s.category !== 'string' || !(VALID_SAMPLE_CATEGORIES as readonly string[]).includes(s.category)) {
            throw new HTTPException(400, { message: `samples[${sIdx}].category 非法` })
          }
          if (typeof s.content !== 'string' || !s.content.trim()) {
            throw new HTTPException(400, { message: `samples[${sIdx}].content 不能为空` })
          }
          return {
            category: s.category as EssaySampleCategory,
            content: s.content.trim(),
            score: typeof s.score === 'number' ? s.score : null,
          }
        })
      : undefined
    return {
      qid: q.qid.trim(),
      sequence: q.sequence,
      questionType: q.questionType as EssayQuestionType,
      stem: q.stem,
      wordLimit: typeof q.wordLimit === 'number' && Number.isSafeInteger(q.wordLimit) ? q.wordLimit : null,
      maxScore: typeof q.maxScore === 'number' && q.maxScore > 0 ? q.maxScore : 20,
      referenceAnswer: typeof q.referenceAnswer === 'string' ? q.referenceAnswer.trim() || null : null,
      samples,
    }
  })

  return {
    sourceKey: p.sourceKey.trim(),
    title: p.title.trim(),
    year: typeof p.year === 'number' && Number.isSafeInteger(p.year) ? p.year : null,
    region: typeof p.region === 'string' ? p.region.trim() || null : null,
    paperType: typeof p.paperType === 'string' ? p.paperType.trim() || null : null,
    theme: typeof p.theme === 'string' ? p.theme.trim() || null : null,
    material: p.material,
    questions,
  }
}

function cleanOptionalText(val: unknown, maxLen: number): string | null {
  if (typeof val !== 'string') return null
  const s = val.trim()
  return s ? s.slice(0, maxLen) : null
}

function cleanOptionalHttpUrl(val: unknown): string | null {
  const s = cleanOptionalText(val, 512)
  return s && /^https?:\/\//i.test(s) ? s : null
}

function validateBriefInput(
  raw: unknown,
  idx: number,
  defaults?: { taskSource?: string | null; taskId?: string | null; taskUrl?: string | null },
): IngestDailyBriefInput {
  if (typeof raw !== 'object' || raw === null) {
    throw new HTTPException(400, { message: `items[${idx}] 须为对象` })
  }
  const b = raw as Record<string, unknown>
  if (typeof b.briefDate !== 'string' || !DATE_PATTERN.test(b.briefDate)) {
    throw new HTTPException(400, { message: `items[${idx}].briefDate 须为 YYYY-MM-DD` })
  }
  if (typeof b.scope !== 'string' || !(VALID_SCOPES as readonly string[]).includes(b.scope)) {
    throw new HTTPException(400, { message: `items[${idx}].scope 须为 ${VALID_SCOPES.join(' / ')}` })
  }
  if (typeof b.sourceKey !== 'string' || !b.sourceKey.trim()) {
    throw new HTTPException(400, { message: `items[${idx}].sourceKey 不能为空` })
  }
  if (typeof b.title !== 'string' || !b.title.trim()) {
    throw new HTTPException(400, { message: `items[${idx}].title 不能为空` })
  }
  if (typeof b.sourceName !== 'string' || !b.sourceName.trim()) {
    throw new HTTPException(400, { message: `items[${idx}].sourceName 不能为空` })
  }
  if (typeof b.summary !== 'string' || !b.summary.trim()) {
    throw new HTTPException(400, { message: `items[${idx}].summary 不能为空` })
  }
  if (!Array.isArray(b.shenlunAngles) || b.shenlunAngles.length === 0) {
    throw new HTTPException(400, { message: `items[${idx}].shenlunAngles 须为非空数组` })
  }
  const angles: ShenlunAngleItem[] = b.shenlunAngles.map((rawAngle, aIdx) => {
    if (typeof rawAngle !== 'object' || rawAngle === null) {
      throw new HTTPException(400, { message: `items[${idx}].shenlunAngles[${aIdx}] 须为对象` })
    }
    const a = rawAngle as Record<string, unknown>
    if (typeof a.theme !== 'string' || !a.theme.trim() || typeof a.angle !== 'string' || !a.angle.trim()) {
      throw new HTTPException(400, { message: `items[${idx}].shenlunAngles[${aIdx}] 缺少 theme 或 angle` })
    }
    const qTypes = Array.isArray(a.questionTypes)
      ? a.questionTypes.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      : []
    const item: ShenlunAngleItem = { theme: a.theme.trim(), questionTypes: qTypes, angle: a.angle.trim() }
    if (typeof a.quote === 'string' && a.quote.trim()) {
      item.quote = a.quote.trim()
    }
    return item
  })
  const tags = Array.isArray(b.tags)
    ? b.tags.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((t) => t.trim())
    : []

  return {
    briefDate: b.briefDate,
    scope: b.scope as BriefScope,
    sourceKey: b.sourceKey.trim(),
    title: b.title.trim(),
    sourceName: b.sourceName.trim(),
    sourceUrl: typeof b.sourceUrl === 'string' && b.sourceUrl.trim() ? b.sourceUrl.trim() : null,
    summary: b.summary.trim(),
    shenlunAngles: angles,
    tags,
    taskSource: cleanOptionalText(b.taskSource, 64) ?? defaults?.taskSource ?? null,
    taskId: cleanOptionalText(b.taskId, 128) ?? defaults?.taskId ?? null,
    taskUrl: cleanOptionalHttpUrl(b.taskUrl) ?? defaults?.taskUrl ?? null,
  }
}

export const ingestRoute = new Hono<AppEnv>()

ingestRoute.use('*', async (c, next) => {
  const expected = c.env.INGEST_TOKEN?.trim()
  if (!expected) {
    throw new HTTPException(401, { message: '服务端未启用入库令牌（INGEST_TOKEN 未配置）' })
  }
  const provided = c.req.header('X-Ingest-Token')?.trim() ?? ''
  if (!provided || !timingSafeEqualStrings(provided, expected)) {
    throw new HTTPException(401, { message: '入库令牌无效' })
  }
  await next()
})

ingestRoute.post('/essay-papers', async (c) => {
  let rawBody: unknown
  try {
    rawBody = await c.req.json()
  } catch {
    throw new HTTPException(400, { message: '请求体必须是合法 JSON' })
  }
  if (typeof rawBody !== 'object' || rawBody === null || !Array.isArray((rawBody as Record<string, unknown>).papers)) {
    throw new HTTPException(400, { message: '请求体须包含 papers 数组' })
  }
  const rawPapers = (rawBody as { papers: unknown[] }).papers
  if (rawPapers.length === 0) {
    throw new HTTPException(400, { message: 'papers 不能为空数组' })
  }
  const papersInput = rawPapers.map((p, idx) => validatePaperInput(p, idx))

  const db = createDb(c.env)
  const subjectId = await ensureShenlunSubjectId(db)
  const now = new Date().toISOString()

  let upsertedPapers = 0
  let upsertedQuestions = 0
  let upsertedSamples = 0

  for (const paper of papersInput) {
    const [materialRow] = await db
      .insert(essayMaterials)
      .values({
        subjectId,
        sourceKey: paper.sourceKey,
        title: paper.title,
        content: paper.material,
        year: paper.year ?? null,
        region: paper.region ?? null,
        paperType: paper.paperType ?? null,
        theme: paper.theme ?? null,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: essayMaterials.sourceKey,
        set: {
          title: paper.title,
          content: paper.material,
          year: paper.year ?? null,
          region: paper.region ?? null,
          paperType: paper.paperType ?? null,
          theme: paper.theme ?? null,
          updatedAt: now,
        },
      })
      .returning({ id: essayMaterials.id })
    upsertedPapers += 1

    for (const q of paper.questions) {
      const [qRow] = await db
        .insert(essayQuestions)
        .values({
          materialId: materialRow.id,
          qid: q.qid,
          sequence: q.sequence,
          questionType: q.questionType,
          stem: q.stem,
          wordLimit: q.wordLimit ?? null,
          maxScore: q.maxScore ?? 20,
          referenceAnswer: q.referenceAnswer ?? null,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: essayQuestions.qid,
          set: {
            materialId: materialRow.id,
            sequence: q.sequence,
            questionType: q.questionType,
            stem: q.stem,
            wordLimit: q.wordLimit ?? null,
            maxScore: q.maxScore ?? 20,
            referenceAnswer: q.referenceAnswer ?? null,
            updatedAt: now,
          },
        })
        .returning({ id: essayQuestions.id })
      upsertedQuestions += 1

      if (q.samples !== undefined) {
        // 幂等替换该题随卷导入的范文
        await db.delete(essaySamples).where(eq(essaySamples.questionId, qRow.id))
        for (const s of q.samples) {
          await db.insert(essaySamples).values({
            questionId: qRow.id,
            category: s.category,
            content: s.content,
            score: s.score ?? null,
            updatedAt: now,
          })
          upsertedSamples += 1
        }
      }
    }
  }

  const res: IngestEssayPapersResponse = { upsertedPapers, upsertedQuestions, upsertedSamples }
  return c.json(res, 200)
})

ingestRoute.get('/daily-briefs/recent', async (c) => {
  const rawDays = Number(c.req.query('days') ?? 7)
  const days = Number.isFinite(rawDays) ? Math.min(30, Math.max(1, Math.trunc(rawDays))) : 7
  const cutoff = new Date(Date.now() - days * 86400 * 1000).toISOString().slice(0, 10)
  const db = createDb(c.env)
  const rows = await db
    .select({
      briefDate: dailyBriefs.briefDate,
      sourceKey: dailyBriefs.sourceKey,
      title: dailyBriefs.title,
      sourceUrl: dailyBriefs.sourceUrl,
    })
    .from(dailyBriefs)
    .where(gte(dailyBriefs.briefDate, cutoff))
    .orderBy(desc(dailyBriefs.briefDate), desc(dailyBriefs.id))
    .limit(80)
  return c.json({ items: rows }, 200)
})

ingestRoute.post('/daily-briefs', async (c) => {
  let rawBody: unknown
  try {
    rawBody = await c.req.json()
  } catch {
    throw new HTTPException(400, { message: '请求体必须是合法 JSON' })
  }
  if (typeof rawBody !== 'object' || rawBody === null || !Array.isArray((rawBody as Record<string, unknown>).items)) {
    throw new HTTPException(400, { message: '请求体须包含 items 数组' })
  }
  const bodyObj = rawBody as Record<string, unknown>
  const rawItems = bodyObj.items as unknown[]
  if (rawItems.length === 0) {
    throw new HTTPException(400, { message: 'items 不能为空数组' })
  }
  const batchDefaults = {
    taskSource: cleanOptionalText(bodyObj.taskSource, 64),
    taskId: cleanOptionalText(bodyObj.taskId, 128),
    taskUrl: cleanOptionalHttpUrl(bodyObj.taskUrl),
  }
  const items = rawItems.map((item, idx) => validateBriefInput(item, idx, batchDefaults))

  const db = createDb(c.env)
  const now = new Date().toISOString()
  for (const item of items) {
    await db
      .insert(dailyBriefs)
      .values({
        briefDate: item.briefDate,
        scope: item.scope,
        sourceKey: item.sourceKey,
        title: item.title,
        sourceName: item.sourceName,
        sourceUrl: item.sourceUrl ?? null,
        summary: item.summary,
        shenlunAngles: item.shenlunAngles,
        tags: item.tags ?? [],
        taskSource: item.taskSource ?? null,
        taskId: item.taskId ?? null,
        taskUrl: item.taskUrl ?? null,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: dailyBriefs.sourceKey,
        set: {
          briefDate: item.briefDate,
          scope: item.scope,
          title: item.title,
          sourceName: item.sourceName,
          sourceUrl: item.sourceUrl ?? null,
          summary: item.summary,
          shenlunAngles: item.shenlunAngles,
          tags: item.tags ?? [],
          taskSource: item.taskSource ?? null,
          taskId: item.taskId ?? null,
          taskUrl: item.taskUrl ?? null,
          updatedAt: now,
        },
      })
  }

  const res: IngestDailyBriefsResponse = { upserted: items.length }
  return c.json(res, 200)
})
