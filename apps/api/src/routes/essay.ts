import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { and, asc, count, desc, eq, inArray, sql } from 'drizzle-orm'
import type {
  AiGradeDto,
  AiReferenceAnswerDto,
  EssayAnswerDto,
  EssayPaperSummary,
  EssayQuestionDto,
  EssaySampleDto,
  EssaySessionDetail,
  EssaySessionSummary,
} from '@ncse/shared'
import { createDb, type DbClient } from '../db'
import {
  aiGrades,
  aiReferenceAnswers,
  aiSettings,
  essayAnswers,
  essayMaterials,
  essayQuestions,
  essaySamples,
  essaySessions,
} from '../db/schema'
import { requireAuth } from '../auth/middleware'
import { callOpenAiChat } from '../ai/client'
import { decryptApiKey } from '../ai/crypto'
import {
  ESSAY_PROMPT_VERSION,
  buildEssayGradeMessages,
  buildEssayReferenceMessages,
  parseEssayGradeOutput,
  richContentToPlainText,
} from '../ai/essay-prompts'
import { projectRichContent } from './rich-content-project'
import { resolveAiMasterSecret } from './settings'
import type { AppEnv } from '../types'

const MAX_ELAPSED_MS = 24 * 60 * 60 * 1000
const MIN_TOTAL_MINUTES = 15
const MAX_TOTAL_MINUTES = 300

/** 统计非空白字符数（申论作答实时/定格统一口径） */
export function countEssayWords(text: string): number {
  return text.replace(/\s+/g, '').length
}

function parsePositiveInt(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null
  const value = Number(raw)
  return Number.isSafeInteger(value) && value > 0 ? value : null
}

async function readJsonObject(c: { req: { json: () => Promise<unknown> } }): Promise<Record<string, unknown>> {
  let body: unknown
  try {
    body = await c.req.json()
  } catch {
    throw new HTTPException(400, { message: '请求体必须是合法 JSON' })
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new HTTPException(400, { message: '请求体须为 JSON 对象' })
  }
  return body as Record<string, unknown>
}

async function loadUserAiConfig(db: DbClient, userId: number, env: AppEnv['Bindings']) {
  const row = (await db.select().from(aiSettings).where(eq(aiSettings.userId, userId)))[0]
  if (row === undefined) {
    throw new HTTPException(400, { message: '请先在「应用设置 → AI 设置」中配置接口地址、模型与 API Key' })
  }
  let apiKey: string
  try {
    apiKey = await decryptApiKey(row.apiKeyEncrypted, resolveAiMasterSecret(env))
  } catch {
    throw new HTTPException(500, { message: 'AI 密钥解密失败，请在应用设置中重新保存 API Key' })
  }
  return {
    baseUrl: row.baseUrl,
    apiKey,
    model: row.model,
    maxTokens: row.maxTokens,
  }
}

