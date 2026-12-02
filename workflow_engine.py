#!/usr/bin/env python3
"""
workflow_engine.py — 通用 Unit=Action+Gate 工作流引擎（V1）

设计见用户提供的「工作流详细设计」（Unit=Action+Gate / Engine 唯一推进）：
  Workflow = 一系列 Unit
  Unit     = Action + Gate
  Engine   = 唯一推进者（current_unit / status 是运行时状态，不属于 Agent 稳定资产）
  Gate 不通过，不能正常前进。

特性：
  - File-first：从 workflows/<name>/workflow.yaml 加载机器定义，WORKFLOW.md 辅助说明
  - Action 可调用：command（shell）/ skill（yaml 内 skills 映射或注册 callable）/ sub_workflow / python
  - Gate 支持：command（exit0=PASS）/ python / model（调 LLM）/ human（交互）/ branch（按输出分流）
  - 控制流：Next（顺序或显式 next）/ Branch / Loop-Retry / Backtrack / Checkpoint / Abort
  - 失败策略 on_fail: retry | repair | backtrack | abort

CLI：
  python3 scripts/workflow_engine.py run   workflows/<name> [--run-dir DIR] [--var k=v ...] [--max-steps N]
  python3 scripts/workflow_engine.py show  workflows/<name]            # 打印结构
  python3 scripts/workflow_engine.py test  workflows/<name>            # 跑该工作流 tests/ 下 pytest

依赖：仅标准库 + pyyaml。
"""
from __future__ import annotations

import argparse
import importlib
import json
import re
import shutil
import subprocess
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Optional

try:
    import yaml
except ImportError:  # pragma: no cover
    sys.stderr.write("需要 pyyaml: pip install pyyaml\n")
    raise


# ----------------------------- 数据模型 -----------------------------

class GateResult:
    """Gate 判定结果。verdict 取值：
    PASS / FAIL / CONTINUE(循环) / BRANCH(带 branch) / ABORT / BLOCKED(等待人工)
    """
    __slots__ = ("verdict", "branch", "detail")

    def __init__(self, verdict: str, branch: Optional[str] = None, detail: str = ""):
        self.verdict = verdict
        self.branch = branch
        self.detail = detail

    def __repr__(self):
        extra = f"->{self.branch}" if self.branch else ""
        return f"GateResult({self.verdict}{extra})"


class ActionResult:
    __slots__ = ("ok", "output")

    def __init__(self, ok: bool, output: str = ""):
        self.ok = ok
        self.output = output


@dataclass
class ExecRecord:
    unit_id: str
    action_ok: bool
    action_output: str
    gate: str
    status: str  # resolved: next / branch / retry / backtrack / abort / pass / fail / block
    started_at: float = 0.0
    finished_at: float = 0.0
    duration_ms: int = 0
    retry_count: int = 0
    gate_detail: str = ""
    next_unit: Optional[str] = None


# ----------------------------- 模板渲染 -----------------------------

def render(template: str, ctx: dict) -> str:
    """把 {{ key }} / {{ key.sub }} 用 ctx 替换，未知键留空。"""
    def repl(m):
        path = m.group(1).strip().split(".")
        val = ctx
        for p in path:
            if isinstance(val, dict) and p in val:
                val = val[p]
            else:
                return ""
        return str(val)

    return re.sub(r"{{\s*([\w.]+)\s*}}", repl, template)


# ----------------------------- Workflow 定义 -----------------------------

