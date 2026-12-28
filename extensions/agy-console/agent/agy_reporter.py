#!/usr/bin/env python3
"""Zero-dependency local Antigravity session scanner and RimBot reporter."""

from __future__ import annotations

import argparse
import datetime
import json
import os
import re
import socket
import sqlite3
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any


def _configure_stdio() -> None:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")


# --- 脱敏正则 ---
_FENCED_CODE_RE = re.compile(r"```[\s\S]*?```")
_BEARER_RE = re.compile(r"Bearer\s+[^\s]+", re.IGNORECASE)
_URL_QUERY_SECRET_RE = re.compile(r"([?&](?:token|access_token|secret|key|password)=)[^&#\s]+", re.IGNORECASE)
_WIN_ABS_PATH_RE = re.compile(r"[A-Za-z]:\\(?:[^\\\s\"'<>|]+\\)+[^\\\s\"'<>|]*")
_WIN_SLASH_PATH_RE = re.compile(r"(?:file:///|(?<![A-Za-z0-9+.-]))[A-Za-z]:/(?:[^\s\"'<>|)]+)")
_POSIX_ABS_PATH_RE = re.compile(r"/(?:home|Users|opt|etc|var|tmp)/[^\s\"'<>|]+")
_CTRL_RE = re.compile(r"[\x00-\x1f\x7f]+")

# --- 轨迹解析正则（复用 my-chat-wait 思路） ---
_TASK_ID_RE = re.compile(r"Tool is running as a background task with task id:\s*([^\s\"'<>]+)")
_SUBAGENT_CREATED_RE = re.compile(
    r'(?:^|\n)Created the following subagent:\s*\{[\s\S]*?"conversationId"\s*:\s*"([^"]+)"',
    re.IGNORECASE,
)
_TASK_DESC_RE = re.compile(r"Task Description:\s*(.+)")
_CRON_PROMPT_RE = re.compile(r"^Cron:.*?,\s*Prompt:\s*(.+)")
_CRON_ITER_RE = re.compile(r"\(iteration\s+(\d+)\)\s*(?:</SYSTEM_MESSAGE>)?\s*$", re.IGNORECASE)
_SENDER_RE = re.compile(r"sender=([^\s]+)")
_MSG_CONTENT_RE = re.compile(r"\bcontent=(.*)", re.DOTALL)
_NO_TASKS_RE = re.compile(r"^Created At:[^\n]*\nCompleted At:[^\n]*\nNo background tasks are currently running\.\s*$")
_TERMINAL_TASK_PHRASES = (
    "finished with result",
    "was canceled",
    "was cancelled",
    "killed",
    "terminated",
)
_NON_TERMINAL_CMD_PREFIX = "background command is still running after "
_WAIT_ID_RE = re.compile(r"--id\s+([a-f0-9-]{8,64})", re.IGNORECASE)
_ANN_TITLE_RE = re.compile(r'\btitle:"((?:[^"\\]|\\.)*)"')
_ANN_ARCHIVED_RE = re.compile(r"\barchived:true\b")

_ACTIVE_RUN_STATUS = "CASCADE_RUN_STATUS_RUNNING"


def sanitize_text(raw: Any, max_len: int = 120) -> str:
    if raw is None:
        return ""
    s = str(raw)
    s = _FENCED_CODE_RE.sub(" [代码已省略] ", s)
    s = _BEARER_RE.sub("Bearer ***", s)
    s = _URL_QUERY_SECRET_RE.sub(r"\1***", s)
    s = _WIN_ABS_PATH_RE.sub("[路径]", s)
    s = _WIN_SLASH_PATH_RE.sub("[路径]", s)
    s = _POSIX_ABS_PATH_RE.sub("[路径]", s)
    s = _CTRL_RE.sub(" ", s)
    s = " ".join(s.split()).strip()
    if len(s) <= max_len:
        return s
    return s[: max(0, max_len - 1)].rstrip() + "…"


def parse_timestamp_ms(raw: Any) -> int:
    if raw is None or raw == "":
        return 0
    if isinstance(raw, (int, float)):
        v = float(raw)
        return int(v * 1000) if v < 1e12 else int(v)
    s = str(raw).strip()
    if not s:
        return 0
    # 兼容 SQLite datetime: "2026-12-27 09:37:16.6910465+00:00"
    if " " in s and "T" not in s:
        s = s.replace(" ", "T", 1)
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    if "." in s:
        head, rest = s.split(".", 1)
        tz_pos = -1
        for ch in ("+", "-"):
            idx = rest.find(ch)
            if idx != -1 and (tz_pos == -1 or idx < tz_pos):
                tz_pos = idx
        if tz_pos != -1:
            s = f"{head}.{rest[:tz_pos][:6]}{rest[tz_pos:]}"
        else:
            s = f"{head}.{rest[:6]}"
    try:
        dt = datetime.datetime.fromisoformat(s)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=datetime.timezone.utc)
        return int(dt.timestamp() * 1000)
    except ValueError:
        return 0


