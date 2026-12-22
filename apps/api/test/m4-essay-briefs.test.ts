import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { env } from 'cloudflare:workers'
import { createDb } from '../src/db'
import { dailyBriefs, essayMaterials, users } from '../src/db/schema'
import { decryptApiKey, encryptApiKey, maskApiKey } from '../src/ai/crypto'
import { validatePublicAiBaseUrl } from '../src/ai/client'
import { parseEssayGradeOutput } from '../src/ai/essay-prompts'
import { bearerGet, bearerPost, numberField, registerForToken, requestJson } from './api-helpers'

const db = createDb(env)

function bearerPut(token: string, body: unknown): RequestInit {
  return {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  }
}

function bearerDelete(token: string): RequestInit {
  return {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
  }
}

function ingestPost(ingestToken: string | null, body: unknown): RequestInit {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (ingestToken !== null) headers['X-Ingest-Token'] = ingestToken
  return { method: 'POST', headers, body: JSON.stringify(body) }
}

describe('M4 申论、AI 设置、每日时政、个人素材与受保护入库', () => {
  const testIngestSecret = `ingest-test-${crypto.randomUUID()}`

  beforeEach(async () => {
    await db.delete(users)
    await db.delete(essayMaterials)
    await db.delete(dailyBriefs)
    env.INGEST_TOKEN = testIngestSecret
  })

  afterEach(() => {
    vi.restoreAllMocks()
    delete env.INGEST_TOKEN
  })

  it('AI 密钥加解密、掩码与 SSRF 防护单元测试', async () => {
    const master = `master-${crypto.randomUUID()}`
    const rawKey = `sk-test-${crypto.randomUUID().slice(0, 12)}`
    const cipher = await encryptApiKey(rawKey, master)
    expect(cipher.startsWith('v1$')).toBe(true)
    expect(cipher).not.toContain(rawKey)
    expect(await decryptApiKey(cipher, master)).toBe(rawKey)
    expect(maskApiKey(rawKey)).toMatch(/^sk-\*{4}/)

    expect(validatePublicAiBaseUrl('https://api.example.com/v1/')).toBe('https://api.example.com/v1')
    for (const bad of [
      'http://localhost:8080/v1',
      'http://127.0.0.1/v1',
      'http://192.168.1.10/v1',
      'http://10.0.0.1/v1',
      'http://169.254.169.254/latest',
      'http://[::1]/v1',
      'ftp://api.example.com/v1',
    ]) {
      expect(() => validatePublicAiBaseUrl(bad)).toThrow()
    }

    const parsed = parseEssayGradeOutput(
      '```json\n{"score": 16, "comment": "要点齐全", "details": [{"dimension": "要点覆盖", "score": 16, "maxScore": 20, "comment": "良好"}]}\n```',
      20,
    )
    expect(parsed.score).toBe(16)
    expect(parsed.details).toHaveLength(1)
  })

  it('AI 设置 CRUD：首次配置须填 Key、掩码回显绝不明文、修改模型可省略 Key 保留原密文', async () => {
    const token = await registerForToken('alice_ai')
    const initial = await requestJson('/api/settings/ai', bearerGet(token))
    expect(initial.status).toBe(200)
    expect(initial.body.configured).toBe(false)

    // 首次无 Key 拒绝
    const missingKey = await requestJson(
      '/api/settings/ai',
      bearerPut(token, { baseUrl: 'https://api.example.com/v1', model: 'gpt-4o' }),
    )
    expect(missingKey.status).toBe(400)

    // 内网地址拒绝
    const privateUrl = await requestJson(
      '/api/settings/ai',
      bearerPut(token, { baseUrl: 'http://127.0.0.1:8000/v1', apiKey: 'sk-1234567890', model: 'm' }),
    )
    expect(privateUrl.status).toBe(400)

    const keySample = `sk-dummy-${crypto.randomUUID().slice(0, 8)}`
    const saved = await requestJson(
      '/api/settings/ai',
      bearerPut(token, { baseUrl: 'https://api.example.com/v1', apiKey: keySample, model: 'glm-5', maxTokens: 8192 }),
    )
    expect(saved.status).toBe(200)
    expect(saved.body.configured).toBe(true)
    expect(saved.body.apiKeyMasked).not.toBe(keySample)
    expect(JSON.stringify(saved.body)).not.toContain(keySample)

    // 修改模型省略 apiKey 仍成功且保留原 Key
    const updated = await requestJson(
      '/api/settings/ai',
      bearerPut(token, { baseUrl: 'https://api.example.com/v1', model: 'deepseek-chat', maxTokens: 16384 }),
    )
    expect(updated.status).toBe(200)
    expect(updated.body.model).toBe('deepseek-chat')
    expect(updated.body.apiKeyMasked).toBe(saved.body.apiKeyMasked)
  })

  it('受保护入库 /api/ingest/* 校验令牌 + 申论全链路（作答/自评/AI批改/AI参考答案）', async () => {
    const samplePaperPayload = {
      papers: [
        {
          sourceKey: '2025-hebei-test',
          title: '2025年河北省考申论（测试卷）',
          year: 2025,
          region: '河北',
          paperType: '县级卷',
          theme: '京津冀协同与基层治理',
          material: [{ type: 'text', text: '给定材料一：H 省坚持以新质生产力赋能县域特色产业集群发展。' }],
          questions: [
            {
              qid: 'sl-2025-hb-q1',
              sequence: 1,
              questionType: 'summary',
              stem: [{ type: 'text', text: '概括 H 省推动县域产业升级的主要做法。（200字以内）' }],
              wordLimit: 200,
              maxScore: 20,
              referenceAnswer: '1. 强化科技创新；2. 培育特色产业集群。',
              samples: [{ category: 'excellent', content: '优秀范文示例内容', score: 18 }],
            },
          ],
        },
      ],
    }

    // 无令牌或错令牌均 401
    expect((await requestJson('/api/ingest/essay-papers', ingestPost(null, samplePaperPayload))).status).toBe(401)
    expect((await requestJson('/api/ingest/essay-papers', ingestPost('wrong-token', samplePaperPayload))).status).toBe(401)

    // 幂等入库两次
    const firstIngest = await requestJson('/api/ingest/essay-papers', ingestPost(testIngestSecret, samplePaperPayload))
    expect(firstIngest.status).toBe(200)
    expect(firstIngest.body).toEqual({ upsertedPapers: 1, upsertedQuestions: 1, upsertedSamples: 1 })
    const secondIngest = await requestJson('/api/ingest/essay-papers', ingestPost(testIngestSecret, samplePaperPayload))
    expect(secondIngest.status).toBe(200)

    const token = await registerForToken('alice_essay')
    const papersRes = await requestJson('/api/essay/papers', bearerGet(token))
    expect(papersRes.status).toBe(200)
    const papersList = papersRes.body as unknown as Array<{ id: number; questionCount: number }>
    expect(papersList).toHaveLength(1)
    expect(papersList[0].questionCount).toBe(1)

    // 建会话 → 保存草稿 → 自评 → AI 批改 & AI 参考答案（替身拦截 fetch）→ 交卷
    const sessionRes = await requestJson('/api/essay/sessions', bearerPost(token, { materialId: papersList[0].id, totalMinutes: 90 }))
    expect(sessionRes.status).toBe(201)
    const sessionId = numberField(sessionRes.body, 'id')
    const questionsArr = sessionRes.body.questions as Array<{ id: number }>
    const questionId = questionsArr[0].id

    const saveRes = await requestJson(
      `/api/essay/sessions/${sessionId}/answers`,
      bearerPut(token, { questionId, contentText: '一、科技赋能，加快技术改造；\n二、集群发展，完善产业链条。', elapsedMs: 12000 }),
    )
    expect(saveRes.status).toBe(200)
    expect(numberField(saveRes.body, 'wordCount')).toBeGreaterThan(20)

    const selfEval = await requestJson(
      `/api/essay/sessions/${sessionId}/self-eval`,
      bearerPut(token, { questionId, selfScore: 15.5, selfComment: '要点较全但措辞略口语化' }),
    )
    expect(selfEval.status).toBe(200)
    expect(selfEval.body.selfScore).toBe(15.5)

    // 配置 AI 并用 fetch 替身验证批改与 AI 参考答案
    await requestJson(
      '/api/settings/ai',
      bearerPut(token, { baseUrl: 'https://api.example.com/v1', apiKey: `sk-mock-${crypto.randomUUID()}`, model: 'mock-model' }),
    )
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  score: 16.5,
                  comment: '紧扣材料，结构清晰。',
                  details: [{ dimension: '要点覆盖', score: 16.5, maxScore: 20, comment: '覆盖主要得分点' }],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    })

    const gradeRes = await requestJson(`/api/essay/sessions/${sessionId}/grade`, bearerPost(token, { questionId }))
    expect(gradeRes.status).toBe(200)
    expect(gradeRes.body.score).toBe(16.5)

    const refRes = await requestJson(`/api/essay/questions/${questionId}/ai-reference`, bearerPost(token, {}))
    expect(refRes.status).toBe(200)
    expect(typeof refRes.body.content).toBe('string')

    const submitRes = await requestJson(`/api/essay/sessions/${sessionId}/submit`, bearerPost(token, {}))
    expect(submitRes.status).toBe(200)
    expect(submitRes.body.status).toBe('submitted')
  })

  it('每日国内与河北时政入库、筛选、一键收藏为素材与多用户隔离', async () => {
    const briefsPayload = {
      taskSource: 'github_action_schedule',
      taskId: '50946161628',
      taskUrl: 'https://github.com/xxx794665/ncse/actions/runs/50946161628',
      items: [
        {
          briefDate: '2026-12-21',
          scope: 'hebei',
          sourceKey: '2026-12-21:hebei:xiongan-innovation',
          title: '河北省印发推进雄安新区高水平创新平台建设若干措施',
          sourceName: '河北省人民政府网',
          sourceUrl: 'https://www.hebei.gov.cn/example',
          summary: '聚焦空天信息、人工智能等主导产业，完善人才引育和成果转化机制。',
          shenlunAngles: [
            {
              theme: '京津冀协同与雄安建设',
              questionTypes: ['归纳概括', '文章写作'],
              angle: '以承接北京非首都功能疏解为抓手，打造创新驱动高质量发展样板。',
              quote: '把创新作为引领高质量发展的第一动力，推动“京津研发、河北转化”。',
            },
          ],
          tags: ['雄安新区', '新质生产力'],
        },
        {
          briefDate: '2026-12-21',
          scope: 'national',
          sourceKey: '2026-12-21:national:rural-revitalization',
          title: '国务院办公厅部署推进乡村全面振兴重点任务',
          sourceName: '中国政府网',
          summary: '强化农业科技支撑，拓宽农民增收致富渠道，提升乡村治理效能。',
          shenlunAngles: [
            {
              theme: '乡村振兴',
              questionTypes: ['对策建议', '文章写作'],
              angle: '产业振兴是重中之重，需统筹科技兴农与基层治理现代化。',
            },
          ],
          tags: ['乡村振兴'],
        },
        {
          briefDate: '2026-12-21',
          scope: 'international',
          sourceKey: '2026-12-21:international:global-trade-pact',
          title: '多边贸易机制推动区域数字贸易规则对接',
          sourceName: '新华社',
          summary: '多国在国际经贸会议上围绕跨境数据流动与绿色贸易标准达成新共识。',
          shenlunAngles: [
            {
              theme: '高水平对外开放',
              questionTypes: ['综合分析', '文章写作'],
              angle: '以制度型开放对接国际高标准经贸规则，增强全球产业链韧性。',
            },
          ],
          tags: ['对外开放', '国际经贸'],
        },
        {
          briefDate: '2026-12-21',
          scope: 'ai',
          sourceKey: '2026-12-21:ai:foundation-model-governance',
          title: '新一代多模态大模型发布并同步推进 AI 安全治理标准落地',
          sourceName: '科技日报',
          summary: '主流机构发布多模态推理新进展，同时强化评测基准与安全护栏建设。',
          shenlunAngles: [
            {
              theme: '人工智能+与科技治理',
              questionTypes: ['对策建议', '文章写作'],
              angle: '坚持鼓励创新与包容审慎监管并重，以人工智能赋能千行百业转型升级。',
            },
          ],
          tags: ['人工智能', '科技治理'],
        },
      ],
    }

    const ingested = await requestJson('/api/ingest/daily-briefs', ingestPost(testIngestSecret, briefsPayload))
    expect(ingested.status).toBe(200)
    expect(ingested.body).toEqual({ upserted: 4 })

    const recent = await requestJson('/api/ingest/daily-briefs/recent?days=7', {
      method: 'GET',
      headers: { 'X-Ingest-Token': testIngestSecret },
    })
    expect(recent.status).toBe(200)
    expect((recent.body.items as unknown[]).length).toBeGreaterThanOrEqual(2)

    const aliceToken = await registerForToken('alice_brief')
    const bobToken = await registerForToken('bob_brief')

    const aiOnly = await requestJson('/api/briefs?date=2026-12-21&scope=ai', bearerGet(aliceToken))
    expect(aiOnly.status).toBe(200)
    expect((aiOnly.body.items as unknown[]).length).toBe(1)

    const intlOnly = await requestJson('/api/briefs?date=2026-12-21&scope=international', bearerGet(aliceToken))
    expect(intlOnly.status).toBe(200)
    expect((intlOnly.body.items as unknown[]).length).toBe(1)

    const hebeiOnly = await requestJson('/api/briefs?date=2026-12-21&scope=hebei', bearerGet(aliceToken))
    expect(hebeiOnly.status).toBe(200)
    const hebeiItems = hebeiOnly.body.items as Array<{
      id: number
      collected: boolean
      taskSource: string | null
      taskId: string | null
      taskUrl: string | null
    }>
    expect(hebeiItems).toHaveLength(1)
    expect(hebeiItems[0].collected).toBe(false)
    expect(hebeiItems[0].taskSource).toBe('github_action_schedule')
    expect(hebeiItems[0].taskId).toBe('50946161628')
    expect(hebeiItems[0].taskUrl).toBe('https://github.com/xxx794665/ncse/actions/runs/50946161628')

    // 一键收藏（重复收藏幂等返回已有素材）
    const collect1 = await requestJson('/api/materials', bearerPost(aliceToken, { briefId: hebeiItems[0].id }))
    expect(collect1.status).toBe(201)
    const noteId = numberField(collect1.body, 'id')
    const collect2 = await requestJson('/api/materials', bearerPost(aliceToken, { briefId: hebeiItems[0].id }))
    expect(collect2.status).toBe(200)
    expect(numberField(collect2.body, 'id')).toBe(noteId)

    // 刷新简报列表可见 collected=true；bob 看仍为 false
    const aliceAfter = await requestJson('/api/briefs?date=2026-12-21&scope=hebei', bearerGet(aliceToken))
    expect((aliceAfter.body.items as Array<{ collected: boolean }>)[0].collected).toBe(true)
    const bobAfter = await requestJson('/api/briefs?date=2026-12-21&scope=hebei', bearerGet(bobToken))
    expect((bobAfter.body.items as Array<{ collected: boolean }>)[0].collected).toBe(false)

    // 编辑个人笔记与删除隔离
    const edited = await requestJson(
      `/api/materials/${noteId}`,
      bearerPut(aliceToken, { personalNote: '可用于河北联考大作文第二分论点' }),
    )
    expect(edited.status).toBe(200)
    expect(edited.body.personalNote).toBe('可用于河北联考大作文第二分论点')

    expect((await requestJson(`/api/materials/${noteId}`, bearerDelete(bobToken))).status).toBe(404)
    expect((await requestJson(`/api/materials/${noteId}`, bearerDelete(aliceToken))).status).toBe(200)
  })
})
