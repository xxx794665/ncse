import { Hono } from 'hono'
import type { Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { and, asc, countDistinct, desc, eq, inArray, notExists, sql } from 'drizzle-orm'
import { DEFAULT_BLUEPRINT, deriveQuestionTimeLimit } from '@ncse/shared'
import type {
  PracticeQuestionDto,
  PracticeSessionDetail,
  PracticeSessionStatus,
  PracticeSessionSummary,
  QuestionKind,
  QuestionOption,
  RichContent,
  SubmitPracticeAnswerResponse,
  WrongBookRedoSource,
  XingceModuleCode,
} from '@ncse/shared'
import { createDb, type DbClient } from '../db'
import {
  modules,
  practiceRecords,
  practiceSessions,
  questionAiAnalysis,
  questionGroups,
  questions,
  reinforceQueue,
  wrongBook,
} from '../db/schema'
import { requireAuth } from '../auth/middleware'
import { applyMasteryIncrements } from './mastery-machine'
import { projectRichContent } from './rich-content-project'
import { ingestReinforce, resolveReinforce } from './reinforce-machine'
import { applyWrongBookStateMachine } from './wrong-book-machine'
import type { AppEnv } from '../types'

/**
 * 专项刷题·练习会话域路由（T1-08b/08c/10a，M3/T3-01e 扩 reinforce 模式，挂载于 /api/practice，
 * 见 src/routes/api.ts）：
 * - POST /sessions：建会话（判别联合，mode 省缺 = 'module' 向后兼容）——
 *   module 分支按模块抽题（未做过优先、不足按最近作答最旧补齐）；
 *   wrong_redo 分支按错题本/难点本在册条目建重做会话（T1-10a：题目序 = updatedAt 倒序，
 *   最近变化在前；moduleCode null → 判分不判超时）；
 *   reinforce 分支按需加强清单 pending 条目建强化会话（M3/T3-01e：题目序 = updatedAt 倒序，
 *   最近汇入在前；moduleCode null → 判分超时按题目所属模块推导）；201 返回会话详情；
 * - GET /sessions/:id：会话详情（题目富片段不含答案/解析——服务端判分共识；图片段投影 /api/img URL）；
 * - GET /sessions：当前用户活动会话列表（只列 in_progress，createdAt 倒序）；
 * - POST /sessions/:id/answers：判分（practice_records append-only 落库 + 错题本状态机 ADR-0010
 *   + 需加强队列联动 M3 D5 + 掌握度增量联动 M3/T3-01d + 会话 finished 判定 ADR-0009），
 *   correctAnswer/analysis 仅判分后回发。
 * 全端点 requireAuth；业务错误一律抛 HTTPException（中文 message），
 * 由组合根 onError 统一收敛为 ApiErrorBody（沿用既有错误码，不新增）。
 */

/** 行测六模块 code 白名单（与 shared XingceModuleCode 对齐，两端勿单方扩值） */
const XINGCE_MODULE_CODES: readonly XingceModuleCode[] = [
  'political_theory',
  'common_sense',
  'verbal',
  'quantitative',
  'judgement',
  'data_analysis',
]

/** 建会话题数选项（与前端模块选择页一致，缺省 DEFAULT_QUESTION_COUNT） */
const ALLOWED_QUESTION_COUNTS: readonly number[] = [5, 10, 20, 30]
/** 缺省题数（前端不传 count 时） */
const DEFAULT_QUESTION_COUNT = 10

/** 会话 404 文案：不存在与不属于当前用户同一句（防存在性探测） */
const SESSION_NOT_FOUND_MESSAGE = '会话不存在'

/** durationMs 合法上限（毫秒）：24 小时，防把时间戳等荒谬值当用时落库 */
const MAX_DURATION_MS = 24 * 60 * 60 * 1000

/** D1 单次查询绑定参数分批上限（保留非 inArray 参数余量，避免超 100 上限） */
const D1_PARAM_BATCH_SIZE = 90

/** 按固定批大小切分列表 */
function chunked<T>(list: readonly T[], size: number): T[][] {
  const chunks: T[][] = []
  for (let i = 0; i < list.length; i += size) {
    chunks.push(list.slice(i, i + size))
  }
  return chunks
}

/** 解析 JSON 请求体；不可解析（非 JSON / 非法编码）抛 400（与 auth.ts 同构） */
async function readJsonBody(c: Context<AppEnv>): Promise<unknown> {
  try {
    return await c.req.json()
  } catch {
    throw new HTTPException(400, { message: '请求体必须是合法 JSON' })
  }
}

/** module 值收窄：是否为六模块 code 之一 */
function isXingceModuleCode(value: string): value is XingceModuleCode {
  return (XINGCE_MODULE_CODES as readonly string[]).includes(value)
}

/**
 * 建会话入参的解析结果（判别联合，与 shared CreatePracticeSessionRequest 三分支同构；
 * count 已定缺省）。module 分支省缺 mode 的旧形状与显式 mode='module' 均归入 module 分支。
 */
type ParsedCreateRequest =
  | { mode: 'module'; module: XingceModuleCode; count: number }
  | { mode: 'wrong_redo'; source: WrongBookRedoSource; count: number }
  | { mode: 'reinforce'; count: number }

/** wrong_redo 分支的 source 白名单（与 shared WrongBookRedoSource 对齐，两端勿单方扩值） */
const REDO_SOURCES: readonly WrongBookRedoSource[] = ['active', 'hard']

/** source 值收窄：是否为两个重做来源之一 */
function isRedoSource(value: string): value is WrongBookRedoSource {
  return (REDO_SOURCES as readonly string[]).includes(value)
}

/** 解析建会话入参：mode 收敛（省缺 = 'module'）、分支字段与 count 校验；不合法抛 400 */
function parseCreateRequest(body: unknown): ParsedCreateRequest {
  if (typeof body !== 'object' || body === null) {
    throw new HTTPException(400, { message: '请求体须为 JSON 对象，且含 module 字符串字段' })
  }
  const { mode, module, source, count } = body as Record<string, unknown>

  // mode 省缺 = 'module'（向后兼容：既有 web 调用与全部既有测试不传 mode）；非法值拒绝
  if (mode !== undefined && mode !== 'module' && mode !== 'wrong_redo' && mode !== 'reinforce') {
    throw new HTTPException(400, { message: 'mode 必须是 module、wrong_redo 或 reinforce（字符串；省缺视同 module）' })
  }

  if (count !== undefined) {
    if (typeof count !== 'number' || !ALLOWED_QUESTION_COUNTS.includes(count)) {
      throw new HTTPException(400, { message: `count 必须是 ${ALLOWED_QUESTION_COUNTS.join('/')} 之一` })
    }
  }
  const questionCount = count ?? DEFAULT_QUESTION_COUNT

  if (mode === 'wrong_redo') {
    if (typeof source !== 'string' || !isRedoSource(source)) {
      throw new HTTPException(400, { message: `source 必须是 ${REDO_SOURCES.join(' 或 ')}（字符串）` })
    }
    return { mode: 'wrong_redo', source, count: questionCount }
  }

  if (mode === 'reinforce') {
    // reinforce 分支仅 count 可选，无其他字段（抽题来源恒为本人强化队列 pending 条目）
    return { mode: 'reinforce', count: questionCount }
  }

  // module 分支（mode 省缺或显式 'module'）
  if (typeof module !== 'string' || !isXingceModuleCode(module)) {
    throw new HTTPException(400, { message: `module 必须是行测六模块编码之一（${XINGCE_MODULE_CODES.join('/')}）` })
  }
  return { mode: 'module', module, count: questionCount }
}

/**
 * 抽题（T1-08 共识策略 + T3.5-01a 题组连抽不打散）：
 * 1. 未做过优先：该模块题目中 NOT EXISTS 该用户 practice_records，随机取候选；
 * 2. 不足补齐：再取「做过」的题，按最近作答时间最旧优先；
 * 3. 若候选包含带 groupId 的题组（如资料分析/篇章阅读），将同组题目按 id 升序整组连排，
 *    避免把同材料小题拆散，并严格保证最终题数不超过 count。
 */
async function selectQuestionIds(
  db: DbClient,
  userId: number,
  moduleIds: number[],
  count: number,
): Promise<number[]> {
  const freshRows = await db
    .select({ id: questions.id, groupId: questions.groupId })
    .from(questions)
    .where(
      and(
        inArray(questions.moduleId, moduleIds),
        notExists(
          db
            .select({ one: sql`1` })
            .from(practiceRecords)
            .where(and(eq(practiceRecords.userId, userId), eq(practiceRecords.questionId, questions.id))),
        ),
      ),
    )
    .orderBy(sql`RANDOM()`)
    .limit(count)

  const candidates: Array<{ id: number; groupId: number | null }> = [...freshRows]
  const shortfall = count - candidates.length
  if (shortfall > 0) {
    const doneRows = await db
      .select({ id: questions.id, groupId: questions.groupId })
      .from(questions)
      .innerJoin(
        practiceRecords,
        and(eq(practiceRecords.questionId, questions.id), eq(practiceRecords.userId, userId)),
      )
      .where(inArray(questions.moduleId, moduleIds))
      .groupBy(questions.id)
      .orderBy(asc(sql`MAX(${practiceRecords.createdAt})`), sql`RANDOM()`)
      .limit(shortfall)
    candidates.push(...doneRows)
  }

  // 纯独立题快速路径：零额外查询，与原行为完全一致
  const groupIds = [...new Set(candidates.map((row) => row.groupId).filter((gid): gid is number => gid !== null))]
  if (groupIds.length === 0) {
    return candidates.map((row) => row.id)
  }

  // 拉取命中的全部题组成员（同组内按 id 升序连续排列）
  const groupMembers = new Map<number, number[]>()
  for (const batch of chunked(groupIds, D1_PARAM_BATCH_SIZE)) {
    const memberRows = await db
      .select({ id: questions.id, groupId: questions.groupId })
      .from(questions)
      .where(inArray(questions.groupId, batch))
      .orderBy(asc(questions.id))
    for (const member of memberRows) {
      if (member.groupId === null) continue
      const list = groupMembers.get(member.groupId) ?? []
      list.push(member.id)
      groupMembers.set(member.groupId, list)
    }
  }

  const selected: number[] = []
  const selectedSet = new Set<number>()
  const seenGroups = new Set<number>()
  const deferred: number[][] = []

  for (const row of candidates) {
    if (selected.length >= count) break
    if (row.groupId === null) {
      if (!selectedSet.has(row.id)) {
        selectedSet.add(row.id)
        selected.push(row.id)
      }
      continue
    }
    if (seenGroups.has(row.groupId)) continue
    seenGroups.add(row.groupId)
    const members = (groupMembers.get(row.groupId) ?? [row.id]).filter((id) => !selectedSet.has(id))
    if (members.length === 0) continue
    if (selected.length + members.length <= count) {
      for (const memberId of members) {
        selectedSet.add(memberId)
        selected.push(memberId)
      }
    } else {
      deferred.push(members)
    }
  }

  // 尚有空位时按序补齐被延迟的大组（同组内仍保持相邻）
  for (const members of deferred) {
    if (selected.length >= count) break
    for (const memberId of members) {
      if (selected.length >= count) break
      if (!selectedSet.has(memberId)) {
        selectedSet.add(memberId)
        selected.push(memberId)
      }
    }
  }
  return selected
}

/** 题目行的对外投影输入（GET/POST 共用；answer/analysis 不在此取——未答题防泄题） */
interface QuestionRow {
  id: number
  kind: QuestionKind
  groupId: number | null
  material: RichContent | null
  stem: RichContent
  options: QuestionOption[]
}

/** 按 questionIds 批量取题目行（含所属题组材料），映射 id → 行（缺失的悬空 id 由调用方跳过） */
async function fetchQuestionRows(db: DbClient, questionIds: number[]): Promise<Map<number, QuestionRow>> {
  const map = new Map<number, QuestionRow>()
  for (const batch of chunked(questionIds, D1_PARAM_BATCH_SIZE)) {
    const rows = await db
      .select({
        id: questions.id,
        kind: questions.kind,
        groupId: questions.groupId,
        material: questionGroups.material,
        stem: questions.stem,
        options: questions.options,
      })
      .from(questions)
      .leftJoin(questionGroups, eq(questionGroups.id, questions.groupId))
      .where(inArray(questions.id, batch))
    for (const row of rows) {
      map.set(row.id, row)
    }
  }
  return map
}

/** 已答题目回看所需的答案与解析（含 AI 解析增强层） */
interface AnsweredSolutionRow {
  answer: string
  analysis: RichContent
  aiAnalysis: string | null
}

/** 仅针对已答题目批量取答案与解析，未答题绝不查询/下发 */
async function fetchAnsweredSolutions(
  db: DbClient,
  answeredQuestionIds: number[],
): Promise<Map<number, AnsweredSolutionRow>> {
  const map = new Map<number, AnsweredSolutionRow>()
  for (const batch of chunked(answeredQuestionIds, D1_PARAM_BATCH_SIZE)) {
    const rows = await db
      .select({
        id: questions.id,
        answer: questions.answer,
        analysis: questions.analysis,
        aiAnalysis: questionAiAnalysis.content,
      })
      .from(questions)
      .leftJoin(questionAiAnalysis, eq(questionAiAnalysis.questionId, questions.id))
      .where(inArray(questions.id, batch))
    for (const row of rows) {
      map.set(row.id, { answer: row.answer, analysis: row.analysis, aiAnalysis: row.aiAnalysis ?? null })
    }
  }
  return map
}

/**
 * 判分题目行（answer/analysis/options + 题目所属模块 code——reinforce 会话的超时推导用；
 * 模块行缺失为 null（防御性不判超时），不改变既有 module/wrong_redo 会话的 grading 行为）。
 * answer/analysis/options 仅判分端点取用，不进会话详情投影。
 */
interface GradingQuestionRow {
  moduleCode: XingceModuleCode | null
  answer: string
  analysis: RichContent
  aiAnalysis: string | null
  options: QuestionOption[]
}

/**
 * 取单题判分行（undefined = 悬空 id：清单内 id 但题目行已被内容重删的罕见态）。
 * leftJoin modules 取题目所属模块 code，leftJoin questionAiAnalysis 取 AI 解析增强层。
 */
async function fetchGradingQuestionRow(db: DbClient, questionId: number): Promise<GradingQuestionRow | undefined> {
  const rows = await db
    .select({
      moduleCode: modules.code,
      answer: questions.answer,
      analysis: questions.analysis,
      aiAnalysis: questionAiAnalysis.content,
      options: questions.options,
    })
    .from(questions)
    .leftJoin(modules, eq(modules.id, questions.moduleId))
    .leftJoin(questionAiAnalysis, eq(questionAiAnalysis.questionId, questions.id))
    .where(eq(questions.id, questionId))
  const row = rows[0]
  return row === undefined
    ? undefined
    : { ...row, moduleCode: row.moduleCode as XingceModuleCode | null, aiAnalysis: row.aiAnalysis ?? null }
}

/** 会话内已答回显投影（PracticeAnsweredInfo 的库侧形状） */
interface AnsweredRecord {
  answer: string
  isCorrect: boolean
  isTimeout: boolean
  durationMs: number
}

/**
 * 取会话内各题的最近一条作答记录（append-only 表，同题多次作答取 created_at/id 最大者），
 * 映射 questionId → 记录；判分端点（T1-08c）落库，本域只读既有行做续做回显。
 */
async function fetchLatestRecordsByQuestion(
  db: DbClient,
  userId: number,
  sessionId: number,
  questionIds: number[],
): Promise<Map<number, AnsweredRecord>> {
  const map = new Map<number, AnsweredRecord>()
  for (const batch of chunked(questionIds, D1_PARAM_BATCH_SIZE)) {
    const rows = await db
      .select({
        questionId: practiceRecords.questionId,
        answer: practiceRecords.answer,
        isCorrect: practiceRecords.isCorrect,
        isTimeout: practiceRecords.isTimeout,
        durationMs: practiceRecords.durationMs,
      })
      .from(practiceRecords)
      .where(
        and(
          eq(practiceRecords.userId, userId),
          // practice_records.session_id 挂 practice_sessions.id 的字符串形式（ADR-0009 两表衔接形态）
          eq(practiceRecords.sessionId, String(sessionId)),
          inArray(practiceRecords.questionId, batch),
        ),
      )
      .orderBy(asc(practiceRecords.createdAt), asc(practiceRecords.id))
    // 升序遍历逐题覆盖：同题多条时最终保留 created_at/id 最大（最近）的一条
    for (const row of rows) {
      map.set(row.questionId, {
        answer: row.answer,
        isCorrect: row.isCorrect,
        isTimeout: row.isTimeout,
        durationMs: row.durationMs,
      })
    }
  }
  return map
}

/** 题目行 → PracticeQuestionDto 列表：序 = questionIds 序，answered 挂续做回显（已答题附答案与解析）；
 * 图片段投影复用共享 rich-content-project.ts（T2-01b 抽出，练习与模考两域共用） */
function toQuestionDtos(
  questionIds: number[],
  questionRows: Map<number, QuestionRow>,
  records: Map<number, AnsweredRecord>,
  solutions: Map<number, AnsweredSolutionRow>,
  requestUrl: string,
): PracticeQuestionDto[] {
  const dtos: PracticeQuestionDto[] = []
  for (const id of questionIds) {
    const row = questionRows.get(id)
    // 悬空 id（题目行被内容重删）跳过；total 仍按 questionIds 清单长度计
    if (row === undefined) {
      continue
    }
    const record = records.get(id)
    const solution = record === undefined ? undefined : solutions.get(id)
    const dto: PracticeQuestionDto = {
      id: row.id,
      kind: row.kind,
      stem: projectRichContent(row.stem, requestUrl),
      options: row.options.map((option) => ({
        key: option.key,
        content: projectRichContent(option.content, requestUrl),
      })),
      answered:
        record === undefined
          ? null
          : {
              ...record,
              ...(solution === undefined
                ? {}
                : {
                    correctAnswer: solution.answer,
                    analysis: projectRichContent(solution.analysis, requestUrl),
                    aiAnalysis: solution.aiAnalysis,
                  }),
            },
    }
    if (row.groupId !== null && row.material !== null) {
      dto.groupId = row.groupId
      dto.material = projectRichContent(row.material, requestUrl)
    }
    dtos.push(dto)
  }
  return dtos
}

/** practice_sessions 整行（判分端点与 finished 判定共用的库侧形状） */
type PracticeSessionRow = typeof practiceSessions.$inferSelect

/**
 * 会话是否已全部作答（finished 判定，ADR-0009）：实际存在的题目数 == 本会话有作答记录的题目数
 * （两 Map 均以 questionId 为键去重；清单内悬空 id 不阻塞完成——题删记录亦级联删）。
 */
async function isSessionFullyAnswered(db: DbClient, userId: number, session: PracticeSessionRow): Promise<boolean> {
  const questionRows = await fetchQuestionRows(db, session.questionIds)
  const records = await fetchLatestRecordsByQuestion(db, userId, session.id, session.questionIds)
  return questionRows.size === records.size
}

export const practiceRoute = new Hono<AppEnv>()

// 本域无公开端点：三端点一律经 requireAuth（401 由组合根收敛为 unauthorized 信封）
practiceRoute.use(requireAuth)

/**
 * 错题重做抽题（T1-10a）：当前用户 wrong_book 中 status=source 的在册条目，
 * 取 updatedAt 倒序、id 倒序并列稳定的前 count 个 questionId——题目序 = 该序（最近变化在前）；
 * user+question 唯一保证清单无重复。eliminated 软移除条目不进 source 白名单，天然排除。
 */
async function selectWrongRedoQuestionIds(
  db: DbClient,
  userId: number,
  source: WrongBookRedoSource,
  count: number,
): Promise<number[]> {
  const rows = await db
    .select({ questionId: wrongBook.questionId })
    .from(wrongBook)
    .where(and(eq(wrongBook.userId, userId), eq(wrongBook.status, source)))
    .orderBy(desc(wrongBook.updatedAt), desc(wrongBook.id))
    .limit(count)
  return rows.map((row) => row.questionId)
}

/**
 * 需加强抽题（M3/T3-01e，照 selectWrongRedoQuestionIds 写法）：当前用户 reinforce_queue 中
 * status='pending' 的待强化条目，取 updatedAt 倒序、id 倒序并列稳定的前 count 个 questionId
 * ——题目序 = 该序（最近汇入在前）；user+question 唯一保证清单无重复。resolved 条目已出队，天然排除。
 */
async function selectReinforceQuestionIds(db: DbClient, userId: number, count: number): Promise<number[]> {
  const rows = await db
    .select({ questionId: reinforceQueue.questionId })
    .from(reinforceQueue)
    .where(and(eq(reinforceQueue.userId, userId), eq(reinforceQueue.status, 'pending')))
    .orderBy(desc(reinforceQueue.updatedAt), desc(reinforceQueue.id))
    .limit(count)
  return rows.map((row) => row.questionId)
}

practiceRoute.post('/sessions', async (c) => {
  const request = parseCreateRequest(await readJsonBody(c))
  const authUser = c.get('authUser')
  const db = createDb(c.env)

  /** 会话模式与模块编码（三分支唯一差异；wrong_redo/reinforce 恒 moduleCode null
   * ——前者判分不判超时，后者超时按题目所属模块推导） */
  let mode: 'module' | 'wrong_redo' | 'reinforce'
  let moduleCode: XingceModuleCode | null
  /** 会话题目清单（序 = 抽取序：module 为未做过优先，wrong_redo/reinforce 为 updatedAt 倒序） */
  let questionIds: number[]

  if (request.mode === 'wrong_redo') {
    mode = 'wrong_redo'
    moduleCode = null
    questionIds = await selectWrongRedoQuestionIds(db, authUser.id, request.source, request.count)
    if (questionIds.length === 0) {
      throw new HTTPException(400, {
        message: request.source === 'active' ? '错题本暂无可重做的题目' : '难点本暂无可重做的题目',
      })
    }
    // 在册条目不足 count 时按实际条数建会话（同模块流惯例，不报错）
  } else if (request.mode === 'reinforce') {
    mode = 'reinforce'
    moduleCode = null
    questionIds = await selectReinforceQuestionIds(db, authUser.id, request.count)
    if (questionIds.length === 0) {
      throw new HTTPException(400, { message: '需加强清单暂无待强化题目' })
    }
    // 待强化条目不足 count 时按实际条数建会话（同模块流惯例，不报错）
  } else {
    mode = 'module'
    moduleCode = request.module

    // 模块解析：moduleCode 为稳定自然键（ADR-0009：会话表故意不设外键），按 code 查 modules 行
    const moduleRows = await db.select({ id: modules.id }).from(modules).where(eq(modules.code, request.module))
    const moduleIds = moduleRows.map((row) => row.id)
    if (moduleIds.length === 0) {
      throw new HTTPException(400, { message: `模块 ${request.module} 暂无题目` })
    }

    // 抽题：模块可用题目为 0（未做过与做过均无）→ 400；不足 count 时按实际数建会话（不报错）
    questionIds = await selectQuestionIds(db, authUser.id, moduleIds, request.count)
    if (questionIds.length === 0) {
      throw new HTTPException(400, { message: `模块 ${request.module} 暂无题目` })
    }
  }

  // 建会话行（三分支共用既有 insert 路径：mode/moduleCode/questionIds 投影与详情/列表 DTO 不需改）
  const inserted = await db
    .insert(practiceSessions)
    .values({ userId: authUser.id, mode, moduleCode, questionIds })
    .returning({ id: practiceSessions.id, status: practiceSessions.status })
  const session = inserted[0]

  // 新会话不可能有作答记录（session id 刚生成），answered 全 null、answeredCount 恒 0
  const questionRows = await fetchQuestionRows(db, questionIds)
  const body: PracticeSessionDetail = {
    id: session.id,
    mode,
    moduleCode,
    status: session.status,
    total: questionIds.length,
    answeredCount: 0,
    questions: toQuestionDtos(questionIds, questionRows, new Map(), new Map(), c.req.url),
  }
  return c.json(body, 201)
})

practiceRoute.get('/sessions/:id', async (c) => {
  const authUser = c.get('authUser')
  const db = createDb(c.env)

  // 非数字 id 一律 404（与「不存在」同文案，不区分原因）
  const idParam = c.req.param('id')
  if (!/^\d+$/.test(idParam)) {
    throw new HTTPException(404, { message: SESSION_NOT_FOUND_MESSAGE })
  }

  // 归属条件并入查询：不存在与不属于当前用户同回 404（防存在性探测）；
  // 任意 status 均可取详情（finished/abandoned 供前端展示完成态）
  const sessionRows = await db
    .select()
    .from(practiceSessions)
    .where(and(eq(practiceSessions.id, Number(idParam)), eq(practiceSessions.userId, authUser.id)))
  const session = sessionRows[0]
  if (session === undefined) {
    throw new HTTPException(404, { message: SESSION_NOT_FOUND_MESSAGE })
  }

  const questionIds = session.questionIds
  const questionRows = await fetchQuestionRows(db, questionIds)
  const records = await fetchLatestRecordsByQuestion(db, authUser.id, session.id, questionIds)
  const solutions = await fetchAnsweredSolutions(db, [...records.keys()])
  const body: PracticeSessionDetail = {
    id: session.id,
    mode: session.mode,
    moduleCode: session.moduleCode,
    status: session.status,
    total: questionIds.length,
    // 已答题目去重数 = 该会话落在题目清单内的最近记录条数（Map 以 questionId 为键天然去重）
    answeredCount: records.size,
    questions: toQuestionDtos(questionIds, questionRows, records, solutions, c.req.url),
  }
  return c.json(body, 200)
})

practiceRoute.get('/sessions', async (c) => {
  const authUser = c.get('authUser')
  const db = createDb(c.env)

  // 活动会话不限并存：列表只列 in_progress（finished/abandoned 经详情端点按 id 取）
  const sessions = await db
    .select()
    .from(practiceSessions)
    .where(and(eq(practiceSessions.userId, authUser.id), eq(practiceSessions.status, 'in_progress')))
    // id 倒序兜底：同毫秒插入的并列会话保持稳定序（createdAt 为毫秒精度 ISO 文本）
    .orderBy(desc(practiceSessions.createdAt), desc(practiceSessions.id))

  // 会话内已答题目数：practice_records 按 session 聚合去重题目数（分批防超 D1 100 绑定参数上限）
  const answeredCounts = new Map<string, number>()
  const sessionIdStrings = sessions.map((session) => String(session.id))
  for (const batch of chunked(sessionIdStrings, D1_PARAM_BATCH_SIZE)) {
    const countRows = await db
      .select({ sessionId: practiceRecords.sessionId, answered: countDistinct(practiceRecords.questionId) })
      .from(practiceRecords)
      .where(and(eq(practiceRecords.userId, authUser.id), inArray(practiceRecords.sessionId, batch)))
      .groupBy(practiceRecords.sessionId)
    for (const row of countRows) {
      if (row.sessionId !== null) {
        answeredCounts.set(row.sessionId, row.answered)
      }
    }
  }

  const body: PracticeSessionSummary[] = sessions.map((session) => ({
    id: session.id,
    mode: session.mode,
    moduleCode: session.moduleCode,
    status: session.status,
    total: session.questionIds.length,
    answeredCount: answeredCounts.get(String(session.id)) ?? 0,
    createdAt: session.createdAt,
  }))
  return c.json(body, 200)
})

practiceRoute.post('/sessions/:id/answers', async (c) => {
  // 非数字 id 一律 404（与 GET /:id 同构，不区分原因，防存在性探测）
  const idParam = c.req.param('id')
  if (!/^\d+$/.test(idParam)) {
    throw new HTTPException(404, { message: SESSION_NOT_FOUND_MESSAGE })
  }

  const authUser = c.get('authUser')
  const db = createDb(c.env)

  // 归属条件并入查询（与 GET /:id 同构）：不存在与非本人同回 404；
  // 任意 status 均可作答（append-only 语义：finished/abandoned 重答不拦，多落一行记录）
  const sessionRows = await db
    .select()
    .from(practiceSessions)
    .where(and(eq(practiceSessions.id, Number(idParam)), eq(practiceSessions.userId, authUser.id)))
  const session = sessionRows[0]
  if (session === undefined) {
    throw new HTTPException(404, { message: SESSION_NOT_FOUND_MESSAGE })
  }

  // 入参校验序：questionId（形状 → 会话成员）→ 题目行存在（404）→ answer 选项合法 → durationMs 区间
  const requestBody = await readJsonBody(c)
  if (typeof requestBody !== 'object' || requestBody === null) {
    throw new HTTPException(400, { message: '请求体须为 JSON 对象，且含 questionId、answer、durationMs 字段' })
  }
  const { questionId, answer, durationMs } = requestBody as Record<string, unknown>

  if (typeof questionId !== 'number' || !Number.isSafeInteger(questionId) || questionId <= 0) {
    throw new HTTPException(400, { message: 'questionId 必须是正整数' })
  }
  if (!session.questionIds.includes(questionId)) {
    throw new HTTPException(400, { message: '题目不在会话内' })
  }

  // 题目行（answer/analysis/options）：answer 选项校验与判分依据
  const questionRow = await fetchGradingQuestionRow(db, questionId)
  if (questionRow === undefined) {
    throw new HTTPException(404, { message: '题目不存在' })
  }

  // answer 限定为该题选项键：防无效作答（如 'E'）混入「判错」语义
  if (typeof answer !== 'string' || !questionRow.options.some((option) => option.key === answer)) {
    throw new HTTPException(400, { message: 'answer 必须是题目选项键之一' })
  }
  if (
    typeof durationMs !== 'number' ||
    !Number.isSafeInteger(durationMs) ||
    durationMs < 0 ||
    durationMs >= MAX_DURATION_MS
  ) {
    throw new HTTPException(400, { message: `durationMs 必须是 0 到 ${MAX_DURATION_MS} 之间的整数（毫秒）` })
  }

  // 服务端判分：单选为选项键比对（答案不随题面下发，判分后才回发——服务端判分共识）
  const isCorrect = answer === questionRow.answer

  // 超时推导（严格大于判超时，等于时限不超时）：
  // - module 会话：默认标准卷蓝图 × 会话模块的每题时限（既有路径，行为零变更）；
  // - reinforce 会话（moduleCode null）：默认标准卷蓝图 × 题目所属模块——超时是强化队列的
  //   汇入条件之一，强化场景必须保留判定，否则「答对但超时」会被误判出队；题目模块行缺失
  //   不判（防御）；
  // - 其余 null 模式（wrong_redo 等）：不判超时（M1 设计维持）。
  let timeLimitSeconds: number | undefined
  if (session.moduleCode !== null) {
    timeLimitSeconds = deriveQuestionTimeLimit(DEFAULT_BLUEPRINT, session.moduleCode)
  } else if (session.mode === 'reinforce' && questionRow.moduleCode !== null) {
    timeLimitSeconds = deriveQuestionTimeLimit(DEFAULT_BLUEPRINT, questionRow.moduleCode)
  }
  const isTimeout = timeLimitSeconds !== undefined && durationMs > timeLimitSeconds * 1000

  // 作答记录落库（append-only：同题重复提交每次一行，不去重不覆盖；mode/sessionId 取自会话）
  await db.insert(practiceRecords).values({
    userId: authUser.id,
    questionId,
    answer,
    isCorrect,
    durationMs,
    isTimeout,
    mode: session.mode,
    sessionId: String(session.id),
  })

  // 错题本状态机（ADR-0010，共享实现见 wrong-book-machine.ts）：答错复活在册，答对在册累加重做与连对
  const wrongBookContext = await applyWrongBookStateMachine(db, authUser.id, questionId, isCorrect)

  // 需加强队列联动（M3 D5，共享实现见 reinforce-machine.ts）：答错或超时（含答对但超时——
  // 超时=不熟练）汇入 pending 并覆盖 reason（答错且超时同用记 wrong——答错优先）；
  // 答对且不超时出队（在册行置 resolved，不在册不建行）
  if (!isCorrect || isTimeout) {
    await ingestReinforce(db, authUser.id, questionId, isCorrect ? 'timeout' : 'wrong')
  } else {
    await resolveReinforce(db, authUser.id, questionId)
  }

  // 掌握度增量更新（M3/T3-01d，共享实现见 mastery-machine.ts）：练习判分逐题单事件（n=1）
  // 按打标 pair 汇入 mastery_stats 知识点行——任意模式（module/wrong_redo/reinforce）的判分
  // 均汇入（错题重做/强化也是作答，同权重）；未打标题静默跳过（机器内部处理，不报错）
  await applyMasteryIncrements(db, authUser.id, [{ questionId, isCorrect, durationMs }])

  // 会话 finished 判定（ADR-0009）：全部作答后翻状态（updatedAt 显式给值，同上不依赖 $onUpdate）
  let sessionStatus: PracticeSessionStatus = session.status
  if (await isSessionFullyAnswered(db, authUser.id, session)) {
    await db
      .update(practiceSessions)
      .set({ status: 'finished', updatedAt: new Date().toISOString() })
      .where(eq(practiceSessions.id, session.id))
    sessionStatus = 'finished'
  }

  const responseBody: SubmitPracticeAnswerResponse = {
    questionId,
    isCorrect,
    isTimeout,
    correctAnswer: questionRow.answer,
    analysis: projectRichContent(questionRow.analysis, c.req.url),
    aiAnalysis: questionRow.aiAnalysis,
    wrongBook: wrongBookContext,
    sessionStatus,
  }
  return c.json(responseBody, 200)
})
