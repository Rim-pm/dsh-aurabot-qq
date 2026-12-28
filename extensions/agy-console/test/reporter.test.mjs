// agy_reporter.py 单测：子代理生命周期防误报、not_fully_idle 兜底、workstationId 优先级与日志时间戳格式。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const AGENT_DIR = fileURLToPath(new URL('../agent/', import.meta.url))

function detectPython() {
  for (const bin of ['python', 'python3']) {
    try {
      const out = execFileSync(bin, ['-c', 'import sys; print(sys.version_info.major)'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim()
      if (out === '3') return bin
    } catch {
      // 继续尝试下一个候选解释器
    }
  }
  return null
}

const PYTHON = detectPython()

function runPy(code, payload = {}) {
  const out = execFileSync(PYTHON, ['-c', code], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PYTHONDONTWRITEBYTECODE: '1',
      PYTHONIOENCODING: 'utf-8',
      TEST_AGENT_DIR: AGENT_DIR,
      TEST_PAYLOAD: JSON.stringify(payload),
    },
  })
  return JSON.parse(out.trim())
}

const PY_SETUP = `
import datetime, json, os, pathlib, sqlite3, sys
sys.path.insert(0, os.environ['TEST_AGENT_DIR'])
import agy_reporter as ar

payload = json.loads(os.environ['TEST_PAYLOAD'])
base = pathlib.Path(payload['dir'])
agy_dir = base / 'agy'
brain_dir = agy_dir / 'brain'
ann_dir = agy_dir / 'annotations'
proj_dir = base / 'projects'
for d in (agy_dir, brain_dir, ann_dir, proj_dir):
    d.mkdir(parents=True, exist_ok=True)

def create_db(rows, parents=()):
    db = agy_dir / 'conversation_summaries.db'
    if db.exists():
        db.unlink()
    con = sqlite3.connect(str(db))
    con.execute('''
        CREATE TABLE conversation_summaries (
            conversation_id TEXT PRIMARY KEY,
            title TEXT, preview TEXT, step_count INTEGER,
            last_modified_time TEXT, status TEXT, project_id TEXT,
            parent_conversation_id TEXT, not_fully_idle INTEGER,
            killed INTEGER, last_user_input_time TEXT
        )
    ''')
    con.execute('CREATE TABLE conversation_parents (conversation_id TEXT PRIMARY KEY, parent_id TEXT NOT NULL)')
    con.executemany('INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?,?,?,?,?)', rows)
    con.executemany('INSERT INTO conversation_parents VALUES (?,?)', parents)
    con.commit()
    con.close()

def write_transcript(cid, lines):
    log_dir = brain_dir / cid / '.system_generated' / 'logs'
    log_dir.mkdir(parents=True, exist_ok=True)
    fp = log_dir / 'transcript.jsonl'
    fp.write_text('\\n'.join(json.dumps(x, ensure_ascii=False) for x in lines) + '\\n', encoding='utf-8')
`