def _is_true_arg(val: Any) -> bool:
    return val is True or str(val).strip().strip('"').lower() == "true"


def _parse_int_arg(val: Any) -> int | None:
    if val is None or isinstance(val, bool):
        return None
    try:
        n = int(str(val).strip().strip('"'))
        return n if n > 0 else None
    except ValueError:
        return None


def _norm_cmd(val: Any) -> str:
    if val is None:
        return ""
    s = str(val).strip()
    if len(s) >= 2 and s[0] == '"' and s[-1] == '"':
        try:
            decoded = json.loads(s)
            if isinstance(decoded, str):
                s = decoded
        except json.JSONDecodeError:
            s = s[1:-1]
    return " ".join(s.split())


def _matches_prefix(desc_norm: str, rules: list[str]) -> bool:
    if not desc_norm or not rules:
        return False
    for r in rules:
        if not r:
            continue
        if desc_norm == r:
            return True
        cmp_len = min(len(desc_norm), len(r), 40)
        if cmp_len >= 8 and desc_norm[:cmp_len] == r[:cmp_len]:
            return True
    return False


def _match_cron_max_iters(prompt_norm: str, rules: list[tuple[str, int]]) -> int | None:
    for pat, max_it in reversed(rules):
        if _matches_prefix(prompt_norm, [pat]):
            return max_it
    return None


def load_projects(projects_dir: Path | None = None) -> dict[str, str]:
    base = projects_dir or (Path.home() / ".gemini" / "config" / "projects")
    mapping: dict[str, str] = {}
    if not base.is_dir():
        return mapping
    for fp in base.glob("*.json"):
        try:
            data = json.loads(fp.read_text(encoding="utf-8", errors="replace"))
        except (OSError, json.JSONDecodeError):
            continue
        pid = str(data.get("id") or fp.stem).strip()
        name = sanitize_text(data.get("name") or "", 48)
        if pid and name:
            mapping[pid] = name
    return mapping


def load_annotation(
    ann_dir: Path,
    cid: str,
    cache: dict[str, tuple[int, dict[str, Any]]],
) -> dict[str, Any]:
    fp = ann_dir / f"{cid}.pbtxt"
    try:
        st = fp.stat()
    except OSError:
        cache.pop(cid, None)
        return {}
    hit = cache.get(cid)
    if hit and hit[0] == st.st_mtime_ns:
        return hit[1]
    res: dict[str, Any] = {}
    try:
        raw = fp.read_text(encoding="utf-8", errors="replace")
        m_title = _ANN_TITLE_RE.search(raw)
        if m_title:
            raw_t = m_title.group(1)
            # pbtxt 中文多为原生 UTF-8，仅反转义引号/反斜杠及可选的 \ooo 八进制字节
            raw_t = raw_t.replace(r'\"', '"').replace(r"\\", "\\")
            if re.search(r"\\[0-7]{3}", raw_t):
                try:
                    raw_t = re.sub(
                        r"((?:\\[0-7]{3})+)",
                        lambda m: bytes(int(x, 8) for x in m.group(1).split("\\")[1:]).decode("utf-8", errors="replace"),
                        raw_t,
                    )
                except ValueError:
                    pass
            res["title"] = raw_t
        if _ANN_ARCHIVED_RE.search(raw):
            res["archived"] = True
    except OSError:
        return {}
    cache[cid] = (st.st_mtime_ns, res)
    return res