async function buildSessionDetail(
  db: DbClient,
  session: typeof essaySessions.$inferSelect,
  requestUrl: string,
): Promise<EssaySessionDetail> {
  const [paperRow] = await db.select().from(essayMaterials).where(eq(essayMaterials.id, session.materialId))
  if (paperRow === undefined) {
    throw new HTTPException(404, { message: '申论卷不存在' })
  }

  const questionRows = await db
    .select()
    .from(essayQuestions)
    .where(eq(essayQuestions.materialId, paperRow.id))
    .orderBy(asc(essayQuestions.sequence), asc(essayQuestions.id))
  const questionIds = questionRows.map((q) => q.id)

  const samplesByQuestion = new Map<number, EssaySampleDto[]>()
  const aiRefsByQuestion = new Map<number, AiReferenceAnswerDto[]>()
  if (questionIds.length > 0) {
    const sampleRows = await db
      .select()
      .from(essaySamples)
      .where(inArray(essaySamples.questionId, questionIds))
      .orderBy(asc(essaySamples.id))
    for (const s of sampleRows) {
      const list = samplesByQuestion.get(s.questionId) ?? []
      list.push({ id: s.id, category: s.category, content: s.content, score: s.score })
      samplesByQuestion.set(s.questionId, list)
    }

    const aiRefRows = await db
      .select()
      .from(aiReferenceAnswers)
      .where(inArray(aiReferenceAnswers.questionId, questionIds))
      .orderBy(desc(aiReferenceAnswers.id))
    for (const r of aiRefRows) {
      const list = aiRefsByQuestion.get(r.questionId) ?? []
      list.push({
        id: r.id,
        model: r.model,
        promptVersion: r.promptVersion,
        content: r.content,
        createdAt: r.createdAt,
      })
      aiRefsByQuestion.set(r.questionId, list)
    }
  }

  const answerRows = await db
    .select()
    .from(essayAnswers)
    .where(eq(essayAnswers.sessionId, session.id))
    .orderBy(asc(essayAnswers.id))
  const answerIds = answerRows.map((a) => a.id)

  const gradesByAnswer = new Map<number, AiGradeDto[]>()
  if (answerIds.length > 0) {
    const gradeRows = await db
      .select()
      .from(aiGrades)
      .where(inArray(aiGrades.answerId, answerIds))
      .orderBy(desc(aiGrades.id))
    for (const g of gradeRows) {
      const list = gradesByAnswer.get(g.answerId) ?? []
      list.push({
        id: g.id,
        model: g.model,
        score: g.score,
        comment: g.comment,
        details: g.details,
        createdAt: g.createdAt,
      })
      gradesByAnswer.set(g.answerId, list)
    }
  }

  const questions: EssayQuestionDto[] = questionRows.map((q) => ({
    id: q.id,
    qid: q.qid,
    sequence: q.sequence,
    questionType: q.questionType,
    stem: projectRichContent(q.stem, requestUrl),
    wordLimit: q.wordLimit,
    maxScore: q.maxScore,
    referenceAnswer: q.referenceAnswer,
    samples: samplesByQuestion.get(q.id) ?? [],
    aiReferenceAnswers: aiRefsByQuestion.get(q.id) ?? [],
  }))

  const answers: EssayAnswerDto[] = answerRows.map((a) => ({
    id: a.id,
    questionId: a.questionId,
    contentText: a.contentText,
    wordCount: a.wordCount,
    selfScore: a.selfScore,
    selfComment: a.selfComment,
    grades: gradesByAnswer.get(a.id) ?? [],
    updatedAt: a.updatedAt,
  }))

  return {
    id: session.id,
    paper: {
      id: paperRow.id,
      sourceKey: paperRow.sourceKey,
      title: paperRow.title,
      year: paperRow.year,
      region: paperRow.region,
      paperType: paperRow.paperType,
      theme: paperRow.theme,
      questionCount: questions.length,
    },
    material: projectRichContent(paperRow.content, requestUrl),
    totalMinutes: session.totalMinutes,
    elapsedMs: session.elapsedMs,
    status: session.status,
    submittedAt: session.submittedAt,
    questions,
    answers,
  }
}

export const essayRoute = new Hono<AppEnv>()
essayRoute.use(requireAuth)

/** 申论卷目录（按年份倒序、id 倒序） */
essayRoute.get('/papers', async (c) => {
  const db = createDb(c.env)
  const region = c.req.query('region')?.trim()
  const yearParam = c.req.query('year')?.trim()

  const paperRows = await db
    .select()
    .from(essayMaterials)
    .orderBy(desc(essayMaterials.year), desc(essayMaterials.id))

  const countRows = await db
    .select({ materialId: essayQuestions.materialId, total: count() })
    .from(essayQuestions)
    .groupBy(essayQuestions.materialId)
  const countMap = new Map<number, number>()
  for (const row of countRows) {
    if (row.materialId !== null) countMap.set(row.materialId, row.total)
  }

  const filtered = paperRows.filter((row) => {
    if (region && row.region !== region) return false
    if (yearParam && String(row.year ?? '') !== yearParam) return false
    return true
  })

  const list: EssayPaperSummary[] = filtered.map((row) => ({
    id: row.id,
    sourceKey: row.sourceKey,
    title: row.title,
    year: row.year,
    region: row.region,
    paperType: row.paperType,
    theme: row.theme,
    questionCount: countMap.get(row.id) ?? 0,
  }))
  return c.json(list, 200)
})

