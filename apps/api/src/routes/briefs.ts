import { Hono } from 'hono'
import { and, desc, eq, inArray } from 'drizzle-orm'
import type { BriefScope, DailyBriefDto, DailyBriefListResponse } from '@ncse/shared'
import { createDb } from '../db'
import { dailyBriefs, essayNotes } from '../db/schema'
import { requireAuth } from '../auth/middleware'
import type { AppEnv } from '../types'

export const briefsRoute = new Hono<AppEnv>()
briefsRoute.use(requireAuth)

/** GET /api/briefs?date=YYYY-MM-DD&scope=all|national|hebei|international|ai */
const VALID_SCOPES = new Set<BriefScope>(['national', 'hebei', 'international', 'ai'])

briefsRoute.get('/', async (c) => {
  const authUser = c.get('authUser')
  const db = createDb(c.env)
  const dateParam = c.req.query('date')?.trim()
  const scopeParam = c.req.query('scope')?.trim()

  const dateRows = await db
    .selectDistinct({ briefDate: dailyBriefs.briefDate })
    .from(dailyBriefs)
    .orderBy(desc(dailyBriefs.briefDate))
    .limit(60)
  const dates = dateRows.map((row) => row.briefDate)
  if (dates.length === 0) {
    const empty: DailyBriefListResponse = { dates: [], items: [] }
    return c.json(empty, 200)
  }

  const targetDate = dateParam && /^\d{4}-\d{2}-\d{2}$/.test(dateParam) ? dateParam : dates[0]
  const validScope: BriefScope | null =
    scopeParam && VALID_SCOPES.has(scopeParam as BriefScope) ? (scopeParam as BriefScope) : null

  const conditions = [eq(dailyBriefs.briefDate, targetDate)]
  if (validScope !== null) {
    conditions.push(eq(dailyBriefs.scope, validScope))
  }

  const rows = await db
    .select()
    .from(dailyBriefs)
    .where(and(...conditions))
    .orderBy(desc(dailyBriefs.scope), desc(dailyBriefs.id))

  const briefIds = rows.map((r) => r.id)
  const collectedSet = new Set<number>()
  if (briefIds.length > 0) {
    const noteRows = await db
      .select({ briefId: essayNotes.briefId })
      .from(essayNotes)
      .where(and(eq(essayNotes.userId, authUser.id), inArray(essayNotes.briefId, briefIds)))
    for (const row of noteRows) {
      if (row.briefId !== null) collectedSet.add(row.briefId)
    }
  }

  const items: DailyBriefDto[] = rows.map((r) => ({
    id: r.id,
    briefDate: r.briefDate,
    scope: r.scope,
    sourceKey: r.sourceKey,
    title: r.title,
    sourceName: r.sourceName,
    sourceUrl: r.sourceUrl,
    summary: r.summary,
    shenlunAngles: r.shenlunAngles,
    tags: r.tags,
    taskSource: r.taskSource,
    taskId: r.taskId,
    taskUrl: r.taskUrl,
    collected: collectedSet.has(r.id),
    createdAt: r.createdAt,
  }))

  const body: DailyBriefListResponse = { dates, items }
  return c.json(body, 200)
})