def inspect_transcript(
    brain_dir: Path,
    cid: str,
    cache: dict[str, tuple[tuple[int, int], dict[str, Any]]],
) -> dict[str, Any]:
    path = brain_dir / cid / ".system_generated" / "logs" / "transcript.jsonl"
    empty: dict[str, Any] = {
        "exists": False,
        "mtimeMs": 0,
        "lastModel": "",
        "lastSummary": "",
        "lastToolNames": [],
        "pendingTasks": [],
        "pendingTaskDetails": [],
        "pendingSubagents": [],
        "hasDaemonTasks": False,
        "waitingUser": False,
    }
    try:
        st = path.stat()
    except OSError:
        cache.pop(cid, None)
        return empty

    key = (st.st_mtime_ns, st.st_size)
    hit = cache.get(cid)
    if hit and hit[0] == key:
        return hit[1]

    info: dict[str, Any] = {
        **empty,
        "exists": True,
        "mtimeMs": int(st.st_mtime * 1000),
    }

    task_prefix = f"{cid}/"
    daemon_cmds: list[str] = []
    daemon_cron_prompts: list[str] = []
    cron_max_rules: list[tuple[str, int]] = []
    started_tasks: set[str] = set()
    task_descs: dict[str, str] = {}
    task_cmds: dict[str, str] = {}
    daemon_tasks: set[str] = set()
    timer_tasks: set[str] = set()
    cron_tasks: set[str] = set()
    cron_max_iters: dict[str, int] = {}
    finished_tasks: set[str] = set()
    known_subagents: set[str] = set()
    pending_subagents: set[str] = set()
    turn_has_list = False
    turn_starts_task = False
    turn_invokes_subagent = False
    last_snippet = ""
    last_planner_tools: list[str] = []
    last_run_cmds: list[str] = []

    try:
        with path.open("r", encoding="utf-8", errors="replace") as fh:
            for line in fh:
                line = line.strip()
                if not line:
                    continue
                try:
                    obj = json.loads(line)
                except json.JSONDecodeError:
                    continue
                obj_type = obj.get("type")
                if obj_type == "PLANNER_RESPONSE":
                    model = str(obj.get("model") or "").strip()
                    if model:
                        info["lastModel"] = sanitize_text(model, 64)
                    content = str(obj.get("content") or "").strip()
                    if content:
                        last_snippet = content
                    turn_has_list = False
                    turn_starts_task = False
                    turn_invokes_subagent = False
                    last_planner_tools = []
                    last_run_cmds = []
                    for tc in obj.get("tool_calls") or []:
                        if not isinstance(tc, dict):
                            continue
                        tc_name = str(tc.get("name") or "")
                        if tc_name:
                            last_planner_tools.append(tc_name)
                        args = tc.get("args") or {}
                        if not isinstance(args, dict):
                            continue
                        if tc_name == "run_command":
                            turn_starts_task = True
                            cmd_norm = _norm_cmd(args.get("CommandLine"))
                            if cmd_norm:
                                last_run_cmds.append(cmd_norm)
                            if _is_true_arg(args.get("IsDaemon")) and cmd_norm:
                                daemon_cmds.append(cmd_norm[:80])
                        elif tc_name == "schedule":
                            turn_starts_task = True
                            if _norm_cmd(args.get("CronExpression")):
                                p_norm = _norm_cmd(args.get("Prompt"))[:80]
                                if p_norm:
                                    if _is_true_arg(args.get("IsDaemon")):
                                        daemon_cron_prompts.append(p_norm)
                                    max_it = _parse_int_arg(args.get("MaxIterations"))
                                    if max_it is not None:
                                        cron_max_rules.append((p_norm, max_it))
                        elif tc_name == "manage_task":
                            action = str(args.get("Action") or "").strip().strip('"').lower()
                            if action == "kill":
                                tid = str(args.get("TaskId") or "").strip().strip('"')
                                if tid:
                                    finished_tasks.add(tid)
                            elif action == "list":
                                turn_has_list = True
                        elif tc_name == "invoke_subagent":
                            turn_invokes_subagent = True
                        elif tc_name == "manage_subagents":
                            action = str(args.get("Action") or "").strip().strip('"').lower()
                            if action == "kill_all":
                                pending_subagents.clear()
                            elif action == "kill":
                                raw_ids = args.get("ConversationIds")
                                ids: list[Any] = []
                                if isinstance(raw_ids, list):
                                    ids = raw_ids
                                elif isinstance(raw_ids, str):
                                    try:
                                        parsed = json.loads(raw_ids)
                                        if isinstance(parsed, list):
                                            ids = parsed
                                    except json.JSONDecodeError:
                                        ids = []
                                for item in ids:
                                    cid_kill = str(item or "").strip().strip('"')
                                    if cid_kill:
                                        pending_subagents.discard(cid_kill)
                        elif tc_name == "send_message":
                            recipient = str(args.get("Recipient") or "").strip().strip('"')
                            if recipient and recipient in known_subagents:
                                pending_subagents.add(recipient)
                elif obj_type == "GENERIC":
                    content = str(obj.get("content") or "")
                    status = str(obj.get("status") or "").strip().upper()
                    if turn_invokes_subagent:
                        m_sub = _SUBAGENT_CREATED_RE.search(content)
                        if m_sub:
                            scid = m_sub.group(1).strip()
                            if scid:
                                known_subagents.add(scid)
                                pending_subagents.add(scid)
                    if status == "RUNNING":
                        m_tid = _TASK_ID_RE.search(content)
                        if m_tid:
                            task_id = m_tid.group(1).strip()
                            if not task_id.startswith(task_prefix):
                                continue
                            m_desc = _TASK_DESC_RE.search(content)
                            desc_norm = " ".join(m_desc.group(1).split()) if m_desc else ""
                            task_descs[task_id] = desc_norm
                            if last_run_cmds:
                                task_cmds[task_id] = last_run_cmds[-1]
                            if desc_norm.startswith("Timer:"):
                                timer_tasks.add(task_id)
                                started_tasks.add(task_id)
                            elif desc_norm.startswith("Cron:"):
                                m_cp = _CRON_PROMPT_RE.match(desc_norm)
                                cp_norm = m_cp.group(1).strip() if m_cp else ""
                                if _matches_prefix(cp_norm, daemon_cron_prompts):
                                    daemon_tasks.add(task_id)
                                else:
                                    cron_tasks.add(task_id)
                                    started_tasks.add(task_id)
                                    max_it = _match_cron_max_iters(cp_norm, cron_max_rules)
                                    if max_it is not None:
                                        cron_max_iters[task_id] = max_it
                            elif _matches_prefix(desc_norm, daemon_cmds):
                                daemon_tasks.add(task_id)
                            else:
                                started_tasks.add(task_id)
                    elif turn_has_list and not turn_starts_task and status == "DONE":
                        if _NO_TASKS_RE.match(content):
                            finished_tasks.update(started_tasks)
                elif obj_type == "SYSTEM_MESSAGE":
                    content = str(obj.get("content") or "")
                    m_sender = _SENDER_RE.search(content)
                    if m_sender:
                        sender = m_sender.group(1).strip()
                        if sender in pending_subagents:
                            pending_subagents.discard(sender)
                        if sender in started_tasks:
                            if sender in timer_tasks:
                                finished_tasks.add(sender)
                                continue
                            m_body = _MSG_CONTENT_RE.search(content)
                            body = (m_body.group(1) if m_body else content).lstrip()
                            body_head = body[:160].lower()
                            if body_head.startswith(_NON_TERMINAL_CMD_PREFIX):
                                continue
                            if any(phrase in body_head for phrase in _TERMINAL_TASK_PHRASES):
                                finished_tasks.add(sender)
                            elif sender in cron_tasks and sender in cron_max_iters:
                                m_iter = _CRON_ITER_RE.search(body)
                                if m_iter and int(m_iter.group(1)) >= cron_max_iters[sender]:
                                    finished_tasks.add(sender)
    except OSError:
        return empty

    pending_ids = sorted(started_tasks - finished_tasks - daemon_tasks)
    details: list[dict[str, str]] = []
    for tid in pending_ids:
        desc = task_descs.get(tid, "")
        cmd = task_cmds.get(tid, "")
        kind = "task"
        if tid in timer_tasks:
            kind = "timer"
        elif tid in cron_tasks:
            kind = "cron"
        elif "chat_wait.py" in cmd or "chat_wait.py" in desc:
            kind = "night_queue" if " queue " in f" {cmd} " else "chat_wait"
        elif "expctl" in cmd or "expctl" in desc:
            kind = "expctl"
        target_id = ""
        if kind in ("chat_wait", "night_queue"):
            m_wait = _WAIT_ID_RE.search(cmd) or _WAIT_ID_RE.search(desc)
            if m_wait:
                target_id = m_wait.group(1)
        details.append(
            {
                "taskId": tid,
                "kind": kind,
                "desc": sanitize_text(desc, 80) or kind,
                "targetId": target_id,
            }
        )

    info["pendingTasks"] = pending_ids
    info["pendingTaskDetails"] = details
    info["pendingSubagents"] = sorted(pending_subagents)
    info["hasDaemonTasks"] = len(daemon_tasks) > 0
    info["lastSummary"] = sanitize_text(last_snippet, 120)
    info["lastToolNames"] = last_planner_tools
    info["waitingUser"] = "ask_question" in last_planner_tools
    cache[cid] = (key, info)
    return info


