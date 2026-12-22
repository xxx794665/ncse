#!/usr/bin/env node
/**
 * GitHub Actions 每日时政同步配置与一键调试脚本（ADR-0015）。
 * 用法：
 *   node tools/importer/scripts/setup-brief-sync.mjs status
 *   node tools/importer/scripts/setup-brief-sync.mjs set-gemini-key --key <AIza...>
 *   node tools/importer/scripts/setup-brief-sync.mjs test-action [--dry-run] [--date YYYY-MM-DD] [--model gemini-4-neon]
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
  for (const key of ['INGEST_TOKEN', 'GEMINI_API_KEY']) {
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

function cmdSetGeminiKey(args) {
  const { values } = parseArgs({
    args,
    options: { key: { type: 'string' } },
  })
  const key = values.key?.trim()
  if (!key) throw new Error('缺少 --key <GEMINI_API_KEY>')
  runGh(['secret', 'set', 'GEMINI_API_KEY'], { input: key })
  console.log('✓ 已写入 GitHub Secret: GEMINI_API_KEY')
}

function cmdTestAction(args) {
  const { values } = parseArgs({
    args,
    options: {
      'dry-run': { type: 'boolean', default: false },
      date: { type: 'string', default: '' },
      model: { type: 'string', default: '' },
    },
  })
  const ghArgs = [
    'workflow',
    'run',
    'daily-brief-sync.yml',
    '-f',
    `dry_run=${values['dry-run'] ? 'true' : 'false'}`,
  ]
  if (values.date) ghArgs.push('-f', `brief_date=${values.date}`)
  if (values.model) ghArgs.push('-f', `model=${values.model}`)
  runGh(ghArgs)
  console.log('✓ 已触发 daily-brief-sync.yml，稍后可用 `gh run watch` 或 `node tools/importer/scripts/setup-brief-sync.mjs status` 查看结果。')
}

const [sub, ...rest] = process.argv.slice(2)
try {
  if (sub === 'status') {
    cmdStatus()
  } else if (sub === 'set-gemini-key') {
    cmdSetGeminiKey(rest)
  } else if (sub === 'set-drive-sa') {
    cmdSetDriveSa(rest)
  } else if (sub === 'test-action') {
    cmdTestAction(rest)
  } else {
    console.error(
      '用法：\n' +
        '  node tools/importer/scripts/setup-brief-sync.mjs status\n' +
        '  node tools/importer/scripts/setup-brief-sync.mjs set-gemini-key --key <AIza...>\n' +
        '  node tools/importer/scripts/setup-brief-sync.mjs test-action [--dry-run] [--date YYYY-MM-DD] [--model gemini-4-neon]',
    )
    process.exit(2)
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
}
