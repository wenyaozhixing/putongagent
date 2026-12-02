#!/usr/bin/env python3
"""Compatibility entry for legacy two-part workflow execution."""
from pathlib import Path
import sys

SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))
from runtime import call_agent, has_substance  # noqa: E402


def run_step(prompt, session_id=None):
    output = call_agent(prompt, session_id=session_id)
    if not has_substance(output):
        raise RuntimeError("Agent returned an empty result")
    return output


if __name__ == "__main__":
    print(run_step("执行当前 Workflow 单元；完成后停止，由 Gate 进行验收。"))
