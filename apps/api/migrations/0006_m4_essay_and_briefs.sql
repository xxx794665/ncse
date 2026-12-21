-- M4 申论一期、每日时政简报与个人申论素材（ADR-0015）
-- 生产库当前 essay_* 表均为 0 行，安全扩展列并重建 essay_answers 以改挂 essay_sessions。

ALTER TABLE `essay_materials` ADD `source_key` text NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE `essay_materials` ADD `title` text NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE `essay_materials` ADD `theme` text;
--> statement-breakpoint
CREATE UNIQUE INDEX `essay_materials_source_key_uq` ON `essay_materials` (`source_key`);
--> statement-breakpoint
ALTER TABLE `essay_questions` ADD `sequence` integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
ALTER TABLE `essay_questions` ADD `question_type` text DEFAULT 'summary' NOT NULL;
--> statement-breakpoint
ALTER TABLE `essay_questions` ADD `word_limit` integer;
--> statement-breakpoint
ALTER TABLE `essay_questions` ADD `max_score` real DEFAULT 20 NOT NULL;
--> statement-breakpoint
ALTER TABLE `essay_questions` ADD `reference_answer` text;
--> statement-breakpoint
CREATE INDEX `essay_questions_material_seq_idx` ON `essay_questions` (`material_id`,`sequence`);
--> statement-breakpoint
CREATE TABLE `essay_sessions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` integer NOT NULL,
	`material_id` integer NOT NULL,
	`total_minutes` integer DEFAULT 150 NOT NULL,
	`elapsed_ms` integer DEFAULT 0 NOT NULL,
	`status` text DEFAULT 'in_progress' NOT NULL,
	`submitted_at` text,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`material_id`) REFERENCES `essay_materials`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `essay_sessions_user_status_idx` ON `essay_sessions` (`user_id`,`status`);
--> statement-breakpoint
DROP TABLE `ai_grades`;
--> statement-breakpoint
DROP TABLE `essay_answers`;
--> statement-breakpoint
CREATE TABLE `essay_answers` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`session_id` integer NOT NULL,
	`user_id` integer NOT NULL,
	`question_id` integer NOT NULL,
	`content_text` text DEFAULT '' NOT NULL,
	`word_count` integer DEFAULT 0 NOT NULL,
	`self_score` real,
	`self_comment` text,
	`image_path` text,
	`handwritten_text` text,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `essay_sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`question_id`) REFERENCES `essay_questions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `essay_answers_session_question_uq` ON `essay_answers` (`session_id`,`question_id`);
--> statement-breakpoint
CREATE INDEX `essay_answers_user_question_idx` ON `essay_answers` (`user_id`,`question_id`);
--> statement-breakpoint
CREATE TABLE `ai_grades` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`answer_id` integer NOT NULL,
	`model` text NOT NULL,
	`score` real,
	`comment` text,
	`details` text,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	FOREIGN KEY (`answer_id`) REFERENCES `essay_answers`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `ai_grades_answer_idx` ON `ai_grades` (`answer_id`);
--> statement-breakpoint
CREATE TABLE `ai_reference_answers` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`question_id` integer NOT NULL,
	`model` text NOT NULL,
	`prompt_version` text NOT NULL,
	`content` text NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	FOREIGN KEY (`question_id`) REFERENCES `essay_questions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `ai_ref_answers_question_idx` ON `ai_reference_answers` (`question_id`);
--> statement-breakpoint
CREATE TABLE `daily_briefs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`brief_date` text NOT NULL,
	`scope` text NOT NULL,
	`source_key` text NOT NULL,
	`title` text NOT NULL,
	`source_name` text NOT NULL,
	`source_url` text,
	`summary` text NOT NULL,
	`shenlun_angles` text NOT NULL,
	`tags` text NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `daily_briefs_source_key_uq` ON `daily_briefs` (`source_key`);
--> statement-breakpoint
CREATE INDEX `daily_briefs_date_scope_idx` ON `daily_briefs` (`brief_date`,`scope`);
--> statement-breakpoint
CREATE TABLE `essay_notes` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` integer NOT NULL,
	`brief_id` integer,
	`title` text NOT NULL,
	`theme` text NOT NULL,
	`content` text NOT NULL,
	`source_name` text,
	`source_url` text,
	`personal_note` text,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`brief_id`) REFERENCES `daily_briefs`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `essay_notes_user_brief_uq` ON `essay_notes` (`user_id`,`brief_id`);
--> statement-breakpoint
CREATE INDEX `essay_notes_user_theme_idx` ON `essay_notes` (`user_id`,`theme`);