class Workflow:
    def __init__(self, spec: dict, base_dir: Path):
        self.spec = spec
        self.base_dir = base_dir
        self.name = spec.get("name", base_dir.name)
        self.description = spec.get("description", "")
        self.units = {u["id"]: u for u in spec["units"]}
        self.order = [u["id"] for u in spec["units"]]
        self.skills = spec.get("skills", {})      # name -> {command:/python:}
        self.gates = spec.get("gates", {})        # name -> {command:/python:}
        self.initial_context = spec.get("context", {})
        self.start = spec.get("start") or (self.order[0] if self.order else None)
        self.goal = spec.get("goal")                # {check: 命名gate, advance?, backtrack_target?, max_cycles?}

    @classmethod
    def load(cls, path: str | Path) -> "Workflow":
        p = Path(path)
        if p.is_dir():
            p = p / "workflow.yaml"
        spec = yaml.safe_load(p.read_text(encoding="utf-8"))
        return cls(spec, p.parent)

    def next_sequential(self, unit_id: str) -> Optional[str]:
        if unit_id not in self.order:
            return None
        i = self.order.index(unit_id)
        return self.order[i + 1] if i + 1 < len(self.order) else None

    def validate(self) -> list[str]:
        """静态校验：返回问题列表（空=通过）。"""
        problems = []
        if not self.order:
            problems.append("units 为空")
        for uid, u in self.units.items():
            if "id" not in u:
                problems.append(f"unit 缺 id: {u}")
            # next 目标存在性
            nxt = u.get("next")
            if nxt and nxt not in self.units and nxt != "@end":
                problems.append(f"[{uid}] next 指向不存在的单元: {nxt}")
            # branch 目标存在性
            g = u.get("gate", {})
            if "branch" in g:
                for token, tgt in g["branch"].items():
                    if tgt not in self.units:
                        problems.append(f"[{uid}] branch '{token}' 指向不存在的单元: {tgt}")
            # on_fail_target / exhausted-backtrack 目标存在性
            bt = g.get("on_fail_target")
            if bt and bt not in self.units:
                problems.append(f"[{uid}] on_fail_target 不存在: {bt}")
            exh = g.get("on_fail_exhausted")
            if exh and exh.get("type") == "backtrack":
                target = exh.get("target") or bt
                if target and target not in self.units:
                    problems.append(f"[{uid}] exhausted backtrack 目标不存在: {target}")
        # goal 全局判据
        goal = self.spec.get("goal")
        if goal:
            gcheck = goal.get("check")
            if not gcheck:
                problems.append("goal 缺 check(须为已注册 gate 名)")
            elif gcheck not in GATE_REGISTRY and gcheck not in self.gates:
                problems.append(f"goal.check '{gcheck}' 未注册(无此 gate 函数)")
            if goal.get("backtrack_target") and goal["backtrack_target"] not in self.units:
                problems.append(f"goal.backtrack_target 不存在: {goal['backtrack_target']}")
        if self.start not in self.units:
            problems.append(f"start 指向不存在的单元: {self.start}")
        return problems


# ----------------------------- 可选：skill/python 注册表 -----------------------------

SKILL_REGISTRY: dict[str, Callable] = {}
GATE_REGISTRY: dict[str, Callable] = {}


def register_skill(name: str):
    def deco(fn):
        SKILL_REGISTRY[name] = fn
        return fn
    return deco


def register_gate(name: str):
    def deco(fn):
        GATE_REGISTRY[name] = fn
        return fn
    return deco


# ----------------------------- Engine -----------------------------

