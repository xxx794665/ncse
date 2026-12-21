import { useState } from 'react'
import type { FormEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { CheckCircle2, KeyRound, ShieldCheck } from 'lucide-react'
import type { AiSettingsDto } from '@ncse/shared'
import { ApiError, fetchAiSettingsApi, updateAiSettingsApi } from '../../api'
import { Button, Card, Input, Tag } from '../../components'
import './settings.css'

const SETTINGS_QUERY_KEY = ['settings', 'ai'] as const

function AiSettingsForm({ initial }: { initial: AiSettingsDto }) {
  const queryClient = useQueryClient()
  const [baseUrl, setBaseUrl] = useState(initial.baseUrl)
  const [apiKey, setApiKey] = useState('')
  const [model, setModel] = useState(initial.model)
  const [maxTokens, setMaxTokens] = useState(String(initial.maxTokens))
  const [savedNotice, setSavedNotice] = useState<string | null>(null)
  const [formError, setFormError] = useState<string | null>(null)

  const mutation = useMutation({
    mutationFn: updateAiSettingsApi,
    onSuccess: (next) => {
      queryClient.setQueryData(SETTINGS_QUERY_KEY, next)
      setApiKey('')
      setFormError(null)
      setSavedNotice('AI 设置已加密保存，后续申论批改与 AI 参考答案将由服务端代发调用。')
    },
    onError: (err) => {
      setSavedNotice(null)
      setFormError(err instanceof ApiError ? err.message : '保存失败，请检查配置后重试')
    },
  })

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setSavedNotice(null)
    const parsedMax = Number(maxTokens)
    if (!baseUrl.trim()) {
      setFormError('请填写 OpenAI 兼容接口地址（baseURL）')
      return
    }
    if (!model.trim()) {
      setFormError('请填写模型名称')
      return
    }
    if (!initial.configured && !apiKey.trim()) {
      setFormError('首次配置必须填写 API Key')
      return
    }
    if (!Number.isSafeInteger(parsedMax) || parsedMax < 256 || parsedMax > 65536) {
      setFormError('max_tokens 须为 256 到 65536 之间的整数')
      return
    }
    setFormError(null)
    mutation.mutate({
      baseUrl: baseUrl.trim(),
      ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
      model: model.trim(),
      maxTokens: parsedMax,
    })
  }

  return (
    <form className="settings-form" onSubmit={handleSubmit} noValidate>
      <div className="settings-form__status">
        {initial.configured ? (
          <Tag tone="success" icon={CheckCircle2}>
            已配置（当前密钥：{initial.apiKeyMasked}）
          </Tag>
        ) : (
          <Tag tone="warning" icon={KeyRound}>
            尚未配置 AI 密钥
          </Tag>
        )}
      </div>

      {formError && (
        <p className="settings-alert settings-alert--error" role="alert">
          {formError}
        </p>
      )}
      {savedNotice && (
        <p className="settings-alert settings-alert--success" role="status">
          {savedNotice}
        </p>
      )}

      <Input
        label="接口地址（OpenAI 兼容 Base URL）"
        value={baseUrl}
        onChange={(e) => setBaseUrl(e.target.value)}
        placeholder="例如 https://api.deepseek.com/v1 或 https://open.bigmodel.cn/api/paas/v4"
        disabled={mutation.isPending}
      />

      <Input
        label={initial.configured ? 'API Key（留空保持已存密钥不变）' : 'API Key'}
        type="password"
        value={apiKey}
        onChange={(e) => setApiKey(e.target.value)}
        placeholder={initial.configured ? `已加密保存：${initial.apiKeyMasked}` : 'sk-...'}
        autoComplete="off"
        disabled={mutation.isPending}
      />

      <div className="settings-form__row">
        <Input
          label="模型名称"
          value={model}
          onChange={(e) => setModel(e.target.value)}
          placeholder="例如 deepseek-chat / glm-4-plus / gemini-2.5-pro"
          disabled={mutation.isPending}
        />
        <Input
          label="最大输出 Token（max_tokens）"
          type="number"
          min={256}
          max={65536}
          value={maxTokens}
          onChange={(e) => setMaxTokens(e.target.value)}
          disabled={mutation.isPending}
        />
      </div>

      <p className="settings-hint">
        <ShieldCheck aria-hidden="true" />
        <span>
          密钥经 AES-256-GCM 加密存 D1，绝不明文回传前端；AI 请求由 Workers 服务端校验公网地址后代发（申论文本量大，建议
          max_tokens 保持 8192–16384）。
        </span>
      </p>

      <div className="settings-form__actions">
        <Button type="submit" size="lg" loading={mutation.isPending}>
          保存 AI 设置
        </Button>
      </div>
    </form>
  )
}

export function SettingsPage() {
  const query = useQuery({
    queryKey: SETTINGS_QUERY_KEY,
    queryFn: fetchAiSettingsApi,
    staleTime: 30_000,
  })

  return (
    <div className="settings-page">
      <header className="settings-page__head">
        <h1 className="settings-page__title">应用设置</h1>
        <p className="settings-page__desc">
          配置 OpenAI 兼容模型接口，驱动申论 AI 批改与 AI 参考答案生成。
        </p>
      </header>

      <Card title="AI 接口配置">
        {query.isPending && <p className="settings-loading">正在加载配置…</p>}
        {query.isError && (
          <p className="settings-alert settings-alert--error" role="alert">
            {query.error instanceof ApiError ? query.error.message : '加载设置失败，请稍后重试'}
          </p>
        )}
        {query.data && (
          <AiSettingsForm
            key={`${String(query.data.configured)}-${query.data.updatedAt ?? 'empty'}`}
            initial={query.data}
          />
        )}
      </Card>
    </div>
  )
}
