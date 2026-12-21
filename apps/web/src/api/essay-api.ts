import type {
  AiGradeDto,
  AiReferenceAnswerDto,
  BriefScope,
  CreateEssayNoteRequest,
  CreateEssaySessionRequest,
  DailyBriefListResponse,
  EssayAnswerDto,
  EssayNoteDto,
  EssayPaperSummary,
  EssaySessionDetail,
  EssaySessionSummary,
  SaveEssayAnswerRequest,
  SelfEvaluateEssayRequest,
  UpdateEssayNoteRequest,
} from '@ncse/shared'
import { apiFetch } from './client'

export function fetchEssayPapersApi(params?: { region?: string; year?: string }): Promise<EssayPaperSummary[]> {
  const query = new URLSearchParams()
  if (params?.region) query.set('region', params.region)
  if (params?.year) query.set('year', params.year)
  const qs = query.toString()
  return apiFetch<EssayPaperSummary[]>(`/api/essay/papers${qs ? `?${qs}` : ''}`)
}

export function fetchEssaySessionsApi(): Promise<EssaySessionSummary[]> {
  return apiFetch<EssaySessionSummary[]>('/api/essay/sessions')
}

export function createEssaySessionApi(body: CreateEssaySessionRequest): Promise<EssaySessionDetail> {
  return apiFetch<EssaySessionDetail>('/api/essay/sessions', { method: 'POST', body })
}

export function fetchEssaySessionApi(sessionId: number): Promise<EssaySessionDetail> {
  return apiFetch<EssaySessionDetail>(`/api/essay/sessions/${String(sessionId)}`)
}

export function saveEssayAnswerApi(
  sessionId: number,
  body: SaveEssayAnswerRequest,
): Promise<EssayAnswerDto> {
  return apiFetch<EssayAnswerDto>(`/api/essay/sessions/${String(sessionId)}/answers`, {
    method: 'PUT',
    body,
  })
}

export function submitEssaySessionApi(sessionId: number): Promise<EssaySessionDetail> {
  return apiFetch<EssaySessionDetail>(`/api/essay/sessions/${String(sessionId)}/submit`, {
    method: 'POST',
    body: {},
  })
}

export function selfEvaluateEssayApi(
  sessionId: number,
  body: SelfEvaluateEssayRequest,
): Promise<{ id: number; questionId: number; selfScore: number | null; selfComment: string | null }> {
  return apiFetch(`/api/essay/sessions/${String(sessionId)}/self-eval`, { method: 'PUT', body })
}

export function gradeEssayAnswerApi(sessionId: number, questionId: number): Promise<AiGradeDto> {
  return apiFetch<AiGradeDto>(`/api/essay/sessions/${String(sessionId)}/grade`, {
    method: 'POST',
    body: { questionId },
  })
}

export function generateAiReferenceApi(questionId: number): Promise<AiReferenceAnswerDto> {
  return apiFetch<AiReferenceAnswerDto>(`/api/essay/questions/${String(questionId)}/ai-reference`, {
    method: 'POST',
    body: {},
  })
}

export function fetchDailyBriefsApi(params?: {
  date?: string
  scope?: 'all' | BriefScope
}): Promise<DailyBriefListResponse> {
  const query = new URLSearchParams()
  if (params?.date) query.set('date', params.date)
  if (params?.scope && params.scope !== 'all') query.set('scope', params.scope)
  const qs = query.toString()
  return apiFetch<DailyBriefListResponse>(`/api/briefs${qs ? `?${qs}` : ''}`)
}

export function fetchEssayNotesApi(theme?: string): Promise<EssayNoteDto[]> {
  const qs = theme ? `?theme=${encodeURIComponent(theme)}` : ''
  return apiFetch<EssayNoteDto[]>(`/api/materials${qs}`)
}

export function createEssayNoteApi(body: CreateEssayNoteRequest | { briefId: number }): Promise<EssayNoteDto> {
  return apiFetch<EssayNoteDto>('/api/materials', { method: 'POST', body })
}

export function updateEssayNoteApi(id: number, body: UpdateEssayNoteRequest): Promise<EssayNoteDto> {
  return apiFetch<EssayNoteDto>(`/api/materials/${String(id)}`, { method: 'PUT', body })
}

export function deleteEssayNoteApi(id: number): Promise<{ deleted: boolean; id: number }> {
  return apiFetch<{ deleted: boolean; id: number }>(`/api/materials/${String(id)}`, {
    method: 'DELETE',
  })
}
