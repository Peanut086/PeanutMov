"""进程工作集采样器：给 bench-backup-parse.cjs 用（BK-03 第 5 条的「内存」那一格）。

为什么不用页面里的 `performance.memory`：Chromium 把 `Blob/File.text()` 出来的大串挂在
Blink/WTF 分配器上并以 external string 的形式交给 V8，`usedJSHeapSize` 看不见它——实测
「字节型 File 调 .text()」的堆增量恒为 0，而「字符串型 Blob 调 .text()」才涨。
一次性读入的那份正文到底有没有占住进程内存，只有 OS 级别的 working set 说得清。

输出 JSONL（逐行 flush，驱动跑完再读）：
  {"ts":epoch_ms,"totalMb":进程树工作集和,"rendererMb":最大单个 renderer 工作集,"procs":n}

用法：python bench-rss-sampler.py <root_pid> <out_path> <interval_ms> <max_seconds>
"""

import json
import sys
import time

import psutil


def role_of(proc, root_pid):
    try:
        cmd = " ".join(proc.cmdline())
    except Exception:
        cmd = ""
    if "--type=renderer" in cmd:
        return "renderer"
    if "--type=" in cmd:
        return cmd.split("--type=", 1)[1].split(" ", 1)[0]
    return "browser" if proc.pid == root_pid else "other"


def main():
    root_pid = int(sys.argv[1])
    out_path = sys.argv[2]
    interval = float(sys.argv[3]) / 1000.0
    deadline = time.time() + float(sys.argv[4])

    root = psutil.Process(root_pid)
    with open(out_path, "w", encoding="utf-8", buffering=1) as out:
        while time.time() < deadline:
            try:
                tree = [root] + root.children(recursive=True)
            except Exception:
                break
            total = 0.0
            renderer = 0.0
            procs = 0
            for proc in tree:
                try:
                    rss = proc.memory_info().rss
                except Exception:
                    continue
                procs += 1
                total += rss
                if role_of(proc, root_pid) == "renderer":
                    renderer = max(renderer, rss)
            out.write(
                json.dumps(
                    {
                        "ts": int(time.time() * 1000),
                        "totalMb": round(total / 1048576.0, 2),
                        "rendererMb": round(renderer / 1048576.0, 2),
                        "procs": procs,
                    }
                )
                + "\n"
            )
            time.sleep(interval)


if __name__ == "__main__":
    main()