test('等待子代理防误报：DB 子会话 IDLE 且未回传时保持 waiting_subagent，回传后变 idle', { skip: !PYTHON }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-rep-sub-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const res = runPy(`${PY_SETUP}
now_iso = '2026-12-28T06:00:00+00:00'
now_ms = ar.parse_timestamp_ms('2026-12-28T06:02:00+00:00')
parent_id = 'parent-001'
sub_id = 'sub-001'
create_db([
    (parent_id, 'Parent Task', '', 10, now_iso, 'CASCADE_RUN_STATUS_IDLE', '', '', 1, 0, now_iso),
    (sub_id, 'Sub Task', '', 5, now_iso, 'CASCADE_RUN_STATUS_IDLE', '', parent_id, 0, 0, now_iso),
])
invoke_line = {
    'type': 'PLANNER_RESPONSE',
    'tool_calls': [{'name': 'invoke_subagent', 'args': {'TypeName': 'research', 'Role': 'Helper', 'Prompt': 'check'}}],
}
created_line = {
    'type': 'GENERIC',
    'status': 'DONE',
    'content': 'Created the following subagent:\\n{\\n  "conversationId": "' + sub_id + '"\\n}',
}
# 模拟 run_command 输出中恰好打印了别的会话的 Created the following subagent 文本，不应误识别
fake_cmd_turn = {
    'type': 'PLANNER_RESPONSE',
    'tool_calls': [{'name': 'run_command', 'args': {'CommandLine': 'echo dump'}}],
}
fake_cmd_out = {
    'type': 'GENERIC',
    'status': 'DONE',
    'content': 'Command output:\\nCreated the following subagent:\\n{\\n  "conversationId": "ghost-999"\\n}',
}
write_transcript(parent_id, [invoke_line, created_line, fake_cmd_turn, fake_cmd_out])
scanner = ar.AntigravityScanner(agy_dir=agy_dir, projects_dir=proj_dir)
before = scanner.scan(limit=10, now_ms=now_ms)

create_db([
    (parent_id, 'Parent Task', '', 12, now_iso, 'CASCADE_RUN_STATUS_IDLE', '', '', 0, 0, now_iso),
    (sub_id, 'Sub Task', '', 8, now_iso, 'CASCADE_RUN_STATUS_IDLE', '', parent_id, 0, 0, now_iso),
])
done_line = {
    'type': 'SYSTEM_MESSAGE',
    'content': '<SYSTEM_MESSAGE>\\n[Message] timestamp=2026-12-28T06:01:00Z sender=' + sub_id + ' content=done\\n</SYSTEM_MESSAGE>',
}
write_transcript(parent_id, [invoke_line, created_line, fake_cmd_turn, fake_cmd_out, done_line])
after = ar.AntigravityScanner(agy_dir=agy_dir, projects_dir=proj_dir).scan(limit=10, now_ms=now_ms)

print(json.dumps({'before': before, 'after': after}, ensure_ascii=False))
`, { dir })

  assert.equal(res.before.length, 1)
  assert.equal(res.before[0].state, 'waiting_subagent')
  assert.equal(res.before[0].runningSubagentCount, 1)
  assert.equal(res.after.length, 1)
  assert.equal(res.after[0].state, 'idle')
  assert.equal(res.after[0].runningSubagentCount, 0)
})

test('manage_subagents(kill/kill_all) 与 send_message 唤醒已知子代理追踪', { skip: !PYTHON }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-rep-msg-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const res = runPy(`${PY_SETUP}
now_iso = '2026-12-28T06:00:00+00:00'
now_ms = ar.parse_timestamp_ms('2026-12-28T06:02:00+00:00')
parent_id = 'parent-002'
sub_a = 'sub-aaa'
sub_b = 'sub-bbb'
create_db([
    (parent_id, 'Parent', '', 10, now_iso, 'CASCADE_RUN_STATUS_IDLE', '', '', 1, 0, now_iso),
])

def created(scid):
    return {
        'type': 'GENERIC',
        'status': 'DONE',
        'content': 'Created the following subagent:\\n{\\n  "conversationId": "' + scid + '"\\n}',
    }

lines = [
    {'type': 'PLANNER_RESPONSE', 'tool_calls': [{'name': 'invoke_subagent', 'args': {'TypeName': 'research'}}]},
    created(sub_a),
    created(sub_b),
]
# kill sub_a（兼容 JSON 字符串形式）
lines.append({
    'type': 'PLANNER_RESPONSE',
    'tool_calls': [{'name': 'manage_subagents', 'args': {'Action': 'kill', 'ConversationIds': json.dumps([sub_a])}}],
})
write_transcript(parent_id, lines)
after_kill = ar.AntigravityScanner(agy_dir=agy_dir, projects_dir=proj_dir).scan(limit=10, now_ms=now_ms)

# send_message 给已知子代理 sub_a 应重新进入 pendingSubagents
lines.append({
    'type': 'PLANNER_RESPONSE',
    'tool_calls': [{'name': 'send_message', 'args': {'Recipient': sub_a, 'Message': 'continue'}}],
})
write_transcript(parent_id, lines)
after_send = ar.AntigravityScanner(agy_dir=agy_dir, projects_dir=proj_dir).scan(limit=10, now_ms=now_ms)

# kill_all 清空全部待返回子代理
lines.append({
    'type': 'PLANNER_RESPONSE',
    'tool_calls': [{'name': 'manage_subagents', 'args': {'Action': 'kill_all'}}],
})
write_transcript(parent_id, lines)
tinfo_all = ar.inspect_transcript(brain_dir, parent_id, {})

print(json.dumps({
    'after_kill_state': after_kill[0]['state'],
    'after_kill_count': after_kill[0]['runningSubagentCount'],
    'after_send_state': after_send[0]['state'],
    'after_send_count': after_send[0]['runningSubagentCount'],
    'after_kill_all': tinfo_all['pendingSubagents'],
}, ensure_ascii=False))
`, { dir })

  assert.equal(res.after_kill_state, 'waiting_subagent')
  assert.equal(res.after_kill_count, 1)
  assert.equal(res.after_send_state, 'waiting_subagent')
  assert.equal(res.after_send_count, 2)
  assert.deepEqual(res.after_kill_all, [])
})

