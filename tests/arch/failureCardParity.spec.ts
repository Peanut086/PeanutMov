/**
 * 两块失败卡的同源守卫（P-E）
 *
 * 失败态有两个面：播放错误（`PlayerErrorPanel`）与页级错误（`PlayerView` 里的 ⑦ 块），
 * 它们互斥、共用一套版式（对账表红线 2）。稿 note 14 要的是「同一块版式换文案」，
 * 而文案与判据一旦在两个文件里各写一遍，下一个人只会改到其中一边。所以这批把
 * 「谁 owns 什么」钉在源码形态上：
 *
 * 1. **互斥条件一个字不动**——两边的 `v-if` 还是 `player.error && !pageLoading` /
 *    `loadError && !player.error`，改版式不许把另一块顶掉；
 * 2. **技术行只有一个拼法**（`technicalLineOf`），页级卡不许就地拼 `error.code`；
 * 3. **状态词只有一个来源**（`PlayerController.hasSeenFirstFrame()` 经 `playbackStarted`），
 *    面板与页级卡都不许自己判「出过画没有」；
 * 4. **不引入 errorTier**：状态词是二值的，分档口径仍在 `sourceFailure.ts` 那一张表里；
 * 5. 重试闸门语义保留：面板 `gateRemainMs > 0`、页级 `loadErrorGateMs > 0`；
 * 6. 卡面只有一套指路用词：按钮与指引句同词（「换一条线路 / 换一个源」），旧词不许回流。
 *    错误目录 `ERROR_MESSAGES` 与引擎原文是跨页面/toast/日志的口径，另有主人，不在本批范围。
 *
 * 每条扫描都配正控制，防止正则退化成永真断言。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

// happy-dom 下 import.meta.url 不是 file: 协议，取进程工作目录（vitest 以仓库根启动）。
const ROOT = process.cwd();
const read = (...parts: string[]) => readFileSync(join(ROOT, ...parts), 'utf8');

/** 注释里写满了「不许」「不动」这类散文，扫描前摘掉，免得假绿 */
function stripComments(text: string): string {
  return text
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

const view = stripComments(read('src', 'views', 'PlayerView.vue'));
const panel = stripComments(read('src', 'components', 'player', 'PlayerErrorPanel.vue'));
const session = stripComments(read('src', 'composables', 'usePlaybackSession.ts'));
const shared = stripComments(read('src', 'shared', 'sourceFailure.ts'));
const controller = stripComments(read('src', 'player', 'PlayerController.ts'));

/** 页级错误块本体：从它的 `pl-err` 壳到 `pl-err__acts` 之前 */
function pageBlock(text: string): string {
  const start = text.indexOf('v-if="loadError && !player.error"');
  const end = text.indexOf('pl-err__acts', start);
  return start < 0 || end < 0 ? '' : text.slice(start, end);
}

/** 面板的状态词求值体本体 */
function kickerBody(text: string): string {
  const start = text.indexOf('const kicker = computed');
  const end = text.indexOf('const techLine');
  return start < 0 || end < 0 ? '' : text.slice(start, end);
}

/** `playbackStarted` 求值体本体 */
function startedBody(text: string): string {
  const start = text.indexOf('const playbackStarted = computed');
  const end = text.indexOf('async function retryWithNativeEngine');
  return start < 0 || end < 0 ? '' : text.slice(start, end);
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

describe('两个错误面仍然互斥，且共用一套版式（红线 2 + 稿 note 14）', () => {
  it('显隐条件原样：播放错误吃 player.error，页级错误吃 loadError 且让位', () => {
    expect(view).toContain('v-if="player.error && !pageLoading"');
    expect(view).toContain('v-if="loadError && !player.error"');
  });

  it('两块卡都带状态行与技术行，类名同源', () => {
    const block = pageBlock(view);
    expect(block).not.toBe('');
    expect(block).toContain('class="pl-err__k"');
    expect(block).toContain('data-test="err-kicker"');
    expect(block).toContain('class="pl-err__code"');
    expect(panel).toContain('class="pl-err__k"');
    expect(panel).toContain('class="pl-err__code"');
    // 正控制：页级块的抓取止于动作区，动作区之外的东西不算它写的
    expect(block).not.toContain('pl-err__acts');
  });
});

describe('技术行只有一个拼法', () => {
  it('拼法在 shared 里定义，两个面各调用一次', () => {
    expect(shared).toContain('export function technicalLineOf(');
    expect(shared).toContain("[error.code, sanitizeSourceMessage(error.detail)].filter(Boolean).join(' · ')");
    expect(countOf(panel, 'technicalLineOf(')).toBe(1);
    expect(countOf(session, 'technicalLineOf(')).toBe(1);
  });

  it('页级卡就地拼码 = 假绿，正控制挡住', () => {
    const bad = '<p class="pl-err__code">{{ loadErrorShape?.code + " · " + loadErrorShape?.detail }}</p>';
    expect(pageBlock(bad)).toBe('');
    expect(view).not.toContain('loadErrorShape?.code');
  });

  it('空串整行不出现（无数据 = 无入口）', () => {
    expect(panel).toContain('v-if="techLine"');
    expect(pageBlock(view)).toContain('v-if="loadErrorTechLine"');
  });
});

describe('状态词只有一个来源，且是二值的', () => {
  it('宿主只把引擎首帧位接给面板，不接分级卡那个抽样戳', () => {
    expect(view).toContain(':started="playbackStarted"');
    expect(startedBody(session)).toContain('hasSeenFirstFrame()');
    expect(startedBody(session)).not.toContain('firstFrameAt');
    expect(controller).toContain('hasSeenFirstFrame(): boolean {');
    expect(controller).toContain('return this.firstFrameSeen;');
  });

  it('先判错误再读引擎位：顺序倒了会把上一次加载的答案粘过来', () => {
    const body = startedBody(session);
    expect(body).not.toBe('');
    expect(body.indexOf('if (player.error === null) return false;')).toBeLessThan(
      body.indexOf('hasSeenFirstFrame()'),
    );
  });

  it('面板只二选一，不引入 errorTier 那类分档', () => {
    const body = kickerBody(panel);
    expect(body).toContain('props.started ? "播放中断" : "播放失败"');
    expect(countOf(body, '"播放中断"')).toBe(1);
    expect(panel).not.toContain('errorTier');
    expect(view).not.toContain('errorTier');
    expect(session).not.toContain('errorTier');
  });
});

describe('卡面指路用词与按钮字面同源（措辞拆开的收尾）', () => {
  it('卡面上只剩一套说法：按钮写「换一条线路/换一个源」，指引句不许另说旧词', () => {
    for (const stale of ['切换线路', '切换其他线路', '换源重播']) {
      expect(panel).not.toContain(stale);
      expect(view).not.toContain(stale);
    }
    expect(panel).toContain('换一条线路');
    expect(panel).toContain('换一个源');
  });

  it('边界如实：错误目录仍按跨页面与日志的既有口径写「切换线路」，本批不接管', () => {
    expect(read('src', 'shared', 'errors.ts')).toContain('请尝试切换线路');
    // 正控制：扫描的是面板本体，不是把整份文件当成了通过
    expect(panel).not.toContain('请尝试切换线路');
  });
});

describe('重试闸门与出口数量原样（批次可用性保障）', () => {
  it('面板与页级卡的禁用语义都还在，两个闸门共用 `useBusyRetryGate`', () => {
    expect(panel).toContain(':disabled="gateRemainMs > 0"');
    expect(panel).toContain('data-test="retry-cta"');
    expect(view).toContain(':disabled="loadErrorGateMs > 0"');
    expect(view).toContain('data-test="page-retry"');
    expect(countOf(session, 'useBusyRetryGate(')).toBe(1);
  });

  it('九个出口一个没少：面板 7 颗 + 链接 2 条', () => {
    expect(countOf(panel, '<button')).toBe(9);
    for (const event of [
      "emit('retry')",
      "emit('retry-native')",
      "emit('switch-line')",
      "emit('switch-source')",
      "emit('health-check')",
      "emit('back')",
      "emit('copy')",
      "emit('redownload')",
      "emit('open-external', magnetUrl)",
    ]) {
      expect(panel).toContain(event);
    }
  });

  it('正控制：抽段函数抓不到内容时空串，不会把整份文件当成通过', () => {
    expect(pageBlock('const unrelated = 1')).toBe('');
    expect(kickerBody('const unrelated = 1')).toBe('');
    expect(startedBody('const unrelated = 1')).toBe('');
  });
});
