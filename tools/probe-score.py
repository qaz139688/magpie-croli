#!/usr/bin/env python
"""probe-score.py —— 离线给 probe.mjs 存下的数字样本判归因。

不发任何网络请求，只读本地 ModelTrace 指纹库。

查找指纹库的顺序：
    1. --mt-dir 参数
    2. 环境变量 CROLI_MODELTRACE_DIR
    3. 插件目录下的 .vendored/ModelTrace

用法：
    python tools/probe-score.py ~/.cache/magpie/croli-probe/chat-<ts>.json
    python tools/probe-score.py <file> --show 8
"""
import argparse
import json
import os
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent

CANDIDATES = [
    HERE.parent / ".vendored" / "ModelTrace",
]


def find_mt_dir(explicit: Path | None) -> Path | None:
    if explicit:
        return explicit if (explicit / "fingerprint.py").exists() else None
    env = os.environ.get("CROLI_MODELTRACE_DIR")
    if env:
        p = Path(env)
        if (p / "fingerprint.py").exists():
            return p
    for cand in CANDIDATES:
        if (cand / "fingerprint.py").exists():
            return cand
    return None


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("sample", type=Path)
    ap.add_argument("--show", type=int, default=6)
    ap.add_argument("--mt-dir", type=Path, default=None)
    ap.add_argument("--bank", type=Path, default=None)
    args = ap.parse_args()

    if not args.sample.exists():
        print(f"找不到样本：{args.sample}")
        return 1

    mt_dir = find_mt_dir(args.mt_dir)
    if not mt_dir:
        print("找不到 ModelTrace 仓库。三种办法任选：")
        print("  1) --mt-dir <path>")
        print("  2) 设置环境变量 CROLI_MODELTRACE_DIR")
        print("  3) 把仓库放到本插件目录下的 .vendored/ModelTrace")
        return 1

    bank = args.bank or (mt_dir / "data" / "unified_bank.json")
    if not bank.exists():
        print(f"找不到指纹库：{bank}")
        return 1

    sys.path.insert(0, str(mt_dir))
    import fingerprint as fpg

    data = json.loads(args.sample.read_text(encoding="utf-8"))
    nums = data.get("nums") or []
    if len(nums) < 80:
        print(f"样本只有 {len(nums)} 个数字，少于 80，判不了。")
        return 2

    res = fpg.analyze_outputs(
        [{"text": ", ".join(str(n) for n in nums), "expected_count": len(nums)}],
        fpg.load_bank(bank),
    )

    fam = {"claude": 0.0, "gpt": 0.0}
    for row in res["results"]:
        fam["claude" if row["model"].startswith("claude") else "gpt"] += row["probability"]

    print(f"样本：{args.sample}")
    print(f"上游（响应头）：{data.get('upstream') or '未记录'}   API：{data.get('api')}   数字数：{len(nums)}")
    print(f"判定：{res['decision']}  接受：{res['accepted_model_name']}")
    print(f"未知概率 P(U)：{res['unknown_probability']:.3f}   库内总概率：{res['known_total_probability']:.3f}")
    print(f"家族质量：claude={fam['claude']:.3f}  gpt={fam['gpt']:.3f}")
    if res.get("reject_reason"):
        print(f"拒绝原因：{res['reject_reason']}（{res.get('reject_reason_zh')}）")
    print("候选：")
    for row in res["results"][: args.show]:
        print(f"  {row['model']:<28} p={row['probability']:.4f}  同类内={row['in_library_probability']:.4f}")
    print("\n说明：这是数字分布指纹，只能说明「这批输出更像谁」，不能单独当定罪证据。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())