test('not_fully_idle 兜底为 waiting_task，仅存在 IsDaemon 常驻命令时保持 idle', { skip: !PYTHON }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-rep-nfi-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const res = runPy(`${PY_SETUP}
now_iso = '2026-12-28T06:00:00+00:00'
now_ms = ar.parse_timestamp_ms('2026-12-28T06:02:00+00:00')
cid_nfi = 'sess-nfi'
cid_daemon = 'sess-daemon'
create_db([
    (cid_nfi, 'Bg Work', '', 4, now_iso, 'CASCADE_RUN_STATUS_IDLE', '', '', 1, 0, now_iso),
    (cid_daemon, 'Dev Server', '', 4, now_iso, 'CASCADE_RUN_STATUS_IDLE', '', '', 1, 0, now_iso),
])
write_transcript(cid_nfi, [{'type': 'PLANNER_RESPONSE', 'content': 'working'}])
write_transcript(cid_daemon, [
    {
        'type': 'PLANNER_RESPONSE',
        'tool_calls': [{'name': 'run_command', 'args': {'CommandLine': 'npm run dev-server-watch', 'IsDaemon': True}}],
    },
    {
        'type': 'GENERIC',
        'status': 'RUNNING',
        'content': 'Tool is running as a background task with task id: ' + cid_daemon + '/task-1\\nTask Description: npm run dev-server-watch',
    },
])
items = ar.AntigravityScanner(agy_dir=agy_dir, projects_dir=proj_dir).scan(limit=10, now_ms=now_ms)
by_id = {x['id']: x for x in items}
print(json.dumps({'nfi': by_id[cid_nfi], 'daemon': by_id[cid_daemon]}, ensure_ascii=False))
`, { dir })

  assert.equal(res.nfi.state, 'waiting_task')
  assert.equal(res.nfi.wait?.label, '存在未完成的后台操作')
  assert.equal(res.daemon.state, 'idle')
})

test('workstationId 优先级：环境变量 > 配置文件 > socket.gethostname()', { skip: !PYTHON }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-rep-cfg-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const res = runPy(`
import json, os, pathlib, socket, sys
sys.path.insert(0, os.environ['TEST_AGENT_DIR'])
import agy_reporter as ar

payload = json.loads(os.environ['TEST_PAYLOAD'])
base = pathlib.Path(payload['dir'])
cfg_with_id = base / 'with_id.json'
cfg_with_id.write_text(json.dumps({'serverUrl': 'https://example.invalid', 'token': 'tok', 'workstationId': 'win-main'}), encoding='utf-8')
cfg_empty = base / 'empty.json'
cfg_empty.write_text(json.dumps({'serverUrl': 'https://example.invalid', 'token': 'tok'}), encoding='utf-8')

os.environ.pop('RIMBOT_WORKSTATION_ID', None)
from_file = ar._load_reporter_config(cfg_with_id)['workstationId']
from_host = ar._load_reporter_config(cfg_empty)['workstationId']
os.environ['RIMBOT_WORKSTATION_ID'] = 'env-override'
from_env = ar._load_reporter_config(cfg_with_id)['workstationId']
print(json.dumps({'from_file': from_file, 'from_host': from_host, 'from_env': from_env, 'hostname': socket.gethostname()}))
`, { dir })

  assert.equal(res.from_file, 'win-main')
  assert.equal(res.from_host, res.hostname || 'win-main')
  assert.equal(res.from_env, 'env-override')
})

