/**
 * M4 申论一期、AI 设置、每日时政简报、个人申论素材与受保护入库 DTO（ADR-0015）。
 */
import type { RichContent } from './index.js'

/* ============ AI 设置 DTO（F4-3） ============ */

export interface AiSettingsDto {
  /** 是否已配置有效密钥 */
  configured: boolean
  /** OpenAI 兼容接口基址（仅公网 http/https） */
  baseUrl: string
  /** 掩码后的密钥展示（如 sk-****1234；绝不明文回传） */
  apiKeyMasked: string
  /** 模型名称 */
  model: string
  /** 最大输出 token 上限 */
  maxTokens: number
  /** 最近更新时间（未配置时 null） */
  updatedAt: string | null
}

export interface UpdateAiSettingsRequest {
  baseUrl: string
  /** 留空时若已存在旧密钥则保持原密钥不覆盖；首次配置必填 */
  apiKey?: string
  model: string
  maxTokens?: number
}

/* ============ 申论卷与作答会话 DTO（F4-1 / F4-2 / F4-4 / F4-5 / F4-6） ============ */

export type EssayQuestionType = 'summary' | 'analysis' | 'execution' | 'essay'

export const ESSAY_QUESTION_TYPE_LABELS: Record<EssayQuestionType, string> = {
  summary: '归纳概括',
  analysis: '综合分析',
  execution: '贯彻执行',
  essay: '文章写作',
}

export type EssaySessionStatus = 'in_progress' | 'submitted'

export type EssaySampleCategory = 'excellent' | 'average' | 'low' | 'commentary'

export interface EssayGradeDetailDto {
  dimension: string
  score: number
  maxScore: number
  comment: string
}

export interface EssaySampleDto {
  id: number
  category: EssaySampleCategory
  content: string
  score: number | null
}

export interface AiGradeDto {
  id: number
  model: string
  score: number | null
  comment: string | null
  details: EssayGradeDetailDto[] | null
  createdAt: string
}

export interface AiReferenceAnswerDto {
  id: number
  model: string
  promptVersion: string
  content: string
  createdAt: string
}

export interface EssayPaperSummary {
  id: number
  sourceKey: string
  title: string
  year: number | null
  region: string | null
  paperType: string | null
  theme: string | null
  questionCount: number
}

export interface EssayQuestionDto {
  id: number
  qid: string
  sequence: number
  questionType: EssayQuestionType
  stem: RichContent
  wordLimit: number | null
  maxScore: number
  referenceAnswer: string | null
  samples: EssaySampleDto[]
  aiReferenceAnswers: AiReferenceAnswerDto[]
}

export interface EssayAnswerDto {
  id: number
  questionId: number
  contentText: string
  wordCount: number
  selfScore: number | null
  selfComment: string | null
  grades: AiGradeDto[]
  updatedAt: string
}

export interface EssaySessionSummary {
  id: number
  materialId: number
  paperTitle: string
  paperYear: number | null
  paperRegion: string | null
  totalMinutes: number
  elapsedMs: number
  status: EssaySessionStatus
  answeredCount: number
  questionCount: number
  createdAt: string
  submittedAt: string | null
}

export interface EssaySessionDetail {
  id: number
  paper: EssayPaperSummary
  material: RichContent
  totalMinutes: number
  elapsedMs: number
  status: EssaySessionStatus
  submittedAt: string | null
  questions: EssayQuestionDto[]
  answers: EssayAnswerDto[]
}

export interface CreateEssaySessionRequest {
  materialId: number
  /** 手选时长档（分钟，默认 150，合法 [15, 300]） */
  totalMinutes?: number
}

export interface SaveEssayAnswerRequest {
  questionId: number
  contentText: string
  elapsedMs?: number
}

export interface SelfEvaluateEssayRequest {
  questionId: number
  selfScore: number
  selfComment?: string
}

/* ============ 每日时政简报与个人申论素材 DTO（ADR-0015） ============ */

export type BriefScope = 'national' | 'hebei' | 'international' | 'ai'

export interface ShenlunAngleItem {
  /** 申论高频母题（如「新质生产力」「京津冀协同」「基层治理」） */
  theme: string
  /** 可直接套用的申论题型（如 ['归纳概括', '对策建议', '文章写作']） */
  questionTypes: string[]
  /** 可直接积累的切入角度与论证思路 */
  angle: string
  /** 可直接化用的规范表述或金句（可选） */
  quote?: string
}

export interface DailyBriefDto {
  id: number
  briefDate: string
  scope: BriefScope
  sourceKey: string
  title: string
  sourceName: string
  sourceUrl: string | null
  summary: string
  shenlunAngles: ShenlunAngleItem[]
  tags: string[]
  /** 入库任务类型：github_action_schedule / github_action_manual / antigravity_auto / antigravity_manual / manual_cli */
  taskSource: string | null
  /** 关联任务 ID（如 GitHub Actions Run ID） */
  taskId: string | null
  /** 关联任务日志链接 */
  taskUrl: string | null
  /** 当前用户是否已一键收藏进个人素材本 */
  collected: boolean
  createdAt: string
}

export interface DailyBriefListResponse {
  dates: string[]
  items: DailyBriefDto[]
}

export interface EssayNoteDto {
  id: number
  briefId: number | null
  title: string
  theme: string
  content: string
  sourceName: string | null
  sourceUrl: string | null
  personalNote: string | null
  createdAt: string
  updatedAt: string
}

export interface CreateEssayNoteRequest {
  briefId?: number | null
  title: string
  theme: string
  content: string
  sourceName?: string | null
  sourceUrl?: string | null
  personalNote?: string | null
}

export interface UpdateEssayNoteRequest {
  title?: string
  theme?: string
  content?: string
  personalNote?: string | null
}

/* ============ 受保护 HTTP 入库端点 DTO（/api/ingest/*） ============ */

export interface IngestEssayQuestionInput {
  qid: string
  sequence: number
  questionType: EssayQuestionType
  stem: RichContent
  wordLimit?: number | null
  maxScore?: number
  referenceAnswer?: string | null
  samples?: Array<{
    category: EssaySampleCategory
    content: string
    score?: number | null
  }>
}

export interface IngestEssayPaperInput {
  sourceKey: string
  title: string
  year?: number | null
  region?: string | null
  paperType?: string | null
  theme?: string | null
  material: RichContent
  questions: IngestEssayQuestionInput[]
}

export interface IngestEssayPapersRequest {
  papers: IngestEssayPaperInput[]
}

export interface IngestEssayPapersResponse {
  upsertedPapers: number
  upsertedQuestions: number
  upsertedSamples: number
}

export interface IngestDailyBriefInput {
  briefDate: string
  scope: BriefScope
  sourceKey: string
  title: string
  sourceName: string
  sourceUrl?: string | null
  summary: string
  shenlunAngles: ShenlunAngleItem[]
  tags?: string[]
  taskSource?: string | null
  taskId?: string | null
  taskUrl?: string | null
}

export interface IngestDailyBriefsRequest {
  items: IngestDailyBriefInput[]
  /** 整批默认任务来源（单条未传时回落至此） */
  taskSource?: string | null
  taskId?: string | null
  taskUrl?: string | null
}

export interface IngestDailyBriefsResponse {
  upserted: number
}
