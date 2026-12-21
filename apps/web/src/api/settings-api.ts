import type { AiSettingsDto, UpdateAiSettingsRequest } from '@ncse/shared'
import { apiFetch } from './client'

export function fetchAiSettingsApi(): Promise<AiSettingsDto> {
  return apiFetch<AiSettingsDto>('/api/settings/ai')
}

export function updateAiSettingsApi(body: UpdateAiSettingsRequest): Promise<AiSettingsDto> {
  return apiFetch<AiSettingsDto>('/api/settings/ai', { method: 'PUT', body })
}
