import { useEffect, useMemo, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate, useParams } from 'react-router-dom'
import {
  ArrowLeft,
  BookOpen,
  CheckCircle2,
  Save,
  Send,
  Sparkles,
  Timer,
} from 'lucide-react'
import { ESSAY_QUESTION_TYPE_LABELS } from '@ncse/shared'
import type { EssaySessionDetail } from '@ncse/shared'
import {
  ApiError,
  fetchEssaySessionApi,
  generateAiReferenceApi,
  gradeEssayAnswerApi,
  saveEssayAnswerApi,
  selfEvaluateEssayApi,
  submitEssaySessionApi,
} from '../../api'
import {
  Button,
  Card,
  EmptyPlaceholder,
  Input,
  RichContentRenderer,
  Tag,
  Textarea,
} from '../../components'
import './shenlun-session.css'

const SAMPLE_CATEGORY_LABELS = {
  excellent: '高分范文',
  average: '中档范文',
  low: '低分警示',
  commentary: '名师点评',
} as const

function parseSessionId(raw: string | undefined): number | null {
  if (raw === undefined || !/^\d+$/.test(raw)) return null
  const value = Number(raw)
  return Number.isSafeInteger(value) && value > 0 ? value : null
}

function countNonWhitespace(text: string): number {
  return text.replace(/\s+/g, '').length
}

function formatMinutesSeconds(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000))
  const m = Math.floor(totalSec / 60)
  const s = totalSec % 60
  return `${String(m)}:${String(s).padStart(2, '0')}`
}