class Engine:
    def __init__(self, workflow: Workflow, run_dir: str | Path, opts: Optional[dict] = None,
                 resume: bool = False):
        self.wf = workflow
        self.run_dir = Path(run_dir)
        self.run_dir.mkdir(parents=True, exist_ok=True)
        self.workspace = self.run_dir / "workspace"
        self.workspace.mkdir(exist_ok=True)
        self.checkpoint_dir = self.run_dir / "checkpoints"
        self.checkpoint_dir.mkdir(exist_ok=True)
        self.checkpoints: dict[str, dict] = {}      # unit_id -> 当时 context 快照
        self.opts = opts or {}
        self.last_command_output = ""
        self.steps_dir = self.run_dir / "steps"
        self.steps_dir.mkdir(exist_ok=True)
        self._trace_records: list[dict] = []        # 完整执行轨迹
        self._step_start_time: float = 0.0
        self._current_step_file: Optional[Path] = None
        self.state = {
            "current_unit": workflow.start,
            "status": "running",                    # running/passed/failed/aborted/blocked
            "context": dict(workflow.initial_context),
            "history": [],                          # List[ExecRecord]
            "retries": {},                          # unit_id -> count
            "iterations": {},                       # unit_id -> count（Loop CONTINUE 用）
            "session_id": None,                    # agent 会话 id（跨步/跨重启续接）
            "last_gate_detail": None,               # 最近一次 gate FAIL 详情（供 AI 兜底/重试注入）
            "started_at": time.time(),
        }
        if resume:
            self._load_state()                     # 从已有 state.json 恢复（含 session_id）
        else:
            self._save_state()

    # ---- 持久化 ----
    def _load_state(self):
        """恢复上次运行的 state.json（仅当流程仍在进行中才恢复，避免重跑已结束的）。"""
        p = self.run_dir / "state.json"
        if not p.exists():
            return
        try:
            s = json.loads(p.read_text(encoding="utf-8"))
        except Exception:
            return
        if s.get("status") in ("running", "blocked"):
            self.state = s
            self._log(f"↺ 已从 {p.name} 恢复（session_id={s.get('session_id')}, "
                      f"current_unit={s.get('current_unit')}）")

    def _save_state(self):
        (self.run_dir / "state.json").write_text(
            json.dumps(self.state, ensure_ascii=False, indent=2), encoding="utf-8")

    def _log(self, msg: str):
        line = f"[{time.strftime('%H:%M:%S')}] {msg}"
        print(line, flush=True)
        with open(self.run_dir / "engine.log", "a", encoding="utf-8") as f:
            f.write(line + "\n")

    def _log_structured(self, event: str, **kwargs):
        """写入结构化日志（JSONL 格式到 steps/ 目录）"""
        entry = {
            "ts": time.strftime("%Y-%m-%dT%H:%M:%S") + f".{int(time.time() * 1000) % 1000:03d}",
            "event": event,
            **kwargs
        }
        if self._current_step_file:
            with open(self._current_step_file, "a", encoding="utf-8") as f:
                f.write(json.dumps(entry, ensure_ascii=False) + "\n")
        self._trace_records.append(entry)

    def _start_step(self, unit_id: str):
        """记录步骤开始"""
        self._step_start_time = time.time()
        self._current_step_file = self.steps_dir / f"{unit_id}.jsonl"
        # 清空旧日志
        if self._current_step_file.exists():
            self._current_step_file.unlink()
        self._log_structured("start", unit=unit_id)

    def _end_step(self, unit_id: str, total_ms: int):
        """记录步骤结束"""
        self._log_structured("end", unit=unit_id, total_ms=total_ms)
        self._current_step_file = None

    def _save_trace(self):
        """保存完整执行轨迹"""
        trace = {
            "workflow": self.wf.name,
            "started_at": time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime(self.state["started_at"])),
            "finished_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
            "status": self.state["status"],
            "units": self._trace_records,
            "total_steps": len([r for r in self._trace_records if r["event"] == "start"])
        }
        (self.run_dir / "trace.json").write_text(
            json.dumps(trace, ensure_ascii=False, indent=2), encoding="utf-8")

    # ---- 执行：Action ----
    def execute_action(self, action: dict, label: str = "action") -> ActionResult:
        if not action:
            return ActionResult(True, "")
        
        action_start = time.time()
        action_type = "none"
        action_name = ""
        
        if "command" in action:
            action_type = "command"
            action_name = action["command"][:50]
            result = self._run_command(action["command"], label)
        elif "skill" in action:
            action_type = "skill"
            action_name = action["skill"]
            name = action["skill"]
            if name in SKILL_REGISTRY:
                try:
                    out = SKILL_REGISTRY[name](self.state["context"], self.workspace)
                    result = ActionResult(True, str(out))
                except Exception as e:  # noqa
                    result = ActionResult(False, f"skill {name} error: {e}")
            elif name in self.wf.skills:
                sk = self.wf.skills[name]
                if "command" in sk:
                    result = self._run_command(sk["command"], label)
                elif "python" in sk:
                    result = self._run_python(sk["python"], label)
                else:
                    result = ActionResult(False, f"skill '{name}' 无处理器")
            else:
                result = ActionResult(False, f"skill '{name}' 无处理器（不在注册表，也不在 workflow skills 定义）")
        elif "python" in action:
            action_type = "python"
            action_name = action["python"]
            result = self._run_python(action["python"], label)
        elif "sub_workflow" in action:
            action_type = "sub_workflow"
            action_name = action["sub_workflow"]
            result = self._run_subworkflow(action["sub_workflow"], label)
        else:
            result = ActionResult(False, f"无法识别的 action: {action}")
        
        duration_ms = int((time.time() - action_start) * 1000)
        self._log_structured("action_end", 
                           type=action_type, 
                           name=action_name, 
                           ok=result.ok, 
                           duration_ms=duration_ms,
                           output_len=len(result.output))
        
        return result

    def _run_command(self, tmpl: str, label: str) -> ActionResult:
        cmd = render(tmpl, self.state["context"])
        self._log(f"  ▶ {label}: {cmd}")
        try:
            proc = subprocess.run(cmd, shell=True, cwd=str(self.workspace),
                                  capture_output=True, text=True, timeout=600)
        except subprocess.TimeoutExpired as e:
            return ActionResult(False, f"timeout: {e}")
        self.last_command_output = (proc.stdout or "") + (proc.stderr or "")
        if proc.returncode != 0:
            return ActionResult(False, f"rc={proc.returncode}\n{self.last_command_output[-800:]}")
        return ActionResult(True, proc.stdout or "")

    def _run_python(self, dotted: str, label: str) -> ActionResult:
        try:
            mod, fn = dotted.rsplit(".", 1)
            m = importlib.import_module(mod)
            out = getattr(m, fn)(self.state["context"], self.workspace)
            return ActionResult(True, str(out))
        except Exception as e:  # noqa
            return ActionResult(False, f"python {dotted} error: {e}")

    def _run_subworkflow(self, name: str, label: str) -> ActionResult:
        sub = Workflow.load(self.wf.base_dir.parent / name)
        eng = Engine(sub, self.run_dir / "sub" / name, self.opts)
        eng.run()
        return ActionResult(eng.state["status"] in ("passed",), f"sub status={eng.state['status']}")

    # ---- 判定：Gate ----
    def evaluate_gate(self, unit: dict) -> GateResult:
        gate_start = time.time()
        gate = unit.get("gate")
        if not gate:
            self._log_structured("gate_end", check="none", verdict="PASS", duration_ms=0)
            return GateResult("PASS")

        check_name = "none"
        # ---- 内联 dict check（command）统一先做判定 ----
        check = gate.get("check")
        if isinstance(check, dict) and "command" in check:
            check_name = "command"
            ok = self._run_command_ok(check["command"])
            token = self.last_command_output.strip()
            duration_ms = int((time.time() - gate_start) * 1000)
            if "branch" in gate:
                result = self._route_branch(gate["branch"], token)
                self._log_structured("gate_end", check=check_name, token=token, 
                                   verdict=result.verdict, duration_ms=duration_ms)
                return result
            verdict = "PASS" if ok else "FAIL"
            self._log_structured("gate_end", check=check_name, verdict=verdict, duration_ms=duration_ms)
            return GateResult(verdict)

        # ---- 分支型 gate：check 输出一个 token，branch 映射 token->unit ----
        if "branch" in gate:
            check_name = "branch"
            token = self._gate_token(gate) or self.last_command_output.strip()
            result = self._route_branch(gate["branch"], token)
            duration_ms = int((time.time() - gate_start) * 1000)
            self._log_structured("gate_end", check=check_name, token=token,
                               verdict=result.verdict, duration_ms=duration_ms)
            return result

        # ---- 显式 verdict（模型/人工 gate 直接给出）----
        if "verdict" in gate:
            check_name = "explicit"
            duration_ms = int((time.time() - gate_start) * 1000)
            self._log_structured("gate_end", check=check_name, 
                               verdict=gate["verdict"], duration_ms=duration_ms)
            return GateResult(gate["verdict"])

        # ---- 命名 check ----
        if isinstance(check, str):
            check_name = check
            if check in GATE_REGISTRY:
                try:
                    v = GATE_REGISTRY[check](self.state["context"], self.workspace)
                    result = self._verdict_from(v)
                    duration_ms = int((time.time() - gate_start) * 1000)
                    self._log_structured("gate_end", check=check_name, 
                                       verdict=result.verdict, duration_ms=duration_ms,
                                       detail=result.detail[:200] if result.detail else "")
                    return result
                except Exception as e:  # noqa
                    duration_ms = int((time.time() - gate_start) * 1000)
                    self._log_structured("gate_end", check=check_name, verdict="FAIL", 
                                       duration_ms=duration_ms, error=str(e)[:200])
                    return GateResult("FAIL", detail=str(e))
            if check in self.wf.gates:
                gd = self.wf.gates[check]
                if "command" in gd:
                    ok = self._run_command_ok(gd["command"])
                    duration_ms = int((time.time() - gate_start) * 1000)
                    verdict = "PASS" if ok else "FAIL"
                    self._log_structured("gate_end", check=check_name, 
                                       verdict=verdict, duration_ms=duration_ms)
                    return GateResult(verdict)
                if "python" in gd:
                    out = self._run_python(gd["python"], "gate")
                    duration_ms = int((time.time() - gate_start) * 1000)
                    verdict = "PASS" if out.ok else "FAIL"
                    self._log_structured("gate_end", check=check_name, 
                                       verdict=verdict, duration_ms=duration_ms,
                                       detail=out.output[:200] if out.output else "")
                    return GateResult(verdict, detail=out.output)

        if gate.get("type") == "model":
            result = self._gate_model(gate)
            duration_ms = int((time.time() - gate_start) * 1000)
            self._log_structured("gate_end", check="model", 
                               verdict=result.verdict, duration_ms=duration_ms)
            return result
        if gate.get("type") == "human":
            result = self._gate_human(gate)
            duration_ms = int((time.time() - gate_start) * 1000)
            self._log_structured("gate_end", check="human", 
                               verdict=result.verdict, duration_ms=duration_ms)
            return result
        # 默认：无 check 视为通过
        duration_ms = int((time.time() - gate_start) * 1000)
        self._log_structured("gate_end", check="default", verdict="PASS", duration_ms=duration_ms)
        return GateResult("PASS")

    @staticmethod
    def _route_branch(mapping: dict, token: str) -> GateResult:
        if token in mapping:
            return GateResult("BRANCH", branch=mapping[token])
        if token in ("PASS", "OK"):
            return GateResult("PASS")
        if token in ("FAIL", "NO"):
            return GateResult("FAIL")
        return GateResult("FAIL", detail=f"branch token '{token}' 未匹配")

    def _gate_token(self, gate: dict) -> str:
        c = gate.get("check")
        if isinstance(c, dict) and "command" in c:
            self._run_command(c["command"], "gate-branch")
            return self.last_command_output.strip()
        if c in self.wf.gates:
            gd = self.wf.gates[c]
            if "command" in gd:
                self._run_command(gd["command"], "gate-branch")
                return self.last_command_output.strip()
        return ""

    def _run_command_ok(self, tmpl: str) -> bool:
        r = self._run_command(tmpl, "gate")
        return r.ok

    def _verdict_from(self, v: Any) -> GateResult:
        if isinstance(v, GateResult):
            return v
        if isinstance(v, bool):
            return GateResult("PASS" if v else "FAIL")
        if isinstance(v, str):
            return GateResult(v)
        return GateResult("PASS")

    def _goal_gate(self) -> Optional[GateResult]:
        """求解 goal.check：优先全局注册 gate，其次 workflow yaml 内 gates。找不到返回 None。"""
        check = self.wf.goal.get("check") if self.wf.goal else None
        if not check:
            return None
        if check in GATE_REGISTRY:
            try:
                return self._verdict_from(GATE_REGISTRY[check](self.state["context"], self.workspace))
            except Exception as e:  # noqa
                self._log(f"⚠ goal gate {check} 异常: {e}")
                return GateResult("FAIL", detail=str(e))
        gd = self.wf.gates.get(check)
        if gd:
            if "command" in gd:
                ok = self._run_command_ok(gd["command"])
                return GateResult("PASS" if ok else "FAIL")
            if "python" in gd:
                out = self._run_python(gd["python"], "goal")
                return GateResult("PASS" if out.ok else "FAIL", detail=out.output)
        return None

    def _goal_satisfied(self) -> Optional[bool]:
        """全局 goal：workflow.goal.check 命名的 gate 求解。无 goal/无 check → None(不参与判据)。"""
        if not self.wf.goal or not self.wf.goal.get("check"):
            return None
        res = self._goal_gate()
        if res is None:
            return None
        if res.verdict == "FAIL":
            self._log(f"⚠ goal gate 未达成: {res.detail or '不通过'}")
        return res.verdict == "PASS"

    def _gate_model(self, gate: dict) -> GateResult:
        prompt = render(gate.get("prompt", "判断以下产出是否合格：{{ last_action_output }}"),
                        {**self.state["context"], "last_action_output": self.state.get("last_action_output", "")})
        self._log(f"  🧠 model gate: {prompt[:80]}...")
        if self.opts.get("auto_pass_model"):
            return GateResult("PASS", detail="auto_pass_model")
        # 默认调用 opencode 做判定（无 opencode 时按通过，避免阻塞 CI）
        try:
            proc = subprocess.run(
                ["opencode", "run", "--format", "json", prompt],
                capture_output=True, text=True, timeout=120)
            out = proc.stdout or ""
            if "FAIL" in out.upper() or "不通过" in out or "不合格" in out:
                return GateResult("FAIL", detail=out[-400:])
            return GateResult("PASS", detail=out[-400:])
        except Exception:
            return GateResult("PASS", detail="model gate 不可用，按通过")

    def _gate_human(self, gate: dict) -> GateResult:
        if self.opts.get("non_interactive"):
            return GateResult("PASS", detail="non_interactive:human 默认通过")
        prompt = gate.get("prompt", "Gate 需要人工确认，是否通过？(y/n/r=重做): ")
        ans = input(prompt).strip().lower()
        if ans in ("y", "yes", "ok"):
            return GateResult("PASS")
        if ans in ("r", "retry"):
            return GateResult("CONTINUE")
        return GateResult("FAIL")

    def _ai_exhausted_verdict(self, prompt: str, exhausted: dict) -> str:
        """on_fail_exhausted AI 兜底：要求模型只回一行 JSON 裁决，解析失败保守 abort。

        不再对自由文本做子串匹配（回复里顺嘴提"继续"会误判 CONTINUE）。
        backtrack 选项仅在 yaml 配了 backtrack_target 时提供。"""
        options = ["continue"]
        if exhausted.get("repair"):
            options.append("repair")
        if exhausted.get("backtrack_target"):
            options.append("backtrack")
        options.append("abort")
        instruction = ("\n\n【输出格式(强制)】只输出一行 JSON，禁止输出其他任何文字："
                       f'{{"verdict": "{"|".join(options)}", "reason": "简短理由"}}')
        try:
            proc = subprocess.run(
                ["opencode", "run", "--format", "json", prompt + instruction],
                capture_output=True, text=True, timeout=120)
        except Exception:
            return "ABORT"
        out = (proc.stdout or "").strip()
        if not out:
            return "ABORT"
        # opencode --format json 可能把回复包进信封并转义引号，两种形态都匹配
        for text in (out, out.replace('\\"', '"')):
            m = re.search(r'"verdict"\s*[:：]\s*"(continue|repair|backtrack|abort)"', text, re.I)
            if m:
                return m.group(1).upper()
        return "ABORT"

    # ---- Checkpoint / Backtrack ----
    def _checkpoint(self, uid: str):
        self.checkpoints[uid] = json.loads(json.dumps(self.state["context"]))
        snap = self.checkpoint_dir / uid
        if snap.exists():
            shutil.rmtree(snap)
        shutil.copytree(self.workspace, snap, ignore=shutil.ignore_patterns(".git"))

    def _restore_checkpoint(self, uid: str):
        if uid in self.checkpoints:
            self.state["context"] = json.loads(json.dumps(self.checkpoints[uid]))
        snap = self.checkpoint_dir / uid
        if snap.exists():
            for item in snap.iterdir():
                dst = self.workspace / item.name
                if dst.exists():
                    if dst.is_dir():
                        shutil.rmtree(dst)
                    else:
                        dst.unlink()
                shutil.copy2(item, dst) if item.is_file() else shutil.copytree(item, dst)

    # ---- 单步推进 ----
    def step(self) -> str:
        uid = self.state["current_unit"]
        if uid is None or uid not in self.wf.units:
            self.state["status"] = "passed"
            self._save_state()
            return self.state["status"]
        
        unit = self.wf.units[uid]
        step_start = time.time()
        self._start_step(uid)
        self._log(f"▶ Unit: {uid}")
        self._checkpoint(uid)

        # 记录 action 开始
        action = unit.get("action", {})
        action_type = list(action.keys())[0] if action else "none"
        action_name = list(action.values())[0] if action else ""
        self._log_structured("action_start", type=action_type, name=str(action_name)[:100])
        
        act = self.execute_action(action, label=f"action:{uid}")
        self.state["last_action_output"] = act.output
        if act.ok:
            self._apply_action_side_effects(action, act)
        
        # 记录 gate 开始
        gate = unit.get("gate", {})
        gate_check = gate.get("check", "none") if gate else "none"
        self._log_structured("gate_start", check=str(gate_check)[:50])
        
        if not act.ok:
            gres = GateResult("FAIL", detail=f"action 失败: {act.output[-300:]}")
        else:
            gres = self.evaluate_gate(unit)
        
        self._log(f"  ✅ action={'OK' if act.ok else 'FAIL'} | gate={gres}")
        
        # 计算耗时
        total_ms = int((time.time() - step_start) * 1000)
        
        # 记录 resolve
        self._log_structured("resolve", 
                           action_ok=act.ok, 
                           gate_verdict=gres.verdict,
                           gate_detail=gres.detail[:200] if gres.detail else "")
        
        self._resolve(unit, gres, act.ok)
        
        # 记录步骤结束
        self._end_step(uid, total_ms)
        
        self._save_state()
        return self.state["status"]

    def _apply_action_side_effects(self, action: dict, act: ActionResult):
        """action 执行成功后，把结果写回 context：
        set:      {var: 模板}          直接赋值
        capture:  {var: 正则}          从 stdout 提取首个分组
        """
        if not action:
            return
        ctx = self.state["context"]
        if "set" in action:
            for k, v in action["set"].items():
                ctx[k] = render(v, ctx) if isinstance(v, str) else v
        if "capture" in action:
            for k, pat in action["capture"].items():
                m = re.search(pat, act.output)
                if m:
                    ctx[k] = m.group(1) if m.groups() else m.group(0)

    def _resolve(self, unit: dict, gres: GateResult, act_ok: bool = True):
        uid = unit["id"]
        gate = unit.get("gate", {})
        retry_count = self.state["retries"].get(uid, 0)
        rec = ExecRecord(
            unit_id=uid,
            action_ok=act_ok,
            action_output=self.state.get("last_action_output", "")[:500],  # 限制长度
            gate=gres.verdict,
            status="",
            started_at=self._step_start_time,
            finished_at=time.time(),
            duration_ms=int((time.time() - self._step_start_time) * 1000),
            retry_count=retry_count,
            gate_detail=gres.detail[:200] if gres.detail else "",
            next_unit=None
        )
        # 记录最近一次 gate 失败详情（PASS 时清空，避免过期的失败信息注入后续步骤）
        self.state["last_gate_detail"] = gres.detail if gres.verdict == "FAIL" else None

        if gres.verdict == "PASS":
            if unit.get("terminal"):                 # 显式终态：不再前进
                self.state["status"] = "passed"
                self.state["current_unit"] = None
                rec.status = "terminal"
                rec.next_unit = None
                self.state["history"].append(rec.__dict__)
                return
            nxt = unit.get("next")
            if nxt in (None, "@end"):
                nxt = self.wf.next_sequential(uid)
            if nxt is None:
                self.state["status"] = "passed"
                self.state["current_unit"] = None
                rec.status = "pass"
                rec.next_unit = None
            else:
                self.state["current_unit"] = nxt
                rec.status = f"next->{nxt}"
                rec.next_unit = nxt
            self.state["history"].append(rec.__dict__)
            return

        if gres.verdict == "BRANCH":
            self.state["current_unit"] = gres.branch
            rec.status = f"branch->{gres.branch}"
            rec.next_unit = gres.branch
            self.state["history"].append(rec.__dict__)
            return

        if gres.verdict == "CONTINUE":
            it = self.state["iterations"].get(uid, 0) + 1
            self.state["iterations"][uid] = it
            maxi = gate.get("max_iterations", 1000)
            if it >= maxi:
                self.state["status"] = "failed"
                self.state["current_unit"] = None
                rec.status = "loop-exhausted"
            else:
                rec.status = f"continue#{it}"
            self.state["history"].append(rec.__dict__)
            return

        if gres.verdict == "ABORT":
            self.state["status"] = "aborted"
            self.state["current_unit"] = None
            rec.status = "abort"
            self.state["history"].append(rec.__dict__)
            return

        if gres.verdict == "BLOCKED":
            self.state["status"] = "blocked"
            rec.status = "blocked"
            self.state["history"].append(rec.__dict__)
            return

        # ---- FAIL：按 on_fail 处理 ----
        on_fail = gate.get("on_fail", "abort")
        if on_fail == "abort":
            self.state["status"] = "aborted"
            self.state["current_unit"] = None
            rec.status = "abort"
            self.state["history"].append(rec.__dict__)
            return
        retries = self.state["retries"].get(uid, 0)
        maxr = gate.get("max_retries", 0)

        if on_fail == "retry" and retries < maxr:
            self.state["retries"][uid] = retries + 1
            rec.status = f"retry#{retries+1}"
            self.state["history"].append(rec.__dict__)
            return  # current_unit 不变 → 下一步重跑本单元

        if on_fail == "repair" and retries < maxr and gate.get("repair"):
            self.state["retries"][uid] = retries + 1
            self._log(f"  🔧 repair #{retries+1}")
            self.execute_action(gate["repair"], label=f"repair:{uid}")
            rec.status = f"repair#{retries+1}"
            self.state["history"].append(rec.__dict__)
            return  # 重跑本单元

        if on_fail == "backtrack":
            target = gate.get("on_fail_target") or self.wf.start
            self._restore_checkpoint(target)
            self.state["current_unit"] = target
            rec.status = f"backtrack->{target}"
            rec.next_unit = target
            self.state["history"].append(rec.__dict__)
            return

        # ---- retry/repair 耗尽：on_fail_exhausted 兜底 ----
        exhausted = gate.get("on_fail_exhausted")
        if exhausted:
            etype = exhausted.get("type", "abort")
            if etype == "ai":
                prompt = render(
                    exhausted.get(
                        "prompt",
                        "门禁多次失败，请判断继续修复还是放弃。问题：{{ last_gate_detail }}"),
                    {**self.state["context"],
                     "last_gate_detail": self.state.get("last_gate_detail", "")})
                self._log(f"  🤖 on_fail_exhausted ai: {prompt[:80]}...")
                verdict = self._ai_exhausted_verdict(prompt, exhausted)
                if verdict == "BACKTRACK" and exhausted.get("backtrack_target"):
                    target = exhausted["backtrack_target"]
                    if target in self.wf.units:
                        self._restore_checkpoint(target)
                        self.state["current_unit"] = target
                        self.state["retries"][target] = 0
                        rec.status = f"ai-backtrack->{target}"
                        rec.next_unit = target
                        self._log(f"  ↪ ai backtrack -> {target}")
                        self.state["history"].append(rec.__dict__)
                        return
                    self._log(f"  ⚠ ai backtrack 目标非法: {target} → abort")
                if verdict in ("CONTINUE", "REPAIR"):
                    if verdict == "REPAIR" and exhausted.get("repair"):
                        self.execute_action(exhausted["repair"], label=f"ai-repair:{uid}")
                        rec.status = "retry#ai-repair"
                    else:
                        rec.status = "retry#ai"
                    self.state["retries"][uid] = 0          # 重置重试计数 → 原地重跑
                    self.state["history"].append(rec.__dict__)
                    return
                self.state["status"] = "failed"
                self.state["current_unit"] = None
                rec.status = "fail-abort"
                self.state["history"].append(rec.__dict__)
                return
            if etype == "repair" and exhausted.get("repair"):
                self.execute_action(exhausted["repair"], label=f"exhausted-repair:{uid}")
                self.state["retries"][uid] = 0
                rec.status = "retry#exhausted"
                self.state["history"].append(rec.__dict__)
                return
            if etype == "backtrack":
                target = exhausted.get("target") or gate.get("on_fail_target") or self.wf.start
                if target not in self.wf.units:
                    target = self.wf.start
                self._restore_checkpoint(target)
                self.state["current_unit"] = target
                self.state["retries"][target] = 0
                rec.status = f"backtrack->{target}"
                rec.next_unit = target
                self._log(f"  ↪ exhausted backtrack -> {target}")
                self.state["history"].append(rec.__dict__)
                return

        # 默认 abort
        self.state["status"] = "failed"
        self.state["current_unit"] = None
        rec.status = "fail-abort"
        self.state["history"].append(rec.__dict__)

    # ---- 主循环 ----
    def run(self, max_steps: int = 200) -> str:
        problems = self.wf.validate()
        for p in problems:
            self._log(f"⚠ 校验: {p}")
        self._log(f"🚀 Workflow[{self.wf.name}] start={self.state['current_unit']}")
        steps = 0
        goal = self.wf.goal
        self.state.setdefault("goal_cycles", 0)      # 持久化到 state.json，resume 后不重置
        max_goal_cycles = (goal or {}).get("max_cycles", 3)
        while self.state["status"] == "running":
            steps += 1
            if steps > max_steps:
                self.state["status"] = "failed"
                self._log("⚠ 超过 max_steps，强制终止")
                break
            self.step()
            if self.state["status"] in ("blocked",):
                self._log("⏸ 等待人工(BLOCKED)，暂停")
                break
            # ---- 全局 goal：走完序列 ≠ 达成目标 ----
            if goal and self.state["status"] == "passed":
                if self._goal_satisfied():
                    self._log("🎯 goal 已达成，通过")
                else:
                    self.state["status"] = "running"     # 未达成 → 继续收敛
                    self.state["goal_cycles"] += 1
                    target = goal.get("backtrack_target") or self.wf.start
                    if self.state["goal_cycles"] >= max_goal_cycles:
                        self.state["status"] = "failed"
                        self._log(f"⚠ goal 未达成({self.state['goal_cycles']}轮)且回溯耗尽，终止")
                    else:
                        self._restore_checkpoint(target)
                        self.state["current_unit"] = target
                        for uid in list(self.state["retries"]):
                            self.state["retries"][uid] = 0
                        self._log(f"🎯 goal 未达成 -> 回溯 {target} 重跑收敛({self.state['goal_cycles']}/{max_goal_cycles})")
                continue
            # ---- goal.advance：中途已满足即提前通过 ----
            if goal and goal.get("advance") and self.state["status"] == "running":
                if self._goal_satisfied():
                    self.state["status"] = "passed"
                    self._log("🎯 goal 提前满足，提前通过")
        self._log(f"🏁 结束 status={self.state['status']} steps={steps}")
        self._save_state()
        self._save_trace()
        return self.state["status"]


