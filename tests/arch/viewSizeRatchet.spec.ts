/**
 * B1：视图体量守卫（棘轮）
 *
 * PlayerView 在 B3 三批拆分后收到过 script 块 2,643 行，之后 X 系列与播放链路加固又把它顶回
 * 3,310 行——拆分的收益在无人察觉地漏掉。这里不追求「立刻变小」，只要求：
 *
 * 1. **不许超过记录值**：想变胖必须显式改这个数，改数的那笔就是评审点。
 * 2. **记录值不许比实况松超过 SLACK 行**：不然棘轮会烂掉——瘦了 500 行却没人把上限
 *    调下来，下一个人在「还有余量」的错觉里继续加。
 * 3. 抽块函数抓不到 `<script>` 时抛错而不是返回 0：解析坏掉时全绿是最坏的结果。
 *
 * 口径与 B3 各批一致，用 **script 块行数**（模板与样式的增长是另一回事，
 * 历史上「太大」的实际成本都在 setup 里的响应式图与函数堆）。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

// happy-dom 下 import.meta.url 不是 file: 协议，取进程工作目录（vitest 以仓库根启动）。
const ROOT = process.cwd();

/** 记录上限与实况之间允许的空隙：超过就得把数字改下来 */
const SLACK = 400;

const CEILINGS: Record<string, number> = {
  // B1 第四批搬「本地产物完整性」，第五批搬「起播分级进度」：3,310 → 3,181 → 3,008
  // B1 第六批搬「线路健康读数 / 历史播报 / 跳过标记 / 台词搜索 / 明信片与口令」：3,008 → 2,763
  // F08 投屏：面板状态与界面全在 `useCastSheet` + `CastSheet.vue` 里自持，播放页只留一个开面板的把手
  // 与一个「按电视位置续播」的回调，顺手删掉旧的 `onCast`（系统选择器现在只是面板里的第二选择）：2,763 → 2,742
  'src/views/PlayerView.vue': 2_742,
  // F04 挂「生成离线片单」面板：一条 import + 一个开合状态，+3 行（入口在更多操作里，不新增函数）
  // F01 挂「追这部剧」：一条 import + 一个在飞闸门 + 一个 20 行的写入函数（雷达不镜像已追更状态，
  // 否则就是第二个真相源），+27 行。要再瘦得把详情页这三个动作面板一起抽进 composable，本批不做。
  'src/views/DetailView.vue': 1_553,
  'src/views/LibraryView.vue': 1_316,
  // B2 把下载页的展开意图 + 封顶渲染搬进 `useDownloadReveal`：1,084 → 1,011
  // F04 挂离线片单台账一节：只多一条 import，读数与入队都在组件自己的 store 里，+1 行
  'src/views/DownloadsView.vue': 1_012,
};

/** script 块本体行数（不含 `<script>` 与 `</script>` 两行标记） */
function scriptLinesOf(source: string): number {
  const start = source.search(/^<script\b/m);
  const end = source.search(/^<\/script>/m);
  if (start < 0 || end < 0 || end < start) {
    throw new Error('抓不到 script 块：解析口径失效，不能拿 0 行蒙成通过');
  }
  // 切片覆盖「`<script>` 行 → `</script>` 前一行」，行数要再减掉 `<script>` 这一行标记
  return source.slice(start, end).split('\n').length - 2;
}

function measure(relPath: string): number {
  return scriptLinesOf(readFileSync(join(ROOT, relPath), 'utf8'));
}

describe('视图 script 块体量棘轮（B1）', () => {
  it.each(Object.entries(CEILINGS))('%s 不超过记录上限 %i 行', (relPath, ceiling) => {
    const actual = measure(relPath);
    expect(
      actual,
      `${relPath} 的 script 块 ${actual} 行 > 上限 ${ceiling} 行。要么把这块拆进 composable，` +
        `要么在提交说明里写清为什么这次必须长`,
    ).toBeLessThanOrEqual(ceiling);
  });

  it.each(Object.entries(CEILINGS))('%s 的记录值不松过实况 %i 行', (relPath, ceiling) => {
    const actual = measure(relPath);
    expect(
      ceiling - actual,
      `${relPath} 已瘦到 ${actual} 行，上限还挂在 ${ceiling}：把数字改下来，棘轮才咬得住`,
    ).toBeLessThanOrEqual(SLACK);
  });

  it('正控制：没有 script 块的源码会抛错，不会静默算成 0 行通过', () => {
    expect(() => scriptLinesOf('<template><div /></template>')).toThrow();
    expect(() => scriptLinesOf('</script>\n<script setup lang="ts">')).toThrow();
  });

  it('正控制：两处标记行不进账，读数只数 script 本体', () => {
    expect(
      scriptLinesOf('<script setup lang="ts">\nconst a = 1;\nconst b = 2;\n</script>'),
    ).toBe(2);
  });

  it('正控制：读数是真的在数行，不是恒等于上限', () => {
    expect(measure('src/views/PlayerView.vue')).toBeGreaterThan(1_000);
    expect(measure('src/views/HistoryView.vue')).toBeLessThan(400);
  });
});