/** 当前用户的申论会话列表（倒序，含进行中与已交卷） */
essayRoute.get('/sessions', async (c) => {
  const authUser = c.get('authUser')
  const db = createDb(c.env)

  const rows = await db
    .select({
      id: essaySessions.id,
      materialId: essaySessions.materialId,
      paperTitle: essayMaterials.title,
      paperYear: essayMaterials.year,
      paperRegion: essayMaterials.region,
      totalMinutes: essaySessions.totalMinutes,
      elapsedMs: essaySessions.elapsedMs,
      status: essaySessions.status,
      createdAt: essaySessions.createdAt,
      submittedAt: essaySessions.submittedAt,
    })
    .from(essaySessions)
    .innerJoin(essayMaterials, eq(essayMaterials.id, essaySessions.materialId))
    .where(eq(essaySessions.userId, authUser.id))
    .orderBy(desc(essaySessions.updatedAt), desc(essaySessions.id))

  if (rows.length === 0) return c.json([], 200)

  const sessionIds = rows.map((r) => r.id)
  const materialIds = [...new Set(rows.map((r) => r.materialId))]

  const answeredRows = await db
    .select({ sessionId: essayAnswers.sessionId, total: count() })
    .from(essayAnswers)
    .where(and(inArray(essayAnswers.sessionId, sessionIds), sql`${essayAnswers.wordCount} > 0`))
    .groupBy(essayAnswers.sessionId)
  const answeredMap = new Map(answeredRows.map((r) => [r.sessionId, r.total]))

  const qCountRows = await db
    .select({ materialId: essayQuestions.materialId, total: count() })
    .from(essayQuestions)
    .where(inArray(essayQuestions.materialId, materialIds))
    .groupBy(essayQuestions.materialId)
  const qCountMap = new Map<number, number>()
  for (const r of qCountRows) {
    if (r.materialId !== null) qCountMap.set(r.materialId, r.total)
  }

  const summaries: EssaySessionSummary[] = rows.map((r) => ({
    id: r.id,
    materialId: r.materialId,
    paperTitle: r.paperTitle,
    paperYear: r.paperYear,
    paperRegion: r.paperRegion,
    totalMinutes: r.totalMinutes,
    elapsedMs: r.elapsedMs,
    status: r.status,
    answeredCount: answeredMap.get(r.id) ?? 0,
    questionCount: qCountMap.get(r.materialId) ?? 0,
    createdAt: r.createdAt,
    submittedAt: r.submittedAt,
  }))
  return c.json(summaries, 200)
})

/** 新建申论作答会话 */
essayRoute.post('/sessions', async (c) => {
  const body = await readJsonObject(c)
  const { materialId, totalMinutes } = body
  if (typeof materialId !== 'number' || !Number.isSafeInteger(materialId) || materialId <= 0) {
    throw new HTTPException(400, { message: 'materialId 必须是正整数' })
  }
  const safeMinutes = totalMinutes === undefined ? 150 : totalMinutes
  if (
    typeof safeMinutes !== 'number' ||
    !Number.isSafeInteger(safeMinutes) ||
    safeMinutes < MIN_TOTAL_MINUTES ||
    safeMinutes > MAX_TOTAL_MINUTES
  ) {
    throw new HTTPException(400, {
      message: `totalMinutes 须为 ${MIN_TOTAL_MINUTES} 到 ${MAX_TOTAL_MINUTES} 之间的整数分钟`,
    })
  }

  const authUser = c.get('authUser')
  const db = createDb(c.env)
  const paper = (await db.select({ id: essayMaterials.id }).from(essayMaterials).where(eq(essayMaterials.id, materialId)))[0]
  if (paper === undefined) {
    throw new HTTPException(404, { message: '申论卷不存在' })
  }

  const [created] = await db
    .insert(essaySessions)
    .values({ userId: authUser.id, materialId, totalMinutes: safeMinutes })
    .returning()
  const detail = await buildSessionDetail(db, created, c.req.url)
  return c.json(detail, 201)
})

/** 获取申论会话详情 */
essayRoute.get('/sessions/:id', async (c) => {
  const sessionId = parsePositiveInt(c.req.param('id'))
  if (sessionId === null) throw new HTTPException(404, { message: '会话不存在' })
  const authUser = c.get('authUser')
  const db = createDb(c.env)
  const session = (
    await db
      .select()
      .from(essaySessions)
      .where(and(eq(essaySessions.id, sessionId), eq(essaySessions.userId, authUser.id)))
  )[0]
  if (session === undefined) throw new HTTPException(404, { message: '会话不存在' })
  return c.json(await buildSessionDetail(db, session, c.req.url), 200)
})

