/**
 * 起播阶段机的形态守卫（P-D，设计稿 note 06）
 *
 * `PlayerView.vue` 从不挂载（全仓无壳），起播链路只能跑在真机上，所以这批「不许改回去」
 * 的规则落在源码形态上，与 `foldParamBand.spec.ts` 同一类测试。
 *
 * B1 第五批把阶段机本体搬进 `useBootProgress.ts`，守卫跟着搬：文案/权重/戳的口径住在
 * 组合式函数里，`setStage` 的四个原有调用点仍住在视图里——两边都要扫，缺哪边都会假绿。
 *
 * 守的四条没变：
 *
 * 1. **原有的五段文案与权重一个字都不动**（`STAGE_TEXT` / `STAGE_RANGES`）——分级卡只是
 *    把同一条链摊成三段看，不是换一套进度模型。
 * 2. **原有的四个 `setStage` 调用点不动**，新增的只有 `buffering` 那一发；`buffering`
 *    从前是死阶段，必须有真事件驱动它，不能退回靠权重硬撑。
 * 3. **首帧只认引擎报「在播」**（P0-2 口径），`load()` 返回不算——否则卡片会把「引擎接单」
 *    报成「画面出来了」。
 * 4. **数字只能来自两端戳差**：`bootLanes` 里出现 `Date.now()` 就等于当场编一个耗时。
 *    没有戳就返回空数组，卡片退化成升级前的单串文案 + 总耗时（U6 否决即此路径）。
 *
 * 每条扫描都配正控制，防止正则退化成永真断言。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

// happy-dom 下 import.meta.url 不是 file: 协议，取进程工作目录（vitest 以仓库根启动）。
const ROOT = process.cwd();
const rawView = readFileSync(join(ROOT, 'src', 'views', 'PlayerView.vue'), 'utf8');
const rawBoot = readFileSync(join(ROOT, 'src', 'composables', 'useBootProgress.ts'), 'utf8');

/** 注释里写满了「不动」这类散文，扫描前摘掉，免得假绿 */
function stripComments(text: string): string {
  return text
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

const view = stripComments(rawView);
const boot = stripComments(rawBoot);

/** 阶段机本体：从权重表 `STAGE_RANGES` 起到 `bootLanes` 之前（含 play:stage 重试那段） */
function stageMachine(text: string): string {
  const start = text.indexOf('const STAGE_RANGES');
  const end = text.indexOf('const bootLanes');
  return start < 0 || end < 0 || end < start ? '' : text.slice(start, end);
}

/** `bootLanes` 求值体本体 */
function lanesBody(text: string): string {
  const start = text.indexOf('const bootLanes');
  const end = text.indexOf('const bootNote');
  return start < 0 || end < 0 || end < start ? '' : text.slice(start, end);
}

function countOf(haystack: string, needle: string): number {
  let index = 0;
  let total = 0;
  for (;;) {
    const found = haystack.indexOf(needle, index);
    if (found < 0) return total;
    total += 1;
    index = found + needle.length;
  }
}

const machine = stageMachine(boot);

describe('阶段机的既有口径原样保留（P-D 可用性保障）', () => {
  it('五段文案与权重区间一字未改', () => {
    expect(machine).not.toBe('');
    expect(machine).toContain('resolving: [0, 45]');
    expect(machine).toContain('preparing: [45, 52]');
    expect(machine).toContain('connecting: [52, 80]');
    expect(machine).toContain('buffering: [80, 95]');
    expect(machine).toContain('done: [95, 100]');
    expect(machine).toContain("resolving: '正在解析播放地址…'");
    expect(machine).toContain("preparing: '正在准备数据…'");
    expect(machine).toContain("connecting: '正在连接播放器…'");
    expect(machine).toContain("buffering: '正在缓冲首帧…'");
    expect(machine).toContain("done: '即将播放'");
  });

  it('原有四个阶段调用点仍在视图里，新增的只有 buffering 一发', () => {
    expect(machine).toContain("setStage('resolving', '首次连接失败，正在重试…')");
    expect(view).toContain('setStage("preparing")');
    expect(view).toContain('setStage("connecting")');
    expect(view).toContain('setStage("done")');
    expect(countOf(machine, "setStage('buffering')")).toBe(1);
  });

  it('6 秒「源响应较慢」升级仍在取址段里，没被分级卡顶掉', () => {
    expect(machine).toContain("elapsedMs > 6000 && currentStage === 'resolving'");
    expect(machine).toContain("'源响应较慢，仍在连接…'");
  });

  it('正控制：摘注释函数真在摘行注释（散文里的「源响应较慢」不算实现）', () => {
    expect(rawBoot).toContain('6s 后升级文案');
    expect(machine).not.toContain('6s 后升级文案');
  });
});

describe('buffering 与首帧都由真事件驱动（P-D）', () => {
  it('地址交给引擎后，引擎说没画面才进缓冲首帧段', () => {
    const gate = machine.slice(
      machine.indexOf("if (currentStage === 'connecting'"),
      machine.indexOf("if (currentStage === 'connecting'") + 160,
    );
    expect(gate).toContain('player.loading || player.waiting');
    expect(gate).toContain("setStage('buffering')");
  });

  it('首帧只认 player.playing（引擎报在播），不拿 load() 返回凑数', () => {
    const gate = machine.slice(
      machine.indexOf("if (currentStage === 'buffering'"),
      machine.indexOf("if (currentStage === 'buffering'") + 160,
    );
    expect(gate).toContain('player.playing');
    expect(gate).toContain('firstFrameAt.value = Date.now()');
  });

  it('每轮起播把阶段戳与首帧一起清零，上一集的耗时不带到这一集', () => {
    const reset = machine.slice(
      machine.indexOf("currentStage = 'resolving'"),
      machine.indexOf('const tick'),
    );
    expect(reset).toContain('stageMarks.value = { resolving: loadingStartTime }');
    expect(reset).toContain('firstFrameAt.value = 0');
  });

  it('正控制：人造一段用 load 返回当首帧的写法，同一条断言会红', () => {
    const bad = 'if (currentStage === "buffering") firstFrameAt.value = loadOk ? Date.now() : 0';
    expect(bad.includes('player.playing')).toBe(false);
  });
});

describe('分级卡是旁路读数，缺戳就整块退化成老卡片（U6 降级路径）', () => {
  it('没有取址戳时返回空数组：卡片退回单串文案 + 总耗时', () => {
    const lanes = lanesBody(boot);
    expect(lanes).not.toBe('');
    expect(lanes).toContain('if (resolve === undefined) return [];');
  });

  it('段界只吃阶段戳，卡上不许当场取"现在"编耗时', () => {
    expect(lanesBody(boot)).not.toContain('Date.now()');
  });

  it('耗时只在两端齐了才写，缺下端一律给「…」或「待出」', () => {
    const lanes = lanesBody(boot);
    expect(countOf(lanes, "'待出'")).toBeGreaterThanOrEqual(2);
    expect(countOf(lanes, "'…'")).toBeGreaterThanOrEqual(2);
    expect(lanes).toContain('laneDurationText(prepare - resolve)');
    expect(lanes).toContain('laneDurationText(connect - prepare)');
    expect(lanes).toContain('laneDurationText(landed - connect)');
  });

  it('正控制：抽段函数抓不到内容时空串，不会把整份文件当成通过', () => {
    expect(stageMachine('const unrelated = 1')).toBe('');
    expect(lanesBody('const unrelated = 1')).toBe('');
    // 顺序颠倒（先 bootLanes 后 loadingStageText）也算抓不到，不能拿整份文件蒙过去
    expect(stageMachine('const bootLanes = 1\nconst loadingStageText = 2')).toBe('');
  });
});

describe('卡上文字与组件契约同源', () => {
  it('说明行三档各说一件事，且判据用 isMediaToolAvailable（与抽帧开关同一个闸）', () => {
    const note = boot.slice(
      boot.indexOf('const bootNote'),
      boot.indexOf('const bootNote') + 700,
    );
    expect(note).not.toBe('');
    expect(note).toContain('在线源无本地容器 · 首帧只能给缓冲进度，不给帧预览');
    expect(note).toContain('本机取帧能力不可用 · 进度条只给时间，不给帧预览');
    expect(note).toContain('本地容器已就绪 · 首帧出来后，胶片抽屉即可抽帧');
    expect(note).toContain('isMediaToolAvailable()');
  });

  it('宿主把 lanes/note 传给了卡片，不是只在 script 里算完就丢', () => {
    const usage = view.slice(view.indexOf('<PlayLoadingBar'), view.indexOf('/>', view.indexOf('<PlayLoadingBar')));
    expect(usage).toContain(':lanes="bootLanes"');
    expect(usage).toContain(':note="bootNote"');
    expect(usage).toContain(':elapsed="loadingElapsed"');
  });
});