test('_format_log_line 输出带标准时间戳前缀', { skip: !PYTHON }, () => {
  const res = runPy(`
import datetime, json, os, sys
sys.path.insert(0, os.environ['TEST_AGENT_DIR'])
import agy_reporter as ar
line = ar._format_log_line('测试日志', datetime.datetime(2026, 12, 28, 14, 55, 1))
print(json.dumps({'line': line}, ensure_ascii=False))
`)
  assert.match(res.line, /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\] \[agy_reporter\] /)
  assert.equal(res.line, '[2026-12-28 14:55:01] [agy_reporter] 测试日志')
})

test('长等待唤醒不误报 stale，持续 running 满阈值后仍会报警', { skip: !PYTHON }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-rep-wake-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const res = runPy(`${PY_SETUP}
t0_iso = '2026-12-28T12:14:40+00:00'
t0_ms = ar.parse_timestamp_ms(t0_iso)
t0_sec = t0_ms / 1000.0
parent_id = 'parent-wake'
sub_id = 'sub-wake'

def set_mtime(cid, sec):
    fp = brain_dir / cid / '.system_generated' / 'logs' / 'transcript.jsonl'
    os.utime(fp, (sec, sec))

write_transcript(parent_id, [
    {'type': 'PLANNER_RESPONSE', 'tool_calls': [{'name': 'invoke_subagent', 'args': {'TypeName': 'research'}}]},
    {'type': 'GENERIC', 'status': 'DONE', 'content': 'Created the following subagent:\\n{\\n  "conversationId": "' + sub_id + '"\\n}'},
])
set_mtime(parent_id, t0_sec)

# t0: 正在等待子代理
create_db([
    (parent_id, 'Main', '', 100, t0_iso, 'CASCADE_RUN_STATUS_IDLE', '', '', 1, 0, t0_iso),
    (sub_id, 'Worker', '', 10, t0_iso, 'CASCADE_RUN_STATUS_RUNNING', '', parent_id, 1, 0, t0_iso),
])
scanner = ar.AntigravityScanner(agy_dir=agy_dir, projects_dir=proj_dir)
s1 = scanner.scan(limit=10, stale_seconds=600, now_ms=t0_ms)

# t0 + 900s: 子代理刚发系统消息唤醒主会话，status 已变 RUNNING 但 last_modified_time 与 transcript mtime 仍停在 t0
write_transcript(parent_id, [
    {'type': 'PLANNER_RESPONSE', 'tool_calls': [{'name': 'invoke_subagent', 'args': {'TypeName': 'research'}}]},
    {'type': 'GENERIC', 'status': 'DONE', 'content': 'Created the following subagent:\\n{\\n  "conversationId": "' + sub_id + '"\\n}'},
    {'type': 'SYSTEM_MESSAGE', 'content': '<SYSTEM_MESSAGE>\\n[Message] timestamp=2026-12-28T12:29:40Z sender=' + sub_id + ' content=done\\n</SYSTEM_MESSAGE>'},
])
set_mtime(parent_id, t0_sec)
create_db([
    (parent_id, 'Main', '', 100, t0_iso, 'CASCADE_RUN_STATUS_RUNNING', '', '', 1, 0, t0_iso),
    (sub_id, 'Worker', '', 12, t0_iso, 'CASCADE_RUN_STATUS_IDLE', '', parent_id, 0, 0, t0_iso),
])
s2 = scanner.scan(limit=10, stale_seconds=600, now_ms=t0_ms + 900_000)

# t0 + 1499s: 连续 running 599s，仍不应触发 stale
s3 = scanner.scan(limit=10, stale_seconds=600, now_ms=t0_ms + 1_499_000)

# t0 + 1500s: 连续 running 满 600s 无进展，应转为 stale 且 staleForSec == 600
s4 = scanner.scan(limit=10, stale_seconds=600, now_ms=t0_ms + 1_500_000)

print(json.dumps({'s1': s1[0], 's2': s2[0], 's3': s3[0], 's4': s4[0]}, ensure_ascii=False))
`, { dir })

  assert.equal(res.s1.state, 'waiting_subagent')
  assert.equal(res.s2.state, 'running')
  assert.equal(res.s2.staleForSec, undefined)
  assert.equal(res.s3.state, 'running')
  assert.equal(res.s4.state, 'stale')
  assert.equal(res.s4.staleForSec, 600)
})