function ShenlunSessionWorkspace({ detail }: { detail: EssaySessionDetail }) {
  const queryClient = useQueryClient()
  const [activeIndex, setActiveIndex] = useState(0)
  const [drafts, setDrafts] = useState<Map<number, string>>(() => {
    const map = new Map<number, string>()
    for (const a of detail.answers) map.set(a.questionId, a.contentText)
    return map
  })
  const [selfScores, setSelfScores] = useState<Map<number, string>>(() => {
    const map = new Map<number, string>()
    for (const a of detail.answers) {
      if (a.selfScore !== null) map.set(a.questionId, String(a.selfScore))
    }
    return map
  })
  const [selfComments, setSelfComments] = useState<Map<number, string>>(() => {
    const map = new Map<number, string>()
    for (const a of detail.answers) {
      if (a.selfComment !== null) map.set(a.questionId, a.selfComment)
    }
    return map
  })
  const [showReference, setShowReference] = useState(detail.status === 'submitted')
  const [feedback, setFeedback] = useState<{ tone: 'success' | 'error'; text: string } | null>(null)

  // 计时器：页面可见时每秒推进，提交或保存草稿时携带 elapsedMs
  const [elapsedMs, setElapsedMs] = useState(detail.elapsedMs)
  const elapsedRef = useRef(elapsedMs)
  useEffect(() => {
    elapsedRef.current = elapsedMs
  }, [elapsedMs])

  useEffect(() => {
    if (detail.status !== 'in_progress') return
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        setElapsedMs((prev) => prev + 1000)
      }
    }, 1000)
    return () => window.clearInterval(timer)
  }, [detail.status])

  const currentQuestion = detail.questions[activeIndex]
  const answerByQuestionId = useMemo(
    () => new Map(detail.answers.map((a) => [a.questionId, a])),
    [detail.answers],
  )
  const currentAnswerRow = currentQuestion ? answerByQuestionId.get(currentQuestion.id) : undefined
  const currentText = currentQuestion ? (drafts.get(currentQuestion.id) ?? '') : ''
  const wordCount = countNonWhitespace(currentText)
  const wordLimit = currentQuestion?.wordLimit ?? null
  const isOverLimit = wordLimit !== null && wordCount > wordLimit

  const sessionQueryKey = ['essay', 'session', detail.id] as const

  const saveMutation = useMutation({
    mutationFn: (payload: { questionId: number; contentText: string }) =>
      saveEssayAnswerApi(detail.id, { ...payload, elapsedMs: elapsedRef.current }),
    onSuccess: () => {
      setFeedback({ tone: 'success', text: '草稿已保存' })
      void queryClient.invalidateQueries({ queryKey: sessionQueryKey })
    },
    onError: (err) => {
      setFeedback({
        tone: 'error',
        text: err instanceof ApiError ? err.message : '保存草稿失败，请重试',
      })
    },
  })

  const selfEvalMutation = useMutation({
    mutationFn: (payload: { questionId: number; selfScore: number; selfComment?: string }) =>
      selfEvaluateEssayApi(detail.id, payload),
    onSuccess: () => {
      setFeedback({ tone: 'success', text: '自评已保存' })
      void queryClient.invalidateQueries({ queryKey: sessionQueryKey })
    },
    onError: (err) => {
      setFeedback({
        tone: 'error',
        text: err instanceof ApiError ? err.message : '保存自评失败',
      })
    },
  })

  const gradeMutation = useMutation({
    mutationFn: async (questionId: number) => {
      // 批改前先自动落盘当前草稿，确保 AI 批改的是最新作答
      await saveEssayAnswerApi(detail.id, {
        questionId,
        contentText: drafts.get(questionId) ?? '',
        elapsedMs: elapsedRef.current,
      })
      return gradeEssayAnswerApi(detail.id, questionId)
    },
    onSuccess: () => {
      setFeedback({ tone: 'success', text: 'AI 批改已完成，可在下方查看分维度反馈' })
      void queryClient.invalidateQueries({ queryKey: sessionQueryKey })
    },
    onError: (err) => {
      setFeedback({
        tone: 'error',
        text: err instanceof ApiError ? err.message : 'AI 批改失败，请检查「应用设置 → AI 设置」',
      })
    },
  })

  const aiRefMutation = useMutation({
    mutationFn: (questionId: number) => generateAiReferenceApi(questionId),
    onSuccess: () => {
      setShowReference(true)
      setFeedback({ tone: 'success', text: 'AI 参考答案已生成' })
      void queryClient.invalidateQueries({ queryKey: sessionQueryKey })
    },
    onError: (err) => {
      setFeedback({
        tone: 'error',
        text: err instanceof ApiError ? err.message : '生成 AI 参考答案失败',
      })
    },
  })

  const submitMutation = useMutation({
    mutationFn: async () => {
      if (currentQuestion) {
        await saveEssayAnswerApi(detail.id, {
          questionId: currentQuestion.id,
          contentText: drafts.get(currentQuestion.id) ?? '',
          elapsedMs: elapsedRef.current,
        })
      }
      return submitEssaySessionApi(detail.id)
    },
    onSuccess: (next) => {
      queryClient.setQueryData(sessionQueryKey, next)
      void queryClient.invalidateQueries({ queryKey: ['essay', 'sessions'] })
      setShowReference(true)
      setFeedback({ tone: 'success', text: '已交卷定格，可对照参考答案自评或发起 AI 批改' })
    },
  })

  if (!currentQuestion) {
    return (
      <EmptyPlaceholder
        title="该申论卷暂无题目"
        description="请检查申论卷导入数据是否包含题目。"
      />
    )
  }

  const remainingMs = Math.max(0, detail.totalMinutes * 60_000 - elapsedMs)

  return (
    <div className="essay-ws">
      <header className="essay-ws__head">
        <div className="essay-ws__head-left">
          <Link to="/shenlun" className="essay-ws__back">
            <ArrowLeft aria-hidden="true" />
            <span>返回申论</span>
          </Link>
          <h1 className="essay-ws__title">{detail.paper.title}</h1>
          <Tag tone={detail.status === 'submitted' ? 'success' : 'primary'}>
            {detail.status === 'submitted' ? '已交卷' : '作答中'}
          </Tag>
        </div>
        <div className="essay-ws__head-right">
          <Tag tone={remainingMs === 0 ? 'danger' : 'muted'} icon={Timer}>
            剩余 {formatMinutesSeconds(remainingMs)}
          </Tag>
          {detail.status === 'in_progress' && (
            <Button
              size="sm"
              icon={<Send aria-hidden="true" />}
              loading={submitMutation.isPending}
              onClick={() => submitMutation.mutate()}
            >
              交卷定格
            </Button>
          )}
        </div>
      </header>

      {feedback && (
        <p className={`essay-ws__banner essay-ws__banner--${feedback.tone}`} role="status">
          {feedback.text}
        </p>
      )}

      <div className="essay-ws__split">
        <section className="essay-ws__material-pane" aria-label="给定材料">
          <Card title="给定材料" className="essay-ws__material-card">
            <RichContentRenderer content={detail.material} variant="material" />
          </Card>
        </section>

        <section className="essay-ws__work-pane" aria-label="作答与批改区">
          <div className="essay-ws__q-tabs" role="tablist" aria-label="题目切换">
            {detail.questions.map((q, idx) => (
              <button
                key={q.id}
                type="button"
                role="tab"
                aria-selected={idx === activeIndex}
                className={`essay-ws__q-tab${idx === activeIndex ? ' is-active' : ''}`}
                onClick={() => {
                  setActiveIndex(idx)
                  setFeedback(null)
                }}
              >
                第 {q.sequence} 题 · {ESSAY_QUESTION_TYPE_LABELS[q.questionType]}
              </button>
            ))}
          </div>

          <Card
            title={`第 ${currentQuestion.sequence} 题`}
            extra={
              <div className="essay-ws__q-meta">
                <Tag tone="primary">{ESSAY_QUESTION_TYPE_LABELS[currentQuestion.questionType]}</Tag>
                <Tag tone="muted">{currentQuestion.maxScore} 分</Tag>
                {wordLimit !== null && <Tag tone="info">限 {wordLimit} 字</Tag>}
              </div>
            }
          >
            <div className="essay-ws__stem">
              <RichContentRenderer content={currentQuestion.stem} variant="stem" />
            </div>

            <Textarea
              label="作答区"
              rows={currentQuestion.questionType === 'essay' ? 16 : 9}
              value={currentText}
              onChange={(e) => {
                const value = e.target.value
                setDrafts((prev) => {
                  const next = new Map(prev)
                  next.set(currentQuestion.id, value)
                  return next
                })
              }}
              placeholder="在此输入你的作答，支持随时保存草稿…"
            />

            <div className="essay-ws__editor-foot">
              <span className={`essay-ws__wordcount${isOverLimit ? ' is-over' : ''}`}>
                当前字数：{wordCount}
                {wordLimit !== null ? ` / ${wordLimit} 字${isOverLimit ? '（已超限）' : ''}` : ' 字'}
              </span>
              <div className="essay-ws__editor-btns">
                <Button
                  size="sm"
                  variant="secondary"
                  icon={<Save aria-hidden="true" />}
                  loading={saveMutation.isPending}
                  onClick={() =>
                    saveMutation.mutate({ questionId: currentQuestion.id, contentText: currentText })
                  }
                >
                  保存草稿
                </Button>
                <Button
                  size="sm"
                  icon={<Sparkles aria-hidden="true" />}
                  loading={gradeMutation.isPending}
                  disabled={wordCount === 0}
                  onClick={() => gradeMutation.mutate(currentQuestion.id)}
                >
                  AI 批改
                </Button>
              </div>
            </div>
          </Card>

          <Card
            title="对照自评"
            extra={
              currentAnswerRow?.selfScore !== null && currentAnswerRow?.selfScore !== undefined ? (
                <Tag tone="success" icon={CheckCircle2}>
                  自评 {currentAnswerRow.selfScore} / {currentQuestion.maxScore}
                </Tag>
              ) : undefined
            }
          >
            <div className="essay-ws__self-eval">
              <Input
                label={`自评分（0–${currentQuestion.maxScore}）`}
                type="number"
                step="0.5"
                min={0}
                max={currentQuestion.maxScore}
                value={selfScores.get(currentQuestion.id) ?? ''}
                onChange={(e) => {
                  const val = e.target.value
                  setSelfScores((prev) => new Map(prev).set(currentQuestion.id, val))
                }}
              />
              <Input
                label="自评反思（选填）"
                value={selfComments.get(currentQuestion.id) ?? ''}
                onChange={(e) => {
                  const val = e.target.value
                  setSelfComments((prev) => new Map(prev).set(currentQuestion.id, val))
                }}
                placeholder="对照参考答案记下漏掉的踩分点"
              />
              <Button
                size="sm"
                variant="secondary"
                loading={selfEvalMutation.isPending}
                onClick={() => {
                  const parsed = Number(selfScores.get(currentQuestion.id) ?? '')
                  if (!Number.isFinite(parsed) || parsed < 0 || parsed > currentQuestion.maxScore) {
                    setFeedback({
                      tone: 'error',
                      text: `请输入 0 到 ${currentQuestion.maxScore} 之间的自评分`,
                    })
                    return
                  }
                  selfEvalMutation.mutate({
                    questionId: currentQuestion.id,
                    selfScore: parsed,
                    selfComment: selfComments.get(currentQuestion.id) ?? '',
                  })
                }}
              >
                保存自评
              </Button>
            </div>
          </Card>

          {(currentAnswerRow?.grades.length ?? 0) > 0 && (
            <Card title="AI 批改反馈">
              <div className="essay-ws__grades">
                {currentAnswerRow?.grades.map((grade) => (
                  <div key={grade.id} className="essay-ws__grade-item">
                    <div className="essay-ws__grade-head">
                      <Tag tone="primary">{grade.model}</Tag>
                      {grade.score !== null && (
                        <Tag tone="success">
                          得分 {grade.score} / {currentQuestion.maxScore}
                        </Tag>
                      )}
                    </div>
                    {grade.comment && <p className="essay-ws__pre">{grade.comment}</p>}
                    {grade.details && grade.details.length > 0 && (
                      <ul className="essay-ws__grade-dims">
                        {grade.details.map((dim, idx) => (
                          <li key={`${grade.id}-d-${String(idx)}`}>
                            <strong>
                              {dim.dimension}（{dim.score}/{dim.maxScore}）：
                            </strong>
                            <span>{dim.comment}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                ))}
              </div>
            </Card>
          )}

          <Card
            title="参考答案 · AI 示范 · 挂题范文"
            extra={
              <div className="essay-ws__ref-ops">
                <Button
                  size="sm"
                  variant="ghost"
                  icon={<BookOpen aria-hidden="true" />}
                  onClick={() => setShowReference((prev) => !prev)}
                >
                  {showReference ? '收起对照' : '展开对照'}
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  icon={<Sparkles aria-hidden="true" />}
                  loading={aiRefMutation.isPending}
                  onClick={() => aiRefMutation.mutate(currentQuestion.id)}
                >
                  生成 AI 参考答案
                </Button>
              </div>
            }
          >
            {showReference ? (
              <div className="essay-ws__refs">
                <div>
                  <h3 className="essay-ws__subhead">参考答案要点</h3>
                  <p className="essay-ws__pre">
                    {currentQuestion.referenceAnswer || '本题暂未录入参考答案要点，可点击右上角生成 AI 参考答案。'}
                  </p>
                </div>

                {currentQuestion.aiReferenceAnswers.length > 0 && (
                  <div>
                    <h3 className="essay-ws__subhead">AI 参考答案</h3>
                    {currentQuestion.aiReferenceAnswers.map((ref) => (
                      <div key={ref.id} className="essay-ws__ref-box">
                        <div className="essay-ws__grade-head">
                          <Tag tone="info">{ref.model}</Tag>
                          <Tag tone="muted">{ref.promptVersion}</Tag>
                        </div>
                        <p className="essay-ws__pre">{ref.content}</p>
                      </div>
                    ))}
                  </div>
                )}

                {currentQuestion.samples.length > 0 && (
                  <div>
                    <h3 className="essay-ws__subhead">挂题范文</h3>
                    {currentQuestion.samples.map((sample) => (
                      <div key={sample.id} className="essay-ws__ref-box">
                        <div className="essay-ws__grade-head">
                          <Tag tone="primary">{SAMPLE_CATEGORY_LABELS[sample.category]}</Tag>
                          {sample.score !== null && <Tag tone="success">{sample.score} 分</Tag>}
                        </div>
                        <p className="essay-ws__pre">{sample.content}</p>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ) : (
              <p className="essay-ws__muted">作答期间默认收起，点击「展开对照」随时查看。</p>
            )}
          </Card>
        </section>
      </div>
    </div>
  )
}

export function ShenlunSessionPage() {
  const { id } = useParams()
  const navigate = useNavigate()
  const sessionId = parseSessionId(id)

  const query = useQuery({
    queryKey: ['essay', 'session', sessionId],
    queryFn: () => fetchEssaySessionApi(sessionId!),
    enabled: sessionId !== null,
    staleTime: 30_000,
  })

  if (sessionId === null) {
    return (
      <EmptyPlaceholder
        title="申论会话不存在"
        description="会话编号无效。"
        actionLabel="返回申论"
        onAction={() => navigate('/shenlun')}
      />
    )
  }

  if (query.isPending) {
    return <p className="essay-ws__muted">正在加载申论作答会话…</p>
  }

  if (query.isError || !query.data) {
    return (
      <EmptyPlaceholder
        title="加载申论会话失败"
        description={query.error instanceof ApiError ? query.error.message : '会话不存在或无权访问'}
        actionLabel="返回申论"
        onAction={() => navigate('/shenlun')}
      />
    )
  }

  return <ShenlunSessionWorkspace key={query.data.id} detail={query.data} />
}
