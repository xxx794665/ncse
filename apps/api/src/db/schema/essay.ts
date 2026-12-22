import { index, integer, real, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'
import type {
  BriefScope,
  EssayGradeDetailDto,
  EssayQuestionType,
  EssaySampleCategory,
  EssaySessionStatus,
  RichContent,
  ShenlunAngleItem,
} from '@ncse/shared'
import { users } from './account'
import { subjects } from './content'
import { createdAt, updatedAt } from './common'

export type { EssaySampleCategory }
export type EssayGradeDetail = EssayGradeDetailDto

/** 申论卷（材料主体）：挂申论科目，sourceKey 为幂等导入自然键 */
export const essayMaterials = sqliteTable(
  'essay_materials',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    subjectId: integer('subject_id')
      .notNull()
      .references(() => subjects.id, { onDelete: 'cascade' }),
    /** 幂等入库自然键（如 2025-hebei-xianji） */
    sourceKey: text('source_key').notNull(),
    /** 申论卷标题 */
    title: text('title').notNull(),
    /** 材料富片段（文本为主，图片引用预留） */
    content: text('content', { mode: 'json' }).$type<RichContent>().notNull(),
    year: integer('year'),
    region: text('region'),
    paperType: text('paper_type'),
    /** 卷面主题摘要 */
    theme: text('theme'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex('essay_materials_source_key_uq').on(table.sourceKey),
    index('essay_materials_subject_year_idx').on(table.subjectId, table.year),
  ],
)

/** 申论题目：挂申论卷，qid 为全局唯一导入自然键 */
export const essayQuestions = sqliteTable(
  'essay_questions',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    materialId: integer('material_id').references(() => essayMaterials.id, { onDelete: 'cascade' }),
    qid: text('qid').notNull(),
    /** 卷内题序（1 起） */
    sequence: integer('sequence').notNull().default(1),
    /** 题型分类：归纳概括/综合分析/贯彻执行/文章写作 */
    questionType: text('question_type').notNull().default('summary').$type<EssayQuestionType>(),
    /** 题干富片段（作答要求） */
    stem: text('stem', { mode: 'json' }).$type<RichContent>().notNull(),
    /** 字数限制（可空） */
    wordLimit: integer('word_limit'),
    /** 题目满分分值 */
    maxScore: real('max_score').notNull().default(20),
    /** 官方/参考答案要点 */
    referenceAnswer: text('reference_answer'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex('essay_questions_qid_uq').on(table.qid),
    index('essay_questions_material_seq_idx').on(table.materialId, table.sequence),
  ],
)

/** 申论作答会话：以申论卷为单位支持限时、计时累计、跨设备续做与多轮练习历史 */
export const essaySessions = sqliteTable(
  'essay_sessions',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    materialId: integer('material_id')
      .notNull()
      .references(() => essayMaterials.id, { onDelete: 'cascade' }),
    totalMinutes: integer('total_minutes').notNull().default(150),
    elapsedMs: integer('elapsed_ms').notNull().default(0),
    status: text('status').notNull().default('in_progress').$type<EssaySessionStatus>(),
    submittedAt: text('submitted_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [index('essay_sessions_user_status_idx').on(table.userId, table.status)],
)

/** 申论作答：挂作答会话（session + question 唯一），保留多轮作答历史与自评字段 */
export const essayAnswers = sqliteTable(
  'essay_answers',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    sessionId: integer('session_id')
      .notNull()
      .references(() => essaySessions.id, { onDelete: 'cascade' }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    questionId: integer('question_id')
      .notNull()
      .references(() => essayQuestions.id, { onDelete: 'cascade' }),
    /** 最终作答文本（用户键入或未来校对后的手写识别文本） */
    contentText: text('content_text').notNull().default(''),
    /** 非空白字数统计（后端口径定格） */
    wordCount: integer('word_count').notNull().default(0),
    /** 对照自评分数与评语（F4-2） */
    selfScore: real('self_score'),
    selfComment: text('self_comment'),
    /** 手写稿照片 R2 路径（F4-7 预留） */
    imagePath: text('image_path'),
    /** 手写识别文本（F4-7 预留） */
    handwrittenText: text('handwritten_text'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex('essay_answers_session_question_uq').on(table.sessionId, table.questionId),
    index('essay_answers_user_question_idx').on(table.userId, table.questionId),
  ],
)

/** AI 批改结果：每作答可多次批改（append-only 历史） */
export const aiGrades = sqliteTable(
  'ai_grades',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    answerId: integer('answer_id')
      .notNull()
      .references(() => essayAnswers.id, { onDelete: 'cascade' }),
    model: text('model').notNull(),
    score: real('score'),
    comment: text('comment'),
    details: text('details', { mode: 'json' }).$type<EssayGradeDetailDto[]>(),
    createdAt: createdAt(),
  },
  (table) => [index('ai_grades_answer_idx').on(table.answerId)],
)

/** AI 参考答案：挂题目、版本化 append-only 留存（F4-5） */
export const aiReferenceAnswers = sqliteTable(
  'ai_reference_answers',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    questionId: integer('question_id')
      .notNull()
      .references(() => essayQuestions.id, { onDelete: 'cascade' }),
    model: text('model').notNull(),
    promptVersion: text('prompt_version').notNull(),
    content: text('content').notNull(),
    createdAt: createdAt(),
  },
  (table) => [index('ai_ref_answers_question_idx').on(table.questionId)],
)

/** 范文库：挂申论题目，同题可挂多篇不同类别的范文 */
export const essaySamples = sqliteTable(
  'essay_samples',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    questionId: integer('question_id')
      .notNull()
      .references(() => essayQuestions.id, { onDelete: 'cascade' }),
    category: text('category').notNull().$type<EssaySampleCategory>(),
    content: text('content').notNull(),
    score: real('score'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [index('essay_samples_question_idx').on(table.questionId)],
)

/** 每日时政简报：国内及河北省公考高度相关时政、政策文件及申论切入角度（ADR-0015） */
export const dailyBriefs = sqliteTable(
  'daily_briefs',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    /** 北京日期 YYYY-MM-DD */
    briefDate: text('brief_date').notNull(),
    /** 范围：国内 national / 河北 hebei */
    scope: text('scope').notNull().$type<BriefScope>(),
    /** 幂等入库自然键 */
    sourceKey: text('source_key').notNull(),
    title: text('title').notNull(),
    sourceName: text('source_name').notNull(),
    sourceUrl: text('source_url'),
    summary: text('summary').notNull(),
    /** 可直接积累的申论切入角度列表 */
    shenlunAngles: text('shenlun_angles', { mode: 'json' }).$type<ShenlunAngleItem[]>().notNull(),
    /** 关键词标签 */
    tags: text('tags', { mode: 'json' }).$type<string[]>().notNull(),
    /** 入库任务来源（如 github_action_schedule / github_action_manual / antigravity_manual） */
    taskSource: text('task_source'),
    /** 关联任务 ID（如 GitHub Actions Run ID） */
    taskId: text('task_id'),
    /** 关联任务日志链接 */
    taskUrl: text('task_url'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex('daily_briefs_source_key_uq').on(table.sourceKey),
    index('daily_briefs_date_scope_idx').on(table.briefDate, table.scope),
  ],
)

/** 个人申论素材本：用户从每日时政一键收藏或手记的可复用素材（ADR-0015） */
export const essayNotes = sqliteTable(
  'essay_notes',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** 来源时政简报（手写素材为 null） */
    briefId: integer('brief_id').references(() => dailyBriefs.id, { onDelete: 'set null' }),
    title: text('title').notNull(),
    theme: text('theme').notNull(),
    content: text('content').notNull(),
    sourceName: text('source_name'),
    sourceUrl: text('source_url'),
    personalNote: text('personal_note'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex('essay_notes_user_brief_uq').on(table.userId, table.briefId),
    index('essay_notes_user_theme_idx').on(table.userId, table.theme),
  ],
)