test('冷启动首扫：近期子会话/新用户输入维持 running，真无进展仍判 stale', { skip: !PYTHON }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-rep-cold-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const res = runPy(`${PY_SETUP}
t0_iso = '2026-12-28T12:00:00+00:00'
t_recent_iso = '2026-12-28T12:14:55+00:00'
t0_ms = ar.parse_timestamp_ms(t0_iso)
t0_sec = t0_ms / 1000.0
now_ms = t0_ms + 900_000

for cid in ('p-child', 'p-input', 'p-stuck'):
    write_transcript(cid, [{'type': 'PLANNER_RESPONSE', 'content': 'working'}])
    os.utime(brain_dir / cid / '.system_generated' / 'logs' / 'transcript.jsonl', (t0_sec, t0_sec))

create_db([
    ('p-child', 'Recent Child', '', 20, t0_iso, 'CASCADE_RUN_STATUS_RUNNING', '', '', 0, 0, t0_iso),
    ('sub-recent', 'Worker', '', 5, t_recent_iso, 'CASCADE_RUN_STATUS_IDLE', '', 'p-child', 0, 0, t0_iso),
    ('p-input', 'Recent Input', '', 20, t0_iso, 'CASCADE_RUN_STATUS_RUNNING', '', '', 0, 0, t_recent_iso),
    ('p-stuck', 'Stuck', '', 20, t0_iso, 'CASCADE_RUN_STATUS_RUNNING', '', '', 0, 0, t0_iso),
])
items = ar.AntigravityScanner(agy_dir=agy_dir, projects_dir=proj_dir).scan(limit=10, stale_seconds=600, now_ms=now_ms)
by_id = {x['id']: x for x in items}
print(json.dumps({
    'child': by_id['p-child'],
    'input': by_id['p-input'],
    'stuck': by_id['p-stuck'],
}, ensure_ascii=False))
`, { dir })

  assert.equal(res.child.state, 'running')
  assert.equal(res.input.state, 'running')
  assert.equal(res.stuck.state, 'stale')
  assert.equal(res.stuck.staleForSec, 900)
})

test('RUNNING 且存在挂起 expctl 后台任务时超时回落为 waiting_exp 不误报 stale', { skip: !PYTHON }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-rep-exp-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const res = runPy(`${PY_SETUP}
t0_iso = '2026-12-28T12:00:00+00:00'
t0_ms = ar.parse_timestamp_ms(t0_iso)
t0_sec = t0_ms / 1000.0
cid = 'sess-exp'

create_db([
    (cid, 'Exp Runner', '', 30, t0_iso, 'CASCADE_RUN_STATUS_RUNNING', '', '', 1, 0, t0_iso),
])
write_transcript(cid, [
    {
        'type': 'PLANNER_RESPONSE',
        'tool_calls': [{'name': 'run_command', 'args': {'CommandLine': 'expctl wait --job j123'}}],
    },
    {
        'type': 'GENERIC',
        'status': 'RUNNING',
        'content': 'Tool is running as a background task with task id: ' + cid + '/task-exp\\nTask Description: expctl wait --job j123',
    },
])
os.utime(brain_dir / cid / '.system_generated' / 'logs' / 'transcript.jsonl', (t0_sec, t0_sec))

items = ar.AntigravityScanner(agy_dir=agy_dir, projects_dir=proj_dir).scan(limit=10, stale_seconds=600, now_ms=t0_ms + 900_000)
print(json.dumps(items[0], ensure_ascii=False))
`, { dir })

  assert.equal(res.state, 'waiting_exp')
  assert.equal(res.staleForSec, undefined)
  assert.equal(res.wait?.kind, 'expctl')
})