/** 保存某题作答草稿 + 计时累计 */
essayRoute.put('/sessions/:id/answers', async (c) => {
  const sessionId = parsePositiveInt(c.req.param('id'))
  if (sessionId === null) throw new HTTPException(404, { message: '会话不存在' })
  const authUser = c.get('authUser')
  const db = createDb(c.env)
  const session = (
    await db
      .select()
      .from(essaySessions)
      .where(and(eq(essaySessions.id, sessionId), eq(essaySessions.userId, authUser.id)))
  )[0]
  if (session === undefined) throw new HTTPException(404, { message: '会话不存在' })

  const body = await readJsonObject(c)
  const { questionId, contentText, elapsedMs } = body
  if (typeof questionId !== 'number' || !Number.isSafeInteger(questionId) || questionId <= 0) {
    throw new HTTPException(400, { message: 'questionId 必须是正整数' })
  }
  if (typeof contentText !== 'string') {
    throw new HTTPException(400, { message: 'contentText 必须是字符串' })
  }
  const qRow = (
    await db
      .select({ id: essayQuestions.id })
      .from(essayQuestions)
      .where(and(eq(essayQuestions.id, questionId), eq(essayQuestions.materialId, session.materialId)))
  )[0]
  if (qRow === undefined) {
    throw new HTTPException(400, { message: '该题目不属于当前申论卷' })
  }

  const now = new Date().toISOString()
  const wordCount = countEssayWords(contentText)
  const [saved] = await db
    .insert(essayAnswers)
    .values({
      sessionId: session.id,
      userId: authUser.id,
      questionId,
      contentText,
      wordCount,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [essayAnswers.sessionId, essayAnswers.questionId],
      set: { contentText, wordCount, updatedAt: now },
    })
    .returning()

  if (typeof elapsedMs === 'number' && Number.isSafeInteger(elapsedMs) && elapsedMs >= 0 && elapsedMs < MAX_ELAPSED_MS) {
    await db
      .update(essaySessions)
      .set({ elapsedMs: sql`MAX(${essaySessions.elapsedMs}, ${elapsedMs})`, updatedAt: now })
      .where(eq(essaySessions.id, session.id))
  } else {
    await db.update(essaySessions).set({ updatedAt: now }).where(eq(essaySessions.id, session.id))
  }

  const grades = await db
    .select()
    .from(aiGrades)
    .where(eq(aiGrades.answerId, saved.id))
    .orderBy(desc(aiGrades.id))
  const dto: EssayAnswerDto = {
    id: saved.id,
    questionId: saved.questionId,
    contentText: saved.contentText,
    wordCount: saved.wordCount,
    selfScore: saved.selfScore,
    selfComment: saved.selfComment,
    grades: grades.map((g) => ({
      id: g.id,
      model: g.model,
      score: g.score,
      comment: g.comment,
      details: g.details,
      createdAt: g.createdAt,
    })),
    updatedAt: saved.updatedAt,
  }
  return c.json(dto, 200)
})

/** 交卷定格 */
essayRoute.post('/sessions/:id/submit', async (c) => {
  const sessionId = parsePositiveInt(c.req.param('id'))
  if (sessionId === null) throw new HTTPException(404, { message: '会话不存在' })
  const authUser = c.get('authUser')
  const db = createDb(c.env)
  const now = new Date().toISOString()
  const [updated] = await db
    .update(essaySessions)
    .set({ status: 'submitted', submittedAt: now, updatedAt: now })
    .where(and(eq(essaySessions.id, sessionId), eq(essaySessions.userId, authUser.id)))
    .returning()
  if (updated === undefined) throw new HTTPException(404, { message: '会话不存在' })
  return c.json(await buildSessionDetail(db, updated, c.req.url), 200)
})

/** 对照自评（F4-2） */
essayRoute.put('/sessions/:id/self-eval', async (c) => {
  const sessionId = parsePositiveInt(c.req.param('id'))
  if (sessionId === null) throw new HTTPException(404, { message: '会话不存在' })
  const authUser = c.get('authUser')
  const db = createDb(c.env)
  const session = (
    await db
      .select()
      .from(essaySessions)
      .where(and(eq(essaySessions.id, sessionId), eq(essaySessions.userId, authUser.id)))
  )[0]
  if (session === undefined) throw new HTTPException(404, { message: '会话不存在' })

  const body = await readJsonObject(c)
  const { questionId, selfScore, selfComment } = body
  if (typeof questionId !== 'number' || !Number.isSafeInteger(questionId) || questionId <= 0) {
    throw new HTTPException(400, { message: 'questionId 必须是正整数' })
  }
  if (typeof selfScore !== 'number' || !Number.isFinite(selfScore) || selfScore < 0 || selfScore > 100) {
    throw new HTTPException(400, { message: 'selfScore 须为 0-100 之间的数字' })
  }
  const commentText = typeof selfComment === 'string' ? selfComment.trim() || null : null
  const now = new Date().toISOString()

  const [saved] = await db
    .insert(essayAnswers)
    .values({
      sessionId: session.id,
      userId: authUser.id,
      questionId,
      contentText: '',
      wordCount: 0,
      selfScore,
      selfComment: commentText,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [essayAnswers.sessionId, essayAnswers.questionId],
      set: { selfScore, selfComment: commentText, updatedAt: now },
    })
    .returning()

  return c.json(
    {
      id: saved.id,
      questionId: saved.questionId,
      selfScore: saved.selfScore,
      selfComment: saved.selfComment,
      updatedAt: saved.updatedAt,
    },
    200,
  )
})

