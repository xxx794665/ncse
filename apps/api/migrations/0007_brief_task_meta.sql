-- 每日时政简报增加任务来源与任务 ID 元信息（GitHub Actions 定时/手动、Antigravity 自动/手动补跑等）
ALTER TABLE `daily_briefs` ADD COLUMN `task_source` text;
ALTER TABLE `daily_briefs` ADD COLUMN `task_id` text;
ALTER TABLE `daily_briefs` ADD COLUMN `task_url` text;
