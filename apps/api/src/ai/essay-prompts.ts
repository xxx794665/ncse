import {
  ESSAY_QUESTION_TYPE_LABELS,
  type EssayGradeDetailDto,
  type EssayQuestionType,
  type RichContent,
} from '@ncse/shared'
import type { ChatMessage } from './client'

/** 申论方法论提示词版本（后续接入自定义申论 skill 时整包替换并递增版本号） */
export const ESSAY_PROMPT_VERSION = 'v1-hebei-national'

/** 富片段展平为纯文本供 LLM 消费 */
export function richContentToPlainText(content: RichContent): string {
  return content
    .map((seg) => (seg.type === 'text' ? seg.text : `[图片: ${seg.alt ?? seg.path}]`))
    .join('\n')
    .trim()
}

export interface EssayPromptInput {
  paperTitle: string
  materialText: string
  questionType: EssayQuestionType
  stemText: string
  wordLimit: number | null
  maxScore: number
  referenceAnswer: string | null
  userAnswer?: string
}

/** 构造申论 AI 批改提示词（国考及河北省考联考阅卷口径，四维打分 JSON） */
export function buildEssayGradeMessages(input: EssayPromptInput): ChatMessage[] {
  const typeLabel = ESSAY_QUESTION_TYPE_LABELS[input.questionType]
  const system = [
    '你是资深公务员考试（国考及河北省考联考）申论阅卷专家。',
    '请严格依据给定材料、作答要求和评分参考，对考生作答进行客观、犀利、可落地的批改。',
    '只输出一个合法 JSON 对象，不要包含额外前后缀说明，结构如下：',
    '{"score": 总分数字, "comment": "总体评价与提分建议（200-400字）", "details": [{"dimension": "要点覆盖", "score": 得分, "maxScore": 满分, "comment": "具体漏点与命中点"}, {"dimension": "逻辑与条理", "score": 得分, "maxScore": 满分, "comment": "..."}, {"dimension": "语言规范", "score": 得分, "maxScore": 满分, "comment": "..."}, {"dimension": "字数与格式", "score": 得分, "maxScore": 满分, "comment": "..."}]}',
    `四维 maxScore 之和必须等于题目满分 ${input.maxScore}，score 为四维得分之和。`,
  ].join('\n')

  const user = [
    `【申论卷】${input.paperTitle}`,
    `【题型】${typeLabel}　【满分】${input.maxScore} 分　【字数要求】${input.wordLimit ? `不超过 ${input.wordLimit} 字` : '按题干要求'}`,
    `【给定材料】\n${input.materialText}`,
    `【作答要求】\n${input.stemText}`,
    input.referenceAnswer ? `【参考答案要点】\n${input.referenceAnswer}` : '',
    `【考生作答】\n${input.userAnswer ?? ''}`,
  ]
    .filter(Boolean)
    .join('\n\n')

  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ]
}

/** 构造申论 AI 参考答案提示词 */
export function buildEssayReferenceMessages(input: EssayPromptInput): ChatMessage[] {
  const typeLabel = ESSAY_QUESTION_TYPE_LABELS[input.questionType]
  const system = [
    '你是资深公务员考试（国考及河北省考联考）申论名师。',
    '请严格紧扣给定材料与题干要求，撰写可直接对照背诵的高分示范作答：',
    '- 归纳概括/综合分析：分条列点、前置总括词、忠于材料规范表达；',
    '- 贯彻执行：补齐公文/应用文规范格式（标题、称谓、正文层次、落款）；',
    '- 文章写作：立意紧扣材料主旨，标题亮眼，结构清晰（总-分-总），兼顾政策高度与河北/基层实践案例。',
    '严格控制字数在要求范围内，并在文末用 2-3 行简要列出「采分要点提示」。',
  ].join('\n')

  const user = [
    `【申论卷】${input.paperTitle}`,
    `【题型】${typeLabel}　【满分】${input.maxScore} 分　【字数要求】${input.wordLimit ? `${input.wordLimit} 字以内` : '按题干要求'}`,
    `【给定材料】\n${input.materialText}`,
    `【作答要求】\n${input.stemText}`,
    input.referenceAnswer ? `【已有要点参考（请在此基础上完善规范表达）】\n${input.referenceAnswer}` : '',
  ]
    .filter(Boolean)
    .join('\n\n')

  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ]
}

export interface ParsedGradeResult {
  score: number | null
  comment: string
  details: EssayGradeDetailDto[] | null
}

/** 从模型输出中容错解析批改 JSON；无法解析时降级保留原文评语不丢反馈 */
export function parseEssayGradeOutput(raw: string, maxScore: number): ParsedGradeResult {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw)
  const candidate = (fenced ? fenced[1] : raw).trim()
  const jsonStart = candidate.indexOf('{')
  const jsonEnd = candidate.lastIndexOf('}')
  if (jsonStart !== -1 && jsonEnd > jsonStart) {
    try {
      const parsed = JSON.parse(candidate.slice(jsonStart, jsonEnd + 1)) as Record<string, unknown>
      const rawScore = typeof parsed.score === 'number' && Number.isFinite(parsed.score) ? parsed.score : null
      const score = rawScore === null ? null : Math.min(Math.max(rawScore, 0), maxScore)
      const comment = typeof parsed.comment === 'string' && parsed.comment.trim() ? parsed.comment.trim() : raw
      let details: EssayGradeDetailDto[] | null = null
      if (Array.isArray(parsed.details)) {
        const cleaned: EssayGradeDetailDto[] = []
        for (const item of parsed.details) {
          if (typeof item !== 'object' || item === null) continue
          const obj = item as Record<string, unknown>
          if (
            typeof obj.dimension === 'string' &&
            typeof obj.score === 'number' &&
            typeof obj.maxScore === 'number' &&
            typeof obj.comment === 'string'
          ) {
            cleaned.push({
              dimension: obj.dimension,
              score: obj.score,
              maxScore: obj.maxScore,
              comment: obj.comment,
            })
          }
        }
        if (cleaned.length > 0) details = cleaned
      }
      return { score, comment, details }
    } catch {
      // 降级为原文评语
    }
  }
  return { score: null, comment: raw, details: null }
}
