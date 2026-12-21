import type { AuthUser } from '@ncse/shared'

/**
 * Workers 环境绑定类型（全 app 及各子路由统一 `Hono<AppEnv>`）。
 * 约定：凡绑定与凭据一律走 wrangler 配置与 secret，不写入源码：
 * - T1-02（已落地）：D1 数据库（wrangler.toml [[d1_databases]]，绑定名 DB；schema 与迁移见 src/db/）；
 * - T1-03（已落地）：JWT_SECRET（生产 `wrangler secret put JWT_SECRET` 注入，本地走不入库的 .dev.vars，
 *   模板见 .dev.vars.example；源码/示例/测试中只允许出现明显不可用的占位值）；
 * - T1-08d（已落地）：R2 题目图片桶（wrangler.toml [[r2_buckets]]，绑定名 IMAGES；
 *   内容寻址对象，键形态与访问端点见 ADR-0007 与 src/routes/img.ts）。
 */
export interface Env {
  /** D1 数据库绑定（database_name = ncse-db）；类型化客户端经 src/db/index.ts 的 createDb(env) 获取 */
  DB: D1Database
  /** JWT 签名密钥（HS256），仅运行时从环境读取 */
  JWT_SECRET: string
  /** R2 题目图片桶（bucket_name = ncse-images），对象键为内容寻址键（ADR-0007） */
  IMAGES: R2Bucket
  /** 可选公网注册邀请码（配置非空值时 /api/auth/register 须校验匹配，防开放注册蹭额度） */
  REGISTRATION_INVITE_CODE?: string
  /** AI 设置用户密钥加密主钥（AES-GCM，ADR-0015） */
  AI_KEY_SECRET?: string
  /** 受保护 HTTP 入库端点独立令牌（/api/ingest/*，ADR-0015） */
  INGEST_TOKEN?: string
}

/**
 * Hono Variables 注入：requireAuth 中间件（src/auth/middleware.ts）校验通过后写入
 * authUser，后续受保护路由经 `c.get('authUser')` 读取，不再各自解析 token。
 */
export interface Variables {
  authUser: AuthUser
}

/** 全 app 统一的 Hono 环境类型（绑定 + Variables 注入） */
export type AppEnv = { Bindings: Env; Variables: Variables }
