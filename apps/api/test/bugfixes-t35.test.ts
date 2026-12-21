import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { env, exports } from 'cloudflare:workers'
import type { RichContent } from '@ncse/shared'
import { createDb } from '../src/db'
import {
  blueprints,
  examTypes,
  mockAnswers,
  mockSessions,
  modules,
  papers,
  questionAiAnalysis,
  questionGroups,
  questionPapers,
  questions,
  subjects,
  users,
} from '../src/db/schema'
import {
  ORIGIN,
  TEST_PASSWORD,
  bearerGet,
  bearerPost,
  numberField,
  postJson,
  questionList,
  registerForToken,
  requestJson,
} from './api-helpers'

const db = createDb(env)
const KEYED_IMG = `img/${'a'.repeat(64)}.webp`

describe('T3.5-01 存量缺陷修复回归', () => {
  beforeEach(async () => {
    await db.delete(users)
    await db.delete(examTypes)
    await db.delete(papers)
  })

  afterEach(() => {
    delete env.REGISTRATION_INVITE_CODE
  })

  it('题组材料下发与专项整组连抽：资料分析同组题相邻不打散且带投影后的 material', async () => {
    const [et] = await db.insert(examTypes).values({ code: 'civil_service', name: '公务员' }).returning({ id: examTypes.id })
    const [sub] = await db.insert(subjects).values({ examTypeId: et.id, code: 'xingce', name: '行测' }).returning({ id: subjects.id })
    const [mod] = await db
      .insert(modules)
      .values({ subjectId: sub.id, code: 'data_analysis', name: '资料分析', sortOrder: 6 })
      .returning({ id: modules.id })

    const material: RichContent = [
      { type: 'text', text: '某省 2025 年统计公报材料。' },
      { type: 'image', path: KEYED_IMG, alt: '统计表' },
    ]
    const [groupA] = await db
      .insert(questionGroups)
      .values({ moduleId: mod.id, sourceKey: 'da#1', material })
      .returning({ id: questionGroups.id })
    const [groupB] = await db
      .insert(questionGroups)
      .values({ moduleId: mod.id, sourceKey: 'da#2', material: [{ type: 'text', text: '材料二' }] })
      .returning({ id: questionGroups.id })

    const options = [
      { key: 'A', content: [{ type: 'text' as const, text: '选项A' }] },
      { key: 'B', content: [{ type: 'text' as const, text: '选项B' }] },
    ]
    for (let i = 1; i <= 5; i += 1) {
      await db.insert(questions).values({
        moduleId: mod.id,
        groupId: groupA.id,
        qid: `da-a-${i}`,
        kind: 'single_choice',
        stem: [{ type: 'text', text: `组A题${i}` }],
        options,
        answer: 'A',
        analysis: [{ type: 'text', text: '官方解析A' }],
      })
      await db.insert(questions).values({
        moduleId: mod.id,
        groupId: groupB.id,
        qid: `da-b-${i}`,
        kind: 'single_choice',
        stem: [{ type: 'text', text: `组B题${i}` }],
        options,
        answer: 'B',
        analysis: [{ type: 'text', text: '官方解析B' }],
      })
    }

    const token = await registerForToken('alice_group')
    const created = await requestJson('/api/practice/sessions', bearerPost(token, { module: 'data_analysis', count: 5 }))
    expect(created.status).toBe(201)
    const list = questionList(created.body)
    expect(list).toHaveLength(5)
    // 5 题全部属于同一个题组，未被打散
    const groupIds = new Set(list.map((q) => q.groupId))
    expect(groupIds.size).toBe(1)
    // 命中 groupA 时，图片段已投影为绝对 URL
    if (groupIds.has(groupA.id)) {
      expect(list[0].material).toEqual([
        { type: 'text', text: '某省 2025 年统计公报材料。' },
        { type: 'image', path: `${ORIGIN}/api/img/${KEYED_IMG}`, alt: '统计表' },
      ])
    } else {
      expect(list[0].material).toEqual([{ type: 'text', text: '材料二' }])
    }
  })

  it('模考交卷前置原子锁与批量判分 + 成绩单附带 AI 解析', async () => {
    const [et] = await db.insert(examTypes).values({ code: 'civil_service', name: '公务员' }).returning({ id: examTypes.id })
    const [sub] = await db.insert(subjects).values({ examTypeId: et.id, code: 'xingce', name: '行测' }).returning({ id: subjects.id })
    const [mod] = await db
      .insert(modules)
      .values({ subjectId: sub.id, code: 'verbal', name: '言语理解', sortOrder: 3 })
      .returning({ id: modules.id })
    const [bp] = await db
      .insert(blueprints)
      .values({ subjectId: sub.id, code: 'province_joint_std', name: '标准卷' })
      .returning({ id: blueprints.id })
    const [paper] = await db.insert(papers).values({ name: '回归测试卷', questionCount: 2 }).returning({ id: papers.id })
    const [grp] = await db
      .insert(questionGroups)
      .values({ moduleId: mod.id, sourceKey: 'v#1', material: [{ type: 'text', text: '篇章材料' }] })
      .returning({ id: questionGroups.id })
    const options = [
      { key: 'A', content: [{ type: 'text' as const, text: 'A' }] },
      { key: 'B', content: [{ type: 'text' as const, text: 'B' }] },
    ]
    const [q1] = await db
      .insert(questions)
      .values({
        moduleId: mod.id,
        groupId: grp.id,
        qid: 'm-1',
        kind: 'single_choice',
        stem: [{ type: 'text', text: '题1' }],
        options,
        answer: 'A',
        analysis: [{ type: 'text', text: '官方解析1' }],
      })
      .returning({ id: questions.id })
    const [q2] = await db
      .insert(questions)
      .values({
        moduleId: mod.id,
        qid: 'm-2',
        kind: 'single_choice',
        stem: [{ type: 'text', text: '题2' }],
        options,
        answer: 'B',
        analysis: [{ type: 'text', text: '官方解析2' }],
      })
      .returning({ id: questions.id })
    await db.insert(questionAiAnalysis).values({ questionId: q1.id, content: 'AI 方法论讲解1' })
    await db.insert(questionPapers).values([
      { paperId: paper.id, questionId: q1.id, sequence: 1 },
      { paperId: paper.id, questionId: q2.id, sequence: 2 },
    ])

    const token = await registerForToken('alice_mock')
    const [userRow] = await db.select({ id: users.id }).from(users)
    const [session] = await db
      .insert(mockSessions)
      .values({ userId: userRow.id, paperId: paper.id, blueprintId: bp.id, totalMinutes: 10, questionIds: [q1.id, q2.id] })
      .returning({ id: mockSessions.id })
    await db.insert(mockAnswers).values({ sessionId: session.id, questionId: q1.id, answer: 'A', durationMs: 3000 })

    // 详情页应带出 q1 的题组材料、q2 无 material 键
    const detail = await requestJson(`/api/mock/sessions/${session.id}`, bearerGet(token))
    expect(detail.status).toBe(200)
    const detailQuestions = questionList(detail.body)
    expect(detailQuestions[0].material).toEqual([{ type: 'text', text: '篇章材料' }])
    expect(detailQuestions[1]).not.toHaveProperty('material')

    // 并发双交卷：前置原子锁保证恰一次 200、一次 400
    const [r1, r2] = await Promise.all([
      requestJson(`/api/mock/sessions/${session.id}/submit`, bearerPost(token, {})),
      requestJson(`/api/mock/sessions/${session.id}/submit`, bearerPost(token, {})),
    ])
    expect([r1.status, r2.status].sort()).toEqual([200, 400])
    const okBody = r1.status === 200 ? r1.body : r2.body
    const reportQuestions = questionList(okBody)
    expect(reportQuestions[0]).toMatchObject({
      questionId: q1.id,
      correctAnswer: 'A',
      analysis: [{ type: 'text', text: '官方解析1' }],
      aiAnalysis: 'AI 方法论讲解1',
    })
    expect(numberField(okBody.summary as Record<string, unknown>, 'correct')).toBe(1)
  })

  it('公网注册邀请码锁与 CORS allowMethods', async () => {
    env.REGISTRATION_INVITE_CODE = 'HEBEI-2027'

    const missing = await requestJson('/api/auth/register', postJson({ username: 'bob_lock', password: TEST_PASSWORD }))
    expect(missing.status).toBe(400)

    const wrong = await requestJson(
      '/api/auth/register',
      postJson({ username: 'bob_lock', password: TEST_PASSWORD, inviteCode: 'WRONG' }),
    )
    expect(wrong.status).toBe(400)

    const ok = await requestJson(
      '/api/auth/register',
      postJson({ username: 'bob_lock', password: TEST_PASSWORD, inviteCode: 'HEBEI-2027' }),
    )
    expect(ok.status).toBe(201)

    // CORS preflight 放行 PUT 与 X-Ingest-Token
    const preflight = await exports.default.fetch(
      new Request(`${ORIGIN}/api/settings/ai`, {
        method: 'OPTIONS',
        headers: {
          Origin: 'http://localhost:5173',
          'Access-Control-Request-Method': 'PUT',
          'Access-Control-Request-Headers': 'Authorization, Content-Type, X-Ingest-Token',
        },
      }),
    )
    expect(preflight.headers.get('Access-Control-Allow-Methods')).toContain('PUT')
    expect(preflight.headers.get('Access-Control-Allow-Headers')).toContain('X-Ingest-Token')
  })
})