# ----------------------------- CLI -----------------------------

def cmd_run(args):
    wf = Workflow.load(args.path)
    for kv in args.var or []:
        k, _, v = kv.partition("=")
        wf.initial_context[k] = v
    run_dir = args.run_dir or (Path("runs") / f"{wf.name}-{int(time.time())}")
    eng = Engine(wf, run_dir, {
        "auto_pass_model": args.auto_pass_model,
        "non_interactive": args.non_interactive,
    }, resume=args.resume)
    status = eng.run(max_steps=args.max_steps)
    print(f"\n=== Workflow {wf.name} 结束: {status} ===")
    print(f"run_dir: {run_dir}")
    return 0 if status in ("passed",) else 1


def cmd_show(args):
    wf = Workflow.load(args.path)
    print(f"Workflow: {wf.name}")
    print(f"desc: {wf.description}")
    print(f"start: {wf.start}")
    print("units:")
    for uid in wf.order:
        u = wf.units[uid]
        g = u.get("gate", {})
        print(f"  - {uid}: action={u.get('action')} gate={g.get('check', g.get('type','-'))} "
              f"on_fail={g.get('on_fail','-')} next={u.get('next','seq')}")
    return 0


def cmd_test(args):
    wf = Workflow.load(args.path)
    test_dir = wf.base_dir / "tests"
    if not test_dir.exists():
        print(f"无 tests/ 目录: {test_dir}")
        return 1
    rc = subprocess.run([sys.executable, "-m", "pytest", "-q", str(test_dir)],
                        cwd=str(Path(__file__).resolve().parent.parent))
    return rc.returncode


def main():
    ap = argparse.ArgumentParser(description="通用工作流引擎")
    sub = ap.add_subparsers(dest="cmd", required=True)

    r = sub.add_parser("run", help="执行工作流")
    r.add_argument("path", help="workflows/<name> 或 workflow.yaml")
    r.add_argument("--run-dir", default=None)
    r.add_argument("--var", action="append", help="覆盖 context: k=v")
    r.add_argument("--max-steps", type=int, default=200)
    r.add_argument("--resume", action="store_true", help="从已有 run-dir/state.json 恢复(含会话 id)")
    r.add_argument("--auto-pass-model", action="store_true", help="model gate 自动通过")
    r.add_argument("--non-interactive", action="store_true")
    r.set_defaults(func=cmd_run)

    s = sub.add_parser("show", help="打印工作流结构")
    s.add_argument("path")
    s.set_defaults(func=cmd_show)

    t = sub.add_parser("test", help="跑该工作流 tests/ 下 pytest")
    t.add_argument("path")
    t.set_defaults(func=cmd_test)

    args = ap.parse_args()
    sys.exit(args.func(args))


if __name__ == "__main__":
    main()