/** AI 批改（F4-4）：服务端读取用户 AI 设置代理调用，append-only 留存历史 */
essayRoute.post('/sessions/:id/grade', async (c) => {
  const sessionId = parsePositiveInt(c.req.param('id'))
  if (sessionId === null) throw new HTTPException(404, { message: '会话不存在' })
  const authUser = c.get('authUser')
  const db = createDb(c.env)
  const session = (
    await db
      .select()
      .from(essaySessions)
      .where(and(eq(essaySessions.id, sessionId), eq(essaySessions.userId, authUser.id)))
  )[0]
  if (session === undefined) throw new HTTPException(404, { message: '会话不存在' })

  const body = await readJsonObject(c)
  const { questionId } = body
  if (typeof questionId !== 'number' || !Number.isSafeInteger(questionId) || questionId <= 0) {
    throw new HTTPException(400, { message: 'questionId 必须是正整数' })
  }

  const answer = (
    await db
      .select()
      .from(essayAnswers)
      .where(and(eq(essayAnswers.sessionId, session.id), eq(essayAnswers.questionId, questionId)))
  )[0]
  if (answer === undefined || answer.contentText.trim().length === 0) {
    throw new HTTPException(400, { message: '请先填写并保存作答内容再发起 AI 批改' })
  }

  const [paper] = await db.select().from(essayMaterials).where(eq(essayMaterials.id, session.materialId))
  const [question] = await db.select().from(essayQuestions).where(eq(essayQuestions.id, questionId))
  if (paper === undefined || question === undefined) {
    throw new HTTPException(404, { message: '申论题目不存在' })
  }

  const aiConfig = await loadUserAiConfig(db, authUser.id, c.env)
  const messages = buildEssayGradeMessages({
    paperTitle: paper.title,
    materialText: richContentToPlainText(paper.content),
    questionType: question.questionType,
    stemText: richContentToPlainText(question.stem),
    wordLimit: question.wordLimit,
    maxScore: question.maxScore,
    referenceAnswer: question.referenceAnswer,
    userAnswer: answer.contentText,
  })
  const rawOutput = await callOpenAiChat(aiConfig, messages, 0.2)
  const parsed = parseEssayGradeOutput(rawOutput, question.maxScore)

  const [inserted] = await db
    .insert(aiGrades)
    .values({
      answerId: answer.id,
      model: aiConfig.model,
      score: parsed.score,
      comment: parsed.comment,
      details: parsed.details,
    })
    .returning()

  const dto: AiGradeDto = {
    id: inserted.id,
    model: inserted.model,
    score: inserted.score,
    comment: inserted.comment,
    details: inserted.details,
    createdAt: inserted.createdAt,
  }
  return c.json(dto, 200)
})

/** 生成 AI 参考答案（F4-5）：题目级产物，版本化 append-only 留存 */
essayRoute.post('/questions/:id/ai-reference', async (c) => {
  const questionId = parsePositiveInt(c.req.param('id'))
  if (questionId === null) throw new HTTPException(404, { message: '题目不存在' })
  const authUser = c.get('authUser')
  const db = createDb(c.env)

  const question = (await db.select().from(essayQuestions).where(eq(essayQuestions.id, questionId)))[0]
  if (question === undefined || question.materialId === null) {
    throw new HTTPException(404, { message: '申论题目不存在' })
  }
  const paper = (await db.select().from(essayMaterials).where(eq(essayMaterials.id, question.materialId)))[0]
  if (paper === undefined) {
    throw new HTTPException(404, { message: '申论卷不存在' })
  }

  const aiConfig = await loadUserAiConfig(db, authUser.id, c.env)
  const messages = buildEssayReferenceMessages({
    paperTitle: paper.title,
    materialText: richContentToPlainText(paper.content),
    questionType: question.questionType,
    stemText: richContentToPlainText(question.stem),
    wordLimit: question.wordLimit,
    maxScore: question.maxScore,
    referenceAnswer: question.referenceAnswer,
  })
  const content = await callOpenAiChat(aiConfig, messages, 0.35)

  const [inserted] = await db
    .insert(aiReferenceAnswers)
    .values({
      questionId: question.id,
      model: aiConfig.model,
      promptVersion: ESSAY_PROMPT_VERSION,
      content,
    })
    .returning()

  const dto: AiReferenceAnswerDto = {
    id: inserted.id,
    model: inserted.model,
    promptVersion: inserted.promptVersion,
    content: inserted.content,
    createdAt: inserted.createdAt,
  }
  return c.json(dto, 200)
})