class AntigravityScanner:
    def __init__(self, agy_dir: Path | None = None, projects_dir: Path | None = None) -> None:
        self.agy_dir = agy_dir or (Path.home() / ".gemini" / "antigravity")
        self.db_path = self.agy_dir / "conversation_summaries.db"
        self.brain_dir = self.agy_dir / "brain"
        self.ann_dir = self.agy_dir / "annotations"
        self.projects_dir = projects_dir or (Path.home() / ".gemini" / "config" / "projects")
        self._transcript_cache: dict[str, tuple[tuple[int, int], dict[str, Any]]] = {}
        self._ann_cache: dict[str, tuple[int, dict[str, Any]]] = {}
        self._running_since: dict[str, int] = {}
        self._has_baseline: bool = False

    def scan(
        self,
        limit: int = 30,
        stale_seconds: int = 600,
        now_ms: int | None = None,
    ) -> list[dict[str, Any]]:
        if not self.db_path.is_file():
            return []
        now = int(now_ms if now_ms is not None else time.time() * 1000)
        projects = load_projects(self.projects_dir)

        uri = f"file:{urllib.parse.quote(str(self.db_path))}?mode=ro"
        rows: list[tuple[Any, ...]] = []
        active_rows: list[tuple[Any, ...]] = []
        parent_map: dict[str, str] = {}
        try:
            con = sqlite3.connect(uri, uri=True, timeout=3.0)
            try:
                cur = con.cursor()
                rows = cur.execute(
                    """
                    SELECT conversation_id, title, preview, step_count,
                           last_modified_time, status, project_id,
                           parent_conversation_id, not_fully_idle, killed,
                           last_user_input_time
                    FROM conversation_summaries
                    ORDER BY last_modified_time DESC
                    LIMIT ?
                    """,
                    (max(limit * 5, 200),),
                ).fetchall()
                # 补查活跃/未彻底空闲行，避免活跃子代理被 LIMIT 截断
                active_rows = cur.execute(
                    """
                    SELECT conversation_id, status, parent_conversation_id,
                           not_fully_idle, killed
                    FROM conversation_summaries
                    WHERE status = ? OR not_fully_idle != 0
                    """,
                    (_ACTIVE_RUN_STATUS,),
                ).fetchall()
                try:
                    for cid, pid in cur.execute("SELECT conversation_id, parent_id FROM conversation_parents").fetchall():
                        if cid and pid:
                            parent_map[str(cid)] = str(pid)
                except sqlite3.Error:
                    pass
            finally:
                con.close()
        except sqlite3.Error:
            return []

        title_by_id: dict[str, str] = {}
        child_state_map: dict[str, tuple[str, bool, bool]] = {}
        running_children_sets: dict[str, set[str]] = {}
        latest_child_mtime_by_parent: dict[str, int] = {}
        for row in rows:
            cid, title, preview, _steps, _mtime, status, _proj, parent_id, nfi, killed, _uinput = row
            cid_s = str(cid or "").strip()
            if not cid_s:
                continue
            ann = load_annotation(self.ann_dir, cid_s, self._ann_cache)
            display_title = sanitize_text(ann.get("title") or title or preview or "", 80)
            title_by_id[cid_s] = display_title
            nfi_b = bool(nfi)
            killed_b = bool(killed)
            child_state_map[cid_s] = (str(status or ""), nfi_b, killed_b)
            effective_parent = str(parent_id or parent_map.get(cid_s) or "").strip()
            if effective_parent:
                child_mtime_ms = parse_timestamp_ms(_mtime)
                if child_mtime_ms > latest_child_mtime_by_parent.get(effective_parent, 0):
                    latest_child_mtime_by_parent[effective_parent] = child_mtime_ms
            if effective_parent and not killed_b and (status == _ACTIVE_RUN_STATUS or nfi_b):
                running_children_sets.setdefault(effective_parent, set()).add(cid_s)
        for arow in active_rows:
            acid, astatus, aparent_id, anfi, akilled = arow
            acid_s = str(acid or "").strip()
            if not acid_s:
                continue
            anfi_b = bool(anfi)
            akilled_b = bool(akilled)
            child_state_map[acid_s] = (str(astatus or ""), anfi_b, akilled_b)
            effective_parent = str(aparent_id or parent_map.get(acid_s) or "").strip()
            if effective_parent and not akilled_b and (astatus == _ACTIVE_RUN_STATUS or anfi_b):
                running_children_sets.setdefault(effective_parent, set()).add(acid_s)

        results: list[dict[str, Any]] = []
        seen_running: dict[str, int] = {}
        for row in rows:
            cid, title, preview, step_count, last_mod, status, project_id, parent_id, not_fully_idle, killed, last_user_in = row
            cid_s = str(cid or "").strip()
            if not cid_s:
                continue
            effective_parent = str(parent_id or parent_map.get(cid_s) or "").strip()
            # 顶层控制台只展示交互主会话，避免子代理噪音淹没列表
            if effective_parent:
                continue
            ann = load_annotation(self.ann_dir, cid_s, self._ann_cache)
            if ann.get("archived"):
                continue

            updated_ms = parse_timestamp_ms(last_mod)
            started_ms = parse_timestamp_ms(last_user_in) or updated_ms
            is_running = (status == _ACTIVE_RUN_STATUS) and not killed
            is_recent = (now - updated_ms) <= 6 * 3600 * 1000 if updated_ms > 0 else False
            tinfo = inspect_transcript(self.brain_dir, cid_s, self._transcript_cache) if (is_running or is_recent or len(results) < limit) else {}

            pending_details = tinfo.get("pendingTaskDetails") or []
            pending_count = len(pending_details)
            last_activity_ms = max(
                updated_ms,
                started_ms,
                int(tinfo.get("mtimeMs") or 0),
                latest_child_mtime_by_parent.get(cid_s, 0),
            )
            raw_idle_sec = max(0, (now - last_activity_ms) // 1000) if last_activity_ms > 0 else 0
            parent_not_fully_idle = bool(not_fully_idle)
            active_sub_ids = set(running_children_sets.get(cid_s, set()))
            for scid in tinfo.get("pendingSubagents") or []:
                if scid in child_state_map:
                    c_status, c_nfi, c_killed = child_state_map[scid]
                    if c_killed:
                        continue
                    if c_status != _ACTIVE_RUN_STATUS and not c_nfi and not parent_not_fully_idle:
                        continue
                    active_sub_ids.add(scid)
                elif parent_not_fully_idle or raw_idle_sec < 60:
                    active_sub_ids.add(scid)
            sub_count = len(active_sub_ids)

            if is_running:
                if cid_s in self._running_since:
                    running_since = self._running_since[cid_s]
                elif self._has_baseline:
                    # 从非 running 态刚唤醒切入 running 时重置计时，避免把前置等待时长算进 stale
                    running_since = now
                else:
                    # 冷启动首扫保留已观测活动时间，确保单次 scan 仍能识别已卡死会话
                    running_since = last_activity_ms or now
                effective_activity_ms = max(last_activity_ms, running_since)
            else:
                running_since = 0
                effective_activity_ms = last_activity_ms
            stale_for_sec = max(0, (now - effective_activity_ms) // 1000) if effective_activity_ms > 0 else 0

            wait_obj: dict[str, Any] | None = None
            if killed:
                norm_state = "cancelled"
            elif is_running and (stale_seconds <= 0 or stale_for_sec < stale_seconds):
                norm_state = "running"
            elif is_running and pending_count == 0 and sub_count == 0:
                norm_state = "stale"
            elif pending_count > 0:
                # 优先展示 chat_wait / night_queue / expctl
                ranked = sorted(
                    pending_details,
                    key=lambda d: {"chat_wait": 0, "night_queue": 0, "expctl": 1, "task": 2, "timer": 3, "cron": 3}.get(d.get("kind", "task"), 9),
                )
                top = ranked[0]
                kind = str(top.get("kind") or "task")
                if kind in ("chat_wait", "night_queue"):
                    norm_state = "chat_wait"
                elif kind == "expctl":
                    norm_state = "waiting_exp"
                elif kind in ("timer", "cron"):
                    norm_state = "waiting_timer"
                else:
                    norm_state = "waiting_task"
                target_id = str(top.get("targetId") or "").strip()
                wait_obj = {"kind": kind, "label": sanitize_text(top.get("desc") or kind, 80)}
                if target_id:
                    wait_obj["targetId"] = target_id
                    t_title = title_by_id.get(target_id)
                    if t_title:
                        wait_obj["targetTitle"] = t_title
            elif sub_count > 0:
                norm_state = "waiting_subagent"
                wait_obj = {"kind": "subagent", "label": f"等待 {sub_count} 个子代理完成"}
            elif tinfo.get("waitingUser"):
                norm_state = "waiting_user"
            elif parent_not_fully_idle and not tinfo.get("hasDaemonTasks"):
                norm_state = "waiting_task"
                wait_obj = {"kind": "task", "label": "存在未完成的后台操作"}
            else:
                norm_state = "idle"

            if norm_state in ("running", "stale"):
                seen_running[cid_s] = running_since

            dur_sec = max(0, (now - started_ms) // 1000) if (started_ms > 0 and norm_state not in ("idle", "cancelled")) else (
                max(0, (updated_ms - started_ms) // 1000) if (started_ms > 0 and updated_ms >= started_ms) else 0
            )
            item: dict[str, Any] = {
                "id": cid_s,
                "title": sanitize_text(title_by_id.get(cid_s) or title or preview or f"会话 {cid_s[:8]}", 80),
                "projectName": projects.get(str(project_id or "").strip(), ""),
                "state": norm_state,
                "model": sanitize_text(tinfo.get("lastModel") or "", 64),
                "stepCount": int(step_count or 0),
                "startedAt": started_ms,
                "updatedAt": updated_ms,
                "durationSec": int(dur_sec),
                "pendingTaskCount": pending_count,
                "runningSubagentCount": sub_count,
                "wait": wait_obj,
                "lastSummary": sanitize_text(tinfo.get("lastSummary") or "", 120),
            }
            if norm_state == "stale":
                item["staleForSec"] = int(stale_for_sec)
            if norm_state in ("idle", "cancelled"):
                item["endedAt"] = updated_ms
            results.append(item)
            if len(results) >= limit:
                break

        self._running_since = seen_running
        self._has_baseline = True
        return results


def _load_reporter_config(config_path: Path | None) -> dict[str, Any]:
    cfg: dict[str, Any] = {
        "serverUrl": os.environ.get("RIMBOT_AGY_URL", "").strip(),
        "token": os.environ.get("RIMBOT_AGY_TOKEN", "").strip(),
        "workstationId": os.environ.get("RIMBOT_WORKSTATION_ID", "").strip(),
    }
    candidates = [config_path] if config_path else [Path.home() / ".gemini" / "config" / "agy-reporter.json"]
    for fp in candidates:
        if fp and fp.is_file():
            try:
                raw = json.loads(fp.read_text(encoding="utf-8"))
                if isinstance(raw, dict):
                    for k in ("serverUrl", "token", "workstationId"):
                        if raw.get(k) and not cfg.get(k):
                            cfg[k] = str(raw[k]).strip()
            except (OSError, json.JSONDecodeError):
                pass
    if not cfg["workstationId"]:
        cfg["workstationId"] = socket.gethostname() or "win-main"
    return cfg


def _format_log_line(msg: str, now_dt: datetime.datetime | None = None) -> str:
    dt = now_dt or datetime.datetime.now()
    return f"[{dt.strftime('%Y-%m-%d %H:%M:%S')}] [agy_reporter] {msg}"


def _log(stream: Any, msg: str) -> None:
    if stream is None:
        return
    stream.write(_format_log_line(msg) + "\n")
    stream.flush()


def _post_json(server_url: str, path: str, token: str, payload: dict[str, Any], timeout_sec: float = 15.0) -> dict[str, Any]:
    base = server_url.rstrip("/")
    url = f"{base}{path}"
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=data,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {token}",
        },
    )
    # 强制绕过系统 HTTP(S) 代理，直连 Tailscale 内网 HTTPS
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(req, timeout=timeout_sec) as resp:
        text = resp.read().decode("utf-8", errors="replace")
        return json.loads(text) if text.strip() else {}


def _resolve_cid(explicit: str) -> str:
    cid = (explicit or os.environ.get("ANTIGRAVITY_CONVERSATION_ID", "")).strip()
    if not cid:
        raise ValueError("缺少会话 ID：请传 --id 或在 Antigravity 会话内运行。")
    return cid


def cmd_scan(args: argparse.Namespace) -> int:
    scanner = AntigravityScanner()
    items = scanner.scan(limit=args.limit, stale_seconds=args.stale_seconds)
    print(json.dumps({"ok": True, "count": len(items), "sessions": items}, ensure_ascii=False, indent=2))
    return 0


def cmd_daemon(args: argparse.Namespace) -> int:
    cfg = _load_reporter_config(Path(args.config) if args.config else None)
    server_url = (args.server_url or cfg["serverUrl"]).strip()
    token = (args.token or cfg["token"]).strip()
    if not server_url or not token:
        print(json.dumps({"ok": False, "error": "缺少 serverUrl 或 token（可通过配置文件或环境变量提供）"}, ensure_ascii=False))
        return 2

    scanner = AntigravityScanner()
    interval = max(2, int(args.interval or 15))
    consecutive_failures = 0
    _log(sys.stdout, f"启动常驻上报（workstation={cfg['workstationId']}, interval={interval}s, limit={args.limit}）")
    while True:
        try:
            sessions = scanner.scan(limit=args.limit, stale_seconds=args.stale_seconds)
            resp = _post_json(
                server_url,
                "/aurabot/api/ext/agy-console/ingest/snapshot",
                token,
                {
                    "workstationId": cfg["workstationId"],
                    "sentAt": int(time.time() * 1000),
                    "sessions": sessions,
                },
            )
            if consecutive_failures > 0:
                _log(sys.stdout, f"上报已恢复（此前连续失败 {consecutive_failures} 次）")
                consecutive_failures = 0
            hint = int(resp.get("pollHintSec") or 15)
            interval = max(2, min(120, hint))
        except (urllib.error.URLError, urllib.error.HTTPError, TimeoutError, OSError, json.JSONDecodeError) as exc:
            consecutive_failures += 1
            _log(sys.stderr, f"上报失败（连续第 {consecutive_failures} 次）：{exc}")
            interval = min(60, max(5, interval))
        if args.once:
            return 0
        time.sleep(interval)


def cmd_watch(args: argparse.Namespace, action: str) -> int:
    cfg = _load_reporter_config(Path(args.config) if args.config else None)
    server_url = (args.server_url or cfg["serverUrl"]).strip()
    token = (args.token or cfg["token"]).strip()
    if not server_url or not token:
        print(json.dumps({"ok": False, "error": "缺少 serverUrl 或 token"}, ensure_ascii=False))
        return 2
    cid = _resolve_cid(args.id)
    payload: dict[str, Any] = {"action": action, "conversationId": cid}
    if action == "watch":
        payload["mode"] = args.mode
        if args.note:
            payload["note"] = sanitize_text(args.note, 120)
        scanner = AntigravityScanner()
        for s in scanner.scan(limit=50):
            if s.get("id") == cid:
                payload["session"] = s
                break
    resp = _post_json(server_url, "/aurabot/api/ext/agy-console/ingest/watch", token, payload)
    print(json.dumps(resp, ensure_ascii=False, indent=2))
    return 0


def cmd_notify(args: argparse.Namespace) -> int:
    cfg = _load_reporter_config(Path(args.config) if args.config else None)
    server_url = (args.server_url or cfg["serverUrl"]).strip()
    token = (args.token or cfg["token"]).strip()
    if not server_url or not token:
        print(json.dumps({"ok": False, "error": "缺少 serverUrl 或 token"}, ensure_ascii=False))
        return 2
    cid = (args.id or os.environ.get("ANTIGRAVITY_CONVERSATION_ID", "")).strip()
    event_id = (args.event_id or f"agy_cli_{cid[:8] or 'manual'}_{int(time.time())}").strip()
    payload: dict[str, Any] = {
        "eventId": event_id,
        "conversationId": cid,
        "title": sanitize_text(args.title, 80),
        "projectName": sanitize_text(args.project, 48),
        "eventType": args.status,
        "summary": sanitize_text(args.summary, 120),
    }
    if args.duration_sec is not None:
        payload["durationSec"] = max(0, int(args.duration_sec))
    resp = _post_json(server_url, "/aurabot/api/ext/agy-console/ingest/notify", token, payload)
    print(json.dumps(resp, ensure_ascii=False, indent=2))
    return 0


def main(argv: list[str] | None = None) -> int:
    _configure_stdio()
    parser = argparse.ArgumentParser(description="Antigravity local read-only session reporter")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_scan = sub.add_parser("scan", help="只读扫描本机会话并输出脱敏 JSON")
    p_scan.add_argument("--limit", type=int, default=20)
    p_scan.add_argument("--stale-seconds", type=int, default=600)

    p_daemon = sub.add_parser("daemon", help="常驻上报会话快照")
    p_daemon.add_argument("--config", default="")
    p_daemon.add_argument("--server-url", default="")
    p_daemon.add_argument("--token", default="")
    p_daemon.add_argument("--limit", type=int, default=30)
    p_daemon.add_argument("--stale-seconds", type=int, default=600)
    p_daemon.add_argument("--interval", type=int, default=15)
    p_daemon.add_argument("--once", action="store_true")

    p_watch = sub.add_parser("watch", help="显式开启对当前或指定会话的盯守")
    p_watch.add_argument("--id", default="")
    p_watch.add_argument("--mode", choices=["once", "persistent"], default="once")
    p_watch.add_argument("--note", default="")
    p_watch.add_argument("--config", default="")
    p_watch.add_argument("--server-url", default="")
    p_watch.add_argument("--token", default="")

    p_unwatch = sub.add_parser("unwatch", help="取消对当前或指定会话的盯守")
    p_unwatch.add_argument("--id", default="")
    p_unwatch.add_argument("--config", default="")
    p_unwatch.add_argument("--server-url", default="")
    p_unwatch.add_argument("--token", default="")

    p_notify = sub.add_parser("notify", help="显式直推一次完工或进度提醒")
    p_notify.add_argument("--id", default="")
    p_notify.add_argument("--event-id", default="")
    p_notify.add_argument("--title", default="")
    p_notify.add_argument("--project", default="")
    p_notify.add_argument("--status", choices=["completed", "waiting_user", "stale", "cancelled", "manual_notify"], default="completed")
    p_notify.add_argument("--summary", default="")
    p_notify.add_argument("--duration-sec", type=int, default=None)
    p_notify.add_argument("--config", default="")
    p_notify.add_argument("--server-url", default="")
    p_notify.add_argument("--token", default="")

    p_status = sub.add_parser("status", help="查看当前活跃与等待中会话（scan 别名）")
    p_status.add_argument("--limit", type=int, default=12)
    p_status.add_argument("--stale-seconds", type=int, default=600)

    args = parser.parse_args(argv)
    if args.cmd in ("scan", "status"):
        return cmd_scan(args)
    if args.cmd == "daemon":
        return cmd_daemon(args)
    if args.cmd == "watch":
        return cmd_watch(args, "watch")
    if args.cmd == "unwatch":
        return cmd_watch(args, "unwatch")
    if args.cmd == "notify":
        return cmd_notify(args)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
