# ADR-0015 M4 申论一期、受保护入库接口与时政素材闭环

日期：2026-12-21　状态：已接受

## 决策

1. **M4 一期纯文本闭环，F4-7 手写拍照上传后置**：一期交付 AI 设置、OpenAI 兼容服务端代理、**申论卷**作答会话（材料阅读/限时/实时字数/中断续做）、对照自评、AI 批改与 AI 参考答案（版本化内置国考及河北联考 Prompt 模板，后续整包可替换）、挂题范文。`essay_answers` 既有的手写图片/识别列保持预留。
2. **领域命名区分「申论卷」与行测「题组」**：一套给定材料加若干大题称为**申论卷**，作为申论作答会话单位（`essay_sessions`），`essay_answers` 改挂会话以保留多轮作答历史。
3. **每日时政简报与个人申论素材合流**：新增 `daily_briefs`（国内及河北省公考时政、政策文件及申论切入角度）与 `essay_notes`（用户从时政一键收藏或手记的个人**申论素材**），取代原草稿后置的独立素材表；挂题范文继续由 `essay_samples` 承载。前端不新增顶级路由，在 `/shenlun` 内以三 Tab（申论作答 / 每日时政 / 我的素材）承接。
4. **新增受保护 HTTP 入库端点 `/api/ingest/*`，以独立 `INGEST_TOKEN` 鉴权**：提供幂等 upsert 的 `POST /api/ingest/essay-papers` 与 `POST /api/ingest/daily-briefs`，使用 Workers secret `INGEST_TOKEN` 常量时间校验，与用户 JWT 隔离。真题原始采集产物仍留本地 `.import-out/` 不入 Git（延续 ADR-0004）。
5. **双通道自动化采集时政**：本机开机时经 Antigravity `/daily-brief` Skill（Deep Research 联网检索）配合 `tools/importer` CLI 校验推送；关机无人值守时由 GitHub Actions 定时读取 Google Drive 指定文件夹中由云端 Agent 保存的时政文档并调用同一入库端点（未配置 Secrets 时静默跳过）。

## 备选方案

- **在 Workers Cron 直接抓取多源公考站并调长耗时 LLM**：放弃，Workers 免费版受 CPU 与子请求时长约束，且公开站点结构易变。
- **复用 `users.role = 'admin'` 登录态作为入库凭证**：放弃，需脚本持有账号口令换 token，权限面比单一用途 `INGEST_TOKEN` 更宽。

## 影响

- D1 新增迁移 `0006` 细化申论域并增加 `daily_briefs`、`essay_notes`、`essay_sessions`、`ai_reference_answers` 表。
- Workers 新增 secrets：`AI_KEY_SECRET`（AES-GCM 加密用户 AI Key）、`INGEST_TOKEN`（入库端点鉴权）、可选 `REGISTRATION_INVITE_CODE`（公网注册开关）。
