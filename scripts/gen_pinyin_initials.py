#!/usr/bin/env python3
"""X10：生成 `src/data/pinyinInitials.ts`（汉字 → 拼音首字母字表）。

只在构建期跑，产物入库、运行期不依赖任何拼音库：

    pip install pypinyin
    python scripts/gen_pinyin_initials.py

字表范围取 **GB2312 一级汉字区（0xB0A1–0xD7F9，40 区 × 94 位 = 3760 槽）**：这一级本身就是
按拼音排序的常用字表，覆盖影视片名里的绝大多数用字；更偏的字（GB2312 二级与扩充区）不收录，
查不到时调用方按「这次不产首字母」处理，不报错也不猜读音。

刻意只存**首字母**而不是完整音节：搜索只需要「sbtj 命中士兵突击」这一件事，一份音节表会让
包体积翻几倍，而那些音节数据没有任何消费方。

编码口径是**按区位定长对齐的 ASCII 串**，不是汉字串：`scripts/bundle-budget.mjs` 量的是打包
后的字节，而入口 chunk 和 `localSearch.worker` 各会内联一份这份数据——同一个字用 UTF-8 汉字
存是三字节，用「第几个槽位」存是一字节，运行期靠 `TextDecoder('gbk')` 把槽位还原成字。实测
一版按汉字分组存放是 11,381 B × 2 份，把入口顶超预算 1,611 B；换成槽位串后是 3,760 B × 2 份。
"""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "src" / "data" / "pinyinInitials.ts"

ZONE_FIRST = 0xB0
ZONE_LAST = 0xD7
BYTE_FIRST = 0xA1
BYTE_LAST = 0xFF  # range 上界，实际到 0xFE
SLOT = "."  # 该槽位不产首字母

try:
    from pypinyin import Style, pinyin
except ImportError:  # pragma: no cover - 构建期工具缺失时给出可执行的提示
    sys.exit("需要 pypinyin：pip install pypinyin 后重跑（产物不依赖它）")


def slots() -> list[tuple[int, int, str, str]]:
    """区位枚举 → (hi, lo, 汉字, 声母)；解不出单字或认不出声母的槽位记成 `SLOT`。

    解码用 `gbk`（不是 `gb2312`），和浏览器侧 `new TextDecoder('gbk')` 同一张表：GB2312 的
    编解码器会把 0xD7F5–0xD7F9 这类空位报成非法，而运行期拿到的却是 GBK 补上的字，两边必须
    按同一口径排槽，否则整表错位。
    """
    out: list[tuple[int, int, str, str]] = []
    for hi in range(ZONE_FIRST, ZONE_LAST + 1):
        for lo in range(BYTE_FIRST, BYTE_LAST):
            try:
                ch = bytes((hi, lo)).decode("gbk")
            except UnicodeDecodeError:
                out.append((hi, lo, "", SLOT))
                continue
            if len(ch) != 1 or not ("\u4e00" <= ch <= "\u9fff"):
                out.append((hi, lo, "", SLOT))
                continue
            raw = pinyin(ch, style=Style.FIRST_LETTER)[0][0]
            initial = raw if len(raw) == 1 and "a" <= raw <= "z" else SLOT
            out.append((hi, lo, ch, initial))
    return out


def main() -> int:
    table = slots()
    if len(table) != (ZONE_LAST - ZONE_FIRST + 1) * (BYTE_LAST - BYTE_FIRST):
        sys.exit(f"槽位数不对：{len(table)}")
    mapped = [item for item in table if item[3] != SLOT]
    if not mapped:
        sys.exit("一个字都没映射上，多半是 pypinyin 版本问题")

    initials = "".join(item[3] for item in table)
    if len(initials) != len(table):
        sys.exit(f"串长与槽位数不符：{len(initials)} vs {len(table)}")
    # 两端锚点：槽位一旦错位，最先露馅的就是首尾这两个字的读音（0xD7F9 是 GB2312 一级的末字）
    if table[0][2] != "啊" or table[0][3] != "a":
        sys.exit(f"首槽锚点不对：{table[0]}")
    tail_index = (0xD7 - ZONE_FIRST) * (BYTE_LAST - BYTE_FIRST) + (0xF9 - BYTE_FIRST)
    if table[tail_index][2] != "座" or table[tail_index][3] != "z":
        sys.exit(f"末区锚点不对：{table[tail_index]}")

    header = f"""/**
 * 拼音首字母字表（X10，构建期由 `scripts/gen_pinyin_initials.py` 生成，请勿手改）
 *
 * 收录 **GB2312 一级汉字区 0xB0A1–0xD7F9 共 {len(table)} 个槽位**，每槽一位该字最常用的声母。
 * 之所以只要声母：本地片库要回答的是「用户打 `sbtj` 能不能找到《士兵突击》」，完整音节没有
 * 消费方，而带上音节会让这份内置数据翻好几倍。
 *
 * 存的是定长 ASCII 而不是汉字串，因为这份数据会被入口 chunk 和 `localSearch.worker` 各内联
 * 一份，UTF-8 下每个汉字三字节、每个声母一字节；运行期第一次查表时用 `TextDecoder('gbk')`
 * 按 `(区 - 0xB0) * 94 + (位 - 0xA1)` 把槽位还原成汉字再铺成 Map。
 *
 * 三个已知边界：
 * - 多音字只有一个读音（逐字生成，拿不到词组上下文），按最常用那个；
 * - 表外的字（GB2312 二级与扩充区）查不到，`localSearchTokenizer` 那侧跳过首字母，
 *   原有关键词命中不受影响；
 * - 极端环境下没有 GBK 解码器（或槽位对不上）时整表作废，等同上一条：这次不产首字母。
 */

"""
    runtime = f"""const SLOTS = '{initials}';
const ZONE_FIRST = {ZONE_FIRST};
const BYTE_FIRST = {BYTE_FIRST};
const ZONE_WIDTH = {BYTE_LAST - BYTE_FIRST};
const UNMAPPED = '{SLOT}';

let table: Map<string, string> | null = null;

function build(): Map<string, string> {{
  const map = new Map<string, string>();
  let decoder: TextDecoder;
  try {{
    decoder = new TextDecoder('gbk');
  }} catch {{
    return map;
  }}
  const bytes = new Uint8Array(2);
  for (let at = 0; at < SLOTS.length; at += 1) {{
    const initial = SLOTS[at];
    if (initial === undefined || initial === UNMAPPED) continue;
    bytes[0] = ZONE_FIRST + Math.floor(at / ZONE_WIDTH);
    bytes[1] = BYTE_FIRST + (at % ZONE_WIDTH);
    const ch = decoder.decode(bytes);
    if (ch.length === 1 && ch !== '\\uFFFD') map.set(ch, initial);
  }}
  // 首尾锚点验槽位没串：错了宁可整表作废，也不要给出张冠李戴的读音
  if (map.get('啊') !== 'a' || map.get('座') !== 'z') map.clear();
  return map;
}}

/** 单个汉字的拼音首字母；表外字返回 `null`（生僻字不猜读音） */
export function pinyinInitialOf(ch: string): string | null {{
  if (!table) table = build();
  return table.get(ch) ?? null;
}}
"""
    source = header + runtime
    OUT.write_text(source, encoding="utf-8", newline="\n")
    print(
        f"wrote {OUT} ({len(source.encode('utf-8'))} bytes, "
        f"{len(table)} slots, {len(mapped)} mapped, {len(table) - len(mapped)} unmapped)"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
