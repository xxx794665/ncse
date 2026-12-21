#!/usr/bin/env node
/**
 * GitHub Actions 每日时政同步配置与一键调试脚本（ADR-0015）。
 * 用法：
 *   node tools/importer/scripts/setup-brief-sync.mjs status
 *   node tools/importer/scripts/setup-brief-sync.mjs set-drive-sa --file <service-account.json> [--folder-id <id>]
 *   node tools/importer/scripts/setup-brief-sync.mjs test-action [--dry-run] [--lookback-days 3]
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'

function runGh(args, options = {}) {
  return execFileSync('gh', args, {
    encoding: 'utf8',
    stdio: options.input !== undefined ? ['pipe', 'pipe', 'pipe'] : ['inherit', 'pipe', 'pipe'],
    input: options.input,
  }).trim()
}

function cmdStatus() {
  console.log('=== GitHub Secrets 状态 ===')
  const raw = runGh(['secret', 'list'])
  const names = new Set(
    raw
      .split(/\r?\n/)
      .map((line) => line.split(/\s+/)[0])
      .filter(Boolean),
  )
  for (const key of ['INGEST_TOKEN', 'GOOGLE_SERVICE_ACCOUNT_JSON', 'GOOGLE_OAUTH_REFRESH_TOKEN', 'GDRIVE_BRIEF_FOLDER_ID']) {
    console.log(`- ${key}: ${names.has(key) ? '✓ 已配置' : '✗ 未配置'}`)
  }
  console.log('\n=== 最近 3 次 Daily Brief Sync 运行 ===')
  try {
    console.log(runGh(['run', 'list', '--workflow=daily-brief-sync.yml', '--limit=3']))
  } catch {
    console.log('暂无运行记录')
  }
}

function cmdSetDriveSa(args) {
  const { values } = parseArgs({
    args,
    options: {
      file: { type: 'string' },
      'folder-id': { type: 'string' },
    },
  })
  if (!values.file) {
    throw new Error('缺少 --file <service-account.json>')
  }
  const abs = path.resolve(values.file)
  const content = fs.readFileSync(abs, 'utf8')
  const parsed = JSON.parse(content)
  if (!parsed.client_email || !parsed.private_key) {
    throw new Error('该 JSON 不是有效的 Google Service Account 凭据（缺少 client_email / private_key）')
  }
  runGh(['secret', 'set', 'GOOGLE_SERVICE_ACCOUNT_JSON'], { input: content })
  console.log(`✓ 已写入 GitHub Secret: GOOGLE_SERVICE_ACCOUNT_JSON（请记得在 Google Drive 把时政文件夹共享给 ${parsed.client_email} 只读）`)

  if (values['folder-id']) {
    runGh(['secret', 'set', 'GDRIVE_BRIEF_FOLDER_ID'], { input: values['folder-id'].trim() })
    console.log(`✓ 已写入 GitHub Secret: GDRIVE_BRIEF_FOLDER_ID`)
  }
}

function cmdTestAction(args) {
  const { values } = parseArgs({
    args,
    options: {
      'dry-run': { type: 'boolean', default: false },
      'lookback-days': { type: 'string', default: '3' },
    },
  })
  const ghArgs = [
    'workflow',
    'run',
    'daily-brief-sync.yml',
    '-f',
    `dry_run=${values['dry-run'] ? 'true' : 'false'}`,
    '-f',
    `lookback_days=${values['lookback-days']}`,
  ]
  runGh(ghArgs)
  console.log('✓ 已触发 daily-brief-sync.yml，稍后可用 `gh run watch` 或 `node tools/importer/scripts/setup-brief-sync.mjs status` 查看结果。')
}

const [sub, ...rest] = process.argv.slice(2)
try {
  if (sub === 'status') {
    cmdStatus()
  } else if (sub === 'set-drive-sa') {
    cmdSetDriveSa(rest)
  } else if (sub === 'test-action') {
    cmdTestAction(rest)
  } else {
    console.error(
      '用法：\n' +
        '  node tools/importer/scripts/setup-brief-sync.mjs status\n' +
        '  node tools/importer/scripts/setup-brief-sync.mjs set-drive-sa --file <sa.json> [--folder-id <id>]\n' +
        '  node tools/importer/scripts/setup-brief-sync.mjs test-action [--dry-run] [--lookback-days 3]',
    )
    process.exit(2)
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
}
