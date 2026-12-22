import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { and, desc, eq } from 'drizzle-orm'
import type { EssayNoteDto } from '@ncse/shared'
import { createDb } from '../db'
import { dailyBriefs, essayNotes } from '../db/schema'
import { requireAuth } from '../auth/middleware'
import type { AppEnv } from '../types'

function parsePositiveInt(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null
  const value = Number(raw)
  return Number.isSafeInteger(value) && value > 0 ? value : null
}

function toDto(row: typeof essayNotes.$inferSelect): EssayNoteDto {
  return {
    id: row.id,
    briefId: row.briefId,
    title: row.title,
    theme: row.theme,
    content: row.content,
    sourceName: row.sourceName,
    sourceUrl: row.sourceUrl,
    personalNote: row.personalNote,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

export const materialsRoute = new Hono<AppEnv>()
materialsRoute.use(requireAuth)

materialsRoute.get('/', async (c) => {
  const authUser = c.get('authUser')
  const theme = c.req.query('theme')?.trim()
  const db = createDb(c.env)
  const conditions = [eq(essayNotes.userId, authUser.id)]
  if (theme) conditions.push(eq(essayNotes.theme, theme))
  const rows = await db
    .select()
    .from(essayNotes)
    .where(and(...conditions))
    .orderBy(desc(essayNotes.updatedAt), desc(essayNotes.id))
  return c.json(rows.map(toDto), 200)
})

materialsRoute.post('/', async (c) => {
  let raw: unknown
  try {
    raw = await c.req.json()
  } catch {
    throw new HTTPException(400, { message: '请求体必须是合法 JSON' })
  }
  if (typeof raw !== 'object' || raw === null) {
    throw new HTTPException(400, { message: '请求体须为 JSON 对象' })
  }
  const { briefId, title, theme, content, sourceName, sourceUrl, personalNote } = raw as Record<string, unknown>
  const authUser = c.get('authUser')
  const db = createDb(c.env)

  // 从每日时政一键收藏：允许仅传 briefId，后端自动组装标题、母题与切入角度
  if (typeof briefId === 'number' && Number.isSafeInteger(briefId) && briefId > 0) {
    const existing = (
      await db
        .select()
        .from(essayNotes)
        .where(and(eq(essayNotes.userId, authUser.id), eq(essayNotes.briefId, briefId)))
    )[0]
    if (existing !== undefined) {
      return c.json(toDto(existing), 200)
    }
    const brief = (await db.select().from(dailyBriefs).where(eq(dailyBriefs.id, briefId)))[0]
    if (brief === undefined) {
      throw new HTTPException(404, { message: '时政简报不存在' })
    }
    const defaultThemeByScope: Record<string, string> = {
      hebei: '河北发展',
      national: '国家大政',
      international: '国际视野',
      ai: '人工智能与科技前沿',
    }
    const firstTheme = brief.shenlunAngles[0]?.theme ?? defaultThemeByScope[brief.scope] ?? '时政热点'
    const defaultContent = [
      brief.summary,
      ...brief.shenlunAngles.map(
        (a) => `【${a.theme}｜${a.questionTypes.join('/') || '申论通用'}】${a.angle}${a.quote ? `\n金句：${a.quote}` : ''}`,
      ),
    ].join('\n\n')
    const [inserted] = await db
      .insert(essayNotes)
      .values({
        userId: authUser.id,
        briefId: brief.id,
        title: typeof title === 'string' && title.trim() ? title.trim() : brief.title,
        theme: typeof theme === 'string' && theme.trim() ? theme.trim() : firstTheme,
        content: typeof content === 'string' && content.trim() ? content.trim() : defaultContent,
        sourceName: brief.sourceName,
        sourceUrl: brief.sourceUrl,
        personalNote: typeof personalNote === 'string' ? personalNote.trim() || null : null,
      })
      .returning()
    return c.json(toDto(inserted), 201)
  }

  if (typeof title !== 'string' || !title.trim()) {
    throw new HTTPException(400, { message: 'title 不能为空' })
  }
  if (typeof theme !== 'string' || !theme.trim()) {
    throw new HTTPException(400, { message: 'theme 不能为空' })
  }
  if (typeof content !== 'string' || !content.trim()) {
    throw new HTTPException(400, { message: 'content 不能为空' })
  }

  const [inserted] = await db
    .insert(essayNotes)
    .values({
      userId: authUser.id,
      briefId: null,
      title: title.trim(),
      theme: theme.trim(),
      content: content.trim(),
      sourceName: typeof sourceName === 'string' ? sourceName.trim() || null : null,
      sourceUrl: typeof sourceUrl === 'string' ? sourceUrl.trim() || null : null,
      personalNote: typeof personalNote === 'string' ? personalNote.trim() || null : null,
    })
    .returning()
  return c.json(toDto(inserted), 201)
})

materialsRoute.put('/:id', async (c) => {
  const noteId = parsePositiveInt(c.req.param('id'))
  if (noteId === null) throw new HTTPException(404, { message: '素材不存在' })
  let raw: unknown
  try {
    raw = await c.req.json()
  } catch {
    throw new HTTPException(400, { message: '请求体必须是合法 JSON' })
  }
  if (typeof raw !== 'object' || raw === null) {
    throw new HTTPException(400, { message: '请求体须为 JSON 对象' })
  }
  const { title, theme, content, personalNote } = raw as Record<string, unknown>
  const authUser = c.get('authUser')
  const db = createDb(c.env)
  const existing = (
    await db
      .select()
      .from(essayNotes)
      .where(and(eq(essayNotes.id, noteId), eq(essayNotes.userId, authUser.id)))
  )[0]
  if (existing === undefined) throw new HTTPException(404, { message: '素材不存在' })

  const nextTitle = typeof title === 'string' && title.trim() ? title.trim() : existing.title
  const nextTheme = typeof theme === 'string' && theme.trim() ? theme.trim() : existing.theme
  const nextContent = typeof content === 'string' && content.trim() ? content.trim() : existing.content
  const nextNote =
    personalNote === undefined
      ? existing.personalNote
      : typeof personalNote === 'string'
        ? personalNote.trim() || null
        : null

  const [updated] = await db
    .update(essayNotes)
    .set({
      title: nextTitle,
      theme: nextTheme,
      content: nextContent,
      personalNote: nextNote,
      updatedAt: new Date().toISOString(),
    })
    .where(and(eq(essayNotes.id, noteId), eq(essayNotes.userId, authUser.id)))
    .returning()
  return c.json(toDto(updated), 200)
})

materialsRoute.delete('/:id', async (c) => {
  const noteId = parsePositiveInt(c.req.param('id'))
  if (noteId === null) throw new HTTPException(404, { message: '素材不存在' })
  const authUser = c.get('authUser')
  const db = createDb(c.env)
  const deleted = await db
    .delete(essayNotes)
    .where(and(eq(essayNotes.id, noteId), eq(essayNotes.userId, authUser.id)))
    .returning({ id: essayNotes.id })
  if (deleted.length === 0) throw new HTTPException(404, { message: '素材不存在' })
  return c.json({ deleted: true, id: noteId }, 200)
})
