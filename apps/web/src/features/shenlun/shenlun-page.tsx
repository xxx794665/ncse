import { useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from 'react-router-dom'
import {
  Bookmark,
  BookmarkCheck,
  ExternalLink,
  PenLine,
  Plus,
  Trash2,
} from 'lucide-react'
import type { BriefScope, DailyBriefDto, EssayNoteDto, EssayPaperSummary } from '@ncse/shared'
import type { TagTone } from '../../components'
import {
  ApiError,
  createEssayNoteApi,
  createEssaySessionApi,
  deleteEssayNoteApi,
  fetchDailyBriefsApi,
  fetchEssayNotesApi,
  fetchEssayPapersApi,
  fetchEssaySessionsApi,
  updateEssayNoteApi,
} from '../../api'
import { Button, Card, EmptyPlaceholder, Input, Modal, Select, Tag, Textarea } from '../../components'
import './shenlun.css'

type ShenlunTab = 'papers' | 'briefs' | 'materials'

const DURATION_OPTIONS = [60, 90, 120, 150] as const

function formatShortDate(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return new Intl.DateTimeFormat('zh-CN', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date)
}

function PapersTab() {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [regionFilter, setRegionFilter] = useState('')
  const [selectedPaper, setSelectedPaper] = useState<EssayPaperSummary | null>(null)
  const [totalMinutes, setTotalMinutes] = useState<number>(150)

  const papersQuery = useQuery({
    queryKey: ['essay', 'papers'],
    queryFn: () => fetchEssayPapersApi(),
    staleTime: 30_000,
  })
  const sessionsQuery = useQuery({
    queryKey: ['essay', 'sessions'],
    queryFn: fetchEssaySessionsApi,
    staleTime: 30_000,
  })

  const startMutation = useMutation({
    mutationFn: createEssaySessionApi,
    onSuccess: (detail) => {
      void queryClient.invalidateQueries({ queryKey: ['essay', 'sessions'] })
      setSelectedPaper(null)
      navigate(`/shenlun/sessions/${String(detail.id)}`)
    },
  })

  const regions = useMemo(() => {
    const set = new Set<string>()
    for (const p of papersQuery.data ?? []) {
      if (p.region) set.add(p.region)
    }
    return [...set]
  }, [papersQuery.data])

  const filteredPapers = useMemo(() => {
    const list = papersQuery.data ?? []
    if (!regionFilter) return list
    return list.filter((p) => p.region === regionFilter)
  }, [papersQuery.data, regionFilter])

  return (
    <div className="shenlun-stack">
      {(sessionsQuery.data?.length ?? 0) > 0 && (
        <section className="shenlun-section">
          <h2 className="shenlun-section__title">我的作答记录</h2>
          <div className="shenlun-grid">
            {sessionsQuery.data?.map((session) => (
              <Card
                key={session.id}
                title={session.paperTitle}
                extra={
                  <Tag tone={session.status === 'submitted' ? 'success' : 'primary'}>
                    {session.status === 'submitted' ? '已交卷' : '进行中'}
                  </Tag>
                }
              >
                <p className="shenlun-meta">
                  已答 {session.answeredCount}/{session.questionCount} 题 · 限时 {session.totalMinutes} 分钟 ·{' '}
                  {formatShortDate(session.createdAt)}
                </p>
                <div className="shenlun-card-actions">
                  <Button
                    size="sm"
                    variant={session.status === 'submitted' ? 'secondary' : 'primary'}
                    onClick={() => navigate(`/shenlun/sessions/${String(session.id)}`)}
                  >
                    {session.status === 'submitted' ? '回看与批改' : '继续作答'}
                  </Button>
                </div>
              </Card>
            ))}
          </div>
        </section>
      )}

      <section className="shenlun-section">
        <div className="shenlun-section__bar">
          <h2 className="shenlun-section__title">申论真题卷</h2>
          {regions.length > 0 && (
            <div className="shenlun-filter-pills">
              <button
                type="button"
                className={`shenlun-pill${regionFilter === '' ? ' is-active' : ''}`}
                onClick={() => setRegionFilter('')}
              >
                全部地区
              </button>
              {regions.map((region) => (
                <button
                  key={region}
                  type="button"
                  className={`shenlun-pill${regionFilter === region ? ' is-active' : ''}`}
                  onClick={() => setRegionFilter(region)}
                >
                  {region}
                </button>
              ))}
            </div>
          )}
        </div>

        {papersQuery.isPending && <p className="shenlun-muted">正在加载申论卷…</p>}
        {papersQuery.isError && (
          <p className="shenlun-error" role="alert">
            {papersQuery.error instanceof ApiError ? papersQuery.error.message : '加载申论卷失败'}
          </p>
        )}
        {papersQuery.data && filteredPapers.length === 0 && (
          <EmptyPlaceholder
            title="暂无申论卷"
            description="可通过 tools/importer 的 essay 子命令或 /api/ingest/essay-papers 导入申论真题。"
          />
        )}
        {filteredPapers.length > 0 && (
          <div className="shenlun-grid">
            {filteredPapers.map((paper) => (
              <Card
                key={paper.id}
                title={paper.title}
                extra={<Tag tone="muted">{paper.questionCount} 题</Tag>}
              >
                <div className="shenlun-tags">
                  {paper.year && <Tag tone="info">{paper.year} 年</Tag>}
                  {paper.region && <Tag tone="primary">{paper.region}</Tag>}
                  {paper.paperType && <Tag tone="muted">{paper.paperType}</Tag>}
                </div>
                {paper.theme && <p className="shenlun-paper-theme">主题：{paper.theme}</p>}
                <div className="shenlun-card-actions">
                  <Button
                    size="sm"
                    icon={<PenLine aria-hidden="true" />}
                    onClick={() => {
                      setSelectedPaper(paper)
                      setTotalMinutes(150)
                    }}
                  >
                    开始作答
                  </Button>
                </div>
              </Card>
            ))}
          </div>
        )}
      </section>

      <Modal
        open={selectedPaper !== null}
        onClose={() => {
          if (!startMutation.isPending) setSelectedPaper(null)
        }}
        title="选择作答时长"
        footer={
          <>
            <Button
              variant="ghost"
              disabled={startMutation.isPending}
              onClick={() => setSelectedPaper(null)}
            >
              取消
            </Button>
            <Button
              loading={startMutation.isPending}
              onClick={() => {
                if (selectedPaper) {
                  startMutation.mutate({ materialId: selectedPaper.id, totalMinutes })
                }
              }}
            >
              进入作答
            </Button>
          </>
        }
      >
        <p className="shenlun-modal-paper">{selectedPaper?.title}</p>
        <div className="shenlun-duration-group" role="radiogroup" aria-label="作答时长">
          {DURATION_OPTIONS.map((mins) => (
            <button
              key={mins}
              type="button"
              role="radio"
              aria-checked={totalMinutes === mins}
              className={`shenlun-duration-btn${totalMinutes === mins ? ' is-active' : ''}`}
              onClick={() => setTotalMinutes(mins)}
            >
              {mins} 分钟
            </button>
          ))}
        </div>
        {startMutation.isError && (
          <p className="shenlun-error" role="alert">
            {startMutation.error instanceof ApiError ? startMutation.error.message : '创建会话失败'}
          </p>
        )}
      </Modal>
    </div>
  )
}

const SCOPE_META: Record<BriefScope, { label: string; tone: TagTone }> = {
  hebei: { label: '河北', tone: 'warning' },
  national: { label: '国内', tone: 'primary' },
  international: { label: '国际', tone: 'info' },
  ai: { label: 'AI', tone: 'success' },
}

const TASK_SOURCE_META: Record<string, { label: string; tone: TagTone }> = {
  github_action_schedule: { label: 'GitHub Action 定时', tone: 'info' },
  github_action_manual: { label: 'GitHub Action 手动', tone: 'primary' },
  antigravity_auto: { label: 'Antigravity 定时', tone: 'success' },
  antigravity_manual: { label: 'Antigravity 手动补跑', tone: 'success' },
  manual_cli: { label: '本地 CLI 补跑', tone: 'warning' },
}

function getTaskSourceMeta(source: string | null): { label: string; tone: TagTone } {
  if (!source) return { label: '历史入库', tone: 'muted' }
  return TASK_SOURCE_META[source] ?? { label: source, tone: 'muted' }
}

function BriefsTab() {
  const queryClient = useQueryClient()
  const [selectedDate, setSelectedDate] = useState<string>('')
  const [scope, setScope] = useState<'all' | BriefScope>('all')
  const [notice, setNotice] = useState<string | null>(null)

  const briefsQuery = useQuery({
    queryKey: ['briefs', selectedDate, scope],
    queryFn: () => fetchDailyBriefsApi({ date: selectedDate || undefined, scope }),
    staleTime: 30_000,
  })

  const collectMutation = useMutation({
    mutationFn: (brief: DailyBriefDto) => createEssayNoteApi({ briefId: brief.id }),
    onSuccess: (_note, brief) => {
      setNotice(`已将「${brief.title}」收进个人申论素材本`)
      void queryClient.invalidateQueries({ queryKey: ['briefs'] })
      void queryClient.invalidateQueries({ queryKey: ['materials'] })
    },
  })

  const dates = briefsQuery.data?.dates ?? []
  const items = briefsQuery.data?.items ?? []
  const activeDate = selectedDate || dates[0] || ''

  return (
    <div className="shenlun-stack">
      <div className="shenlun-brief-bar">
        <div className="shenlun-filter-pills">
          {(
            [
              ['all', '全部'],
              ['hebei', '河北省'],
              ['national', '国内重要'],
              ['international', '国际要闻'],
              ['ai', 'AI 前沿'],
            ] as const
          ).map(([val, label]) => (
            <button
              key={val}
              type="button"
              className={`shenlun-pill${scope === val ? ' is-active' : ''}`}
              onClick={() => setScope(val)}
            >
              {label}
            </button>
          ))}
        </div>
        {dates.length > 0 && (
          <div className="shenlun-date-select">
            <Select
              aria-label="选择简报日期"
              value={activeDate}
              onChange={(e) => setSelectedDate(e.target.value)}
            >
              {dates.map((d) => (
                <option key={d} value={d}>
                  {d}
                </option>
              ))}
            </Select>
          </div>
        )}
      </div>

      {notice && (
        <p className="shenlun-notice" role="status">
          {notice}
        </p>
      )}
      {briefsQuery.isPending && <p className="shenlun-muted">正在加载每日时政…</p>}
      {briefsQuery.isError && (
        <p className="shenlun-error" role="alert">
          {briefsQuery.error instanceof ApiError ? briefsQuery.error.message : '加载时政失败'}
        </p>
      )}
      {briefsQuery.data && items.length === 0 && (
        <EmptyPlaceholder
          title="当日暂无时政简报"
          description="运行反重力 /daily-brief 技能或等待定时同步即可自动推送国内与河北省公考时政。"
        />
      )}

      <div className="shenlun-brief-list">
        {items.map((item) => (
          <Card key={item.id} className="shenlun-brief-card">
            <div className="shenlun-brief-head">
              <div className="shenlun-tags">
                <Tag tone={SCOPE_META[item.scope]?.tone ?? 'primary'}>
                  {SCOPE_META[item.scope]?.label ?? item.scope}
                </Tag>
                <Tag tone="muted">{item.sourceName}</Tag>
                {item.tags.map((t) => (
                  <Tag key={t} tone="info">
                    {t}
                  </Tag>
                ))}
              </div>
              <Button
                size="sm"
                variant={item.collected ? 'secondary' : 'primary'}
                disabled={item.collected || collectMutation.isPending}
                icon={item.collected ? <BookmarkCheck aria-hidden="true" /> : <Bookmark aria-hidden="true" />}
                onClick={() => collectMutation.mutate(item)}
              >
                {item.collected ? '已收进素材本' : '收进素材本'}
              </Button>
            </div>

            <h3 className="shenlun-brief-title">
              {item.sourceUrl ? (
                <a href={item.sourceUrl} target="_blank" rel="noreferrer" className="shenlun-brief-link">
                  {item.title}
                  <ExternalLink aria-hidden="true" />
                </a>
              ) : (
                item.title
              )}
            </h3>

            <p className="shenlun-brief-summary">{item.summary}</p>

            <div className="shenlun-angles">
              <p className="shenlun-angles__label">可直接积累的申论切入角度</p>
              {item.shenlunAngles.map((angle, idx) => (
                <div key={`${item.id}-a-${String(idx)}`} className="shenlun-angle-item">
                  <div className="shenlun-angle-item__head">
                    <strong>{angle.theme}</strong>
                    {angle.questionTypes.length > 0 && (
                      <span className="shenlun-angle-item__types">{angle.questionTypes.join(' · ')}</span>
                    )}
                  </div>
                  <p className="shenlun-angle-item__text">{angle.angle}</p>
                  {angle.quote && <blockquote className="shenlun-angle-item__quote">“{angle.quote}”</blockquote>}
                </div>
              ))}
            </div>

            {(() => {
              const meta = getTaskSourceMeta(item.taskSource)
              return (
                <div className="shenlun-brief-foot">
                  <Tag tone={meta.tone}>{meta.label}</Tag>
                  {item.taskId &&
                    (item.taskUrl ? (
                      <a
                        href={item.taskUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="shenlun-brief-task-link"
                        title="查看入库任务日志"
                      >
                        任务 #{item.taskId}
                        <ExternalLink aria-hidden="true" />
                      </a>
                    ) : (
                      <span className="shenlun-brief-task-id">任务 #{item.taskId}</span>
                    ))}
                </div>
              )
            })()}
          </Card>
        ))}
      </div>
    </div>
  )
}

function MaterialsTab() {
  const queryClient = useQueryClient()
  const [themeFilter, setThemeFilter] = useState('')
  const [createOpen, setCreateOpen] = useState(false)
  const [editing, setEditing] = useState<EssayNoteDto | null>(null)
  const [formTitle, setFormTitle] = useState('')
  const [formTheme, setFormTheme] = useState('')
  const [formContent, setFormContent] = useState('')
  const [formPersonalNote, setFormPersonalNote] = useState('')

  const notesQuery = useQuery({
    queryKey: ['materials'],
    queryFn: () => fetchEssayNotesApi(),
    staleTime: 30_000,
  })

  const createMutation = useMutation({
    mutationFn: createEssayNoteApi,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['materials'] })
      setCreateOpen(false)
      setFormTitle('')
      setFormTheme('')
      setFormContent('')
      setFormPersonalNote('')
    },
  })

  const updateMutation = useMutation({
    mutationFn: ({ id, note }: { id: number; note: string }) =>
      updateEssayNoteApi(id, { personalNote: note }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['materials'] })
      setEditing(null)
    },
  })

  const deleteMutation = useMutation({
    mutationFn: deleteEssayNoteApi,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['materials'] })
      void queryClient.invalidateQueries({ queryKey: ['briefs'] })
    },
  })

  const themes = useMemo(() => {
    const set = new Set<string>()
    for (const n of notesQuery.data ?? []) set.add(n.theme)
    return [...set]
  }, [notesQuery.data])

  const filtered = useMemo(() => {
    const list = notesQuery.data ?? []
    if (!themeFilter) return list
    return list.filter((n) => n.theme === themeFilter)
  }, [notesQuery.data, themeFilter])

  return (
    <div className="shenlun-stack">
      <div className="shenlun-section__bar">
        <div className="shenlun-filter-pills">
          <button
            type="button"
            className={`shenlun-pill${themeFilter === '' ? ' is-active' : ''}`}
            onClick={() => setThemeFilter('')}
          >
            全部主题
          </button>
          {themes.map((t) => (
            <button
              key={t}
              type="button"
              className={`shenlun-pill${themeFilter === t ? ' is-active' : ''}`}
              onClick={() => setThemeFilter(t)}
            >
              {t}
            </button>
          ))}
        </div>
        <Button size="sm" icon={<Plus aria-hidden="true" />} onClick={() => setCreateOpen(true)}>
          手记一条素材
        </Button>
      </div>

      {notesQuery.isPending && <p className="shenlun-muted">正在加载个人素材…</p>}
      {notesQuery.data && filtered.length === 0 && (
        <EmptyPlaceholder
          title="还没有收藏的申论素材"
          description="可以在「每日时政」页一键收进素材本，也可以点击右上角手动记录好词金句。"
        />
      )}

      <div className="shenlun-brief-list">
        {filtered.map((note) => (
          <Card key={note.id}>
            <div className="shenlun-brief-head">
              <div className="shenlun-tags">
                <Tag tone="primary">{note.theme}</Tag>
                {note.sourceName && <Tag tone="muted">{note.sourceName}</Tag>}
              </div>
              <div className="shenlun-note-ops">
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setEditing(note)
                    setFormPersonalNote(note.personalNote ?? '')
                  }}
                >
                  写笔记
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  icon={<Trash2 aria-hidden="true" />}
                  disabled={deleteMutation.isPending}
                  onClick={() => deleteMutation.mutate(note.id)}
                >
                  移除
                </Button>
              </div>
            </div>
            <h3 className="shenlun-brief-title">{note.title}</h3>
            <p className="shenlun-note-content">{note.content}</p>
            {note.personalNote && (
              <p className="shenlun-note-personal">个人批注：{note.personalNote}</p>
            )}
          </Card>
        ))}
      </div>

      <Modal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title="新增申论素材"
        footer={
          <>
            <Button variant="ghost" onClick={() => setCreateOpen(false)}>
              取消
            </Button>
            <Button
              loading={createMutation.isPending}
              disabled={!formTitle.trim() || !formTheme.trim() || !formContent.trim()}
              onClick={() =>
                createMutation.mutate({
                  title: formTitle.trim(),
                  theme: formTheme.trim(),
                  content: formContent.trim(),
                  personalNote: formPersonalNote.trim() || null,
                })
              }
            >
              保存
            </Button>
          </>
        }
      >
        <div className="shenlun-form">
          <Input label="标题" value={formTitle} onChange={(e) => setFormTitle(e.target.value)} placeholder="如：京津研发、河北转化" />
          <Input label="申论主题" value={formTheme} onChange={(e) => setFormTheme(e.target.value)} placeholder="如：京津冀协同 / 乡村振兴 / 基层治理" />
          <Textarea label="素材内容与规范表述" rows={5} value={formContent} onChange={(e) => setFormContent(e.target.value)} />
          <Input label="个人批注（选填）" value={formPersonalNote} onChange={(e) => setFormPersonalNote(e.target.value)} />
        </div>
      </Modal>

      <Modal
        open={editing !== null}
        onClose={() => setEditing(null)}
        title="编辑个人批注"
        footer={
          <>
            <Button variant="ghost" onClick={() => setEditing(null)}>
              取消
            </Button>
            <Button
              loading={updateMutation.isPending}
              onClick={() => {
                if (editing) updateMutation.mutate({ id: editing.id, note: formPersonalNote })
              }}
            >
              保存
            </Button>
          </>
        }
      >
        <Textarea
          label={editing?.title}
          rows={4}
          value={formPersonalNote}
          onChange={(e) => setFormPersonalNote(e.target.value)}
          placeholder="记录可套用的题型、分论点思路或背诵关键词"
        />
      </Modal>
    </div>
  )
}

export function ShenlunPage() {
  const [tab, setTab] = useState<ShenlunTab>('papers')

  return (
    <div className="shenlun-page">
      <header className="shenlun-page__head">
        <h1 className="shenlun-page__title">申论 · 时政 · 素材</h1>
        <p className="shenlun-page__desc">
          真题卷限时作答与 AI 批改、国内及河北每日时政简报、一键沉淀个人申论素材本。
        </p>
      </header>

      <div className="shenlun-tabs" role="tablist" aria-label="申论功能切换">
        {(
          [
            ['papers', '申论作答'],
            ['briefs', '每日时政'],
            ['materials', '我的素材'],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={tab === key}
            className={`shenlun-tab${tab === key ? ' is-active' : ''}`}
            onClick={() => setTab(key)}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === 'papers' && <PapersTab />}
      {tab === 'briefs' && <BriefsTab />}
      {tab === 'materials' && <MaterialsTab />}
    </div>
  )
}
