/**
 * D-H（U4）「弹幕已存」的结构守卫
 *
 * 这条链有四个环节，任一环节改写法都会让角标静默说谎或静默消失，而行为用例只证「今天是对的」：
 * 预取回吐结果 → 落进任务记录 → 事件上屏 → 角标按默认值渲染。所以行为用例
 * （`tests/unit/danmakuPrefetchMark.spec.ts`）之外还要有源码形态守卫。
 *
 * 1. **预取必须交回真值**：返回 `void` 时，外层那句「已预取」日志证明不了缓存里有东西；
 *    零条命中也不得算「已存」。
 * 2. **落账闸门要认弹幕这一路**，且只在有结果时写键（写 null 会把「从未预取」与
 *    「预取过但没命中」混成一件事，也会冲掉旧数据的缺键语义）。
 * 3. **不占 DB 版位**：可选字段整库向后兼容，迁移脚本里出现它的名字就是多余升级。
 * 4. **备份不需要新代码**：`toDownloadMeta` 是黑名单剔除，白名单式枚举一旦回来就会漏字段。
 * 5. **角标取值只有一个主人**：文案与判据同处一地，缺字段必须走 `?? 0` 默认值（红线 8）。
 *
 * 每条扫描都配正控制：同一套函数必须能在人造文本里抓到违规，防止正则退化成永真断言。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

// happy-dom 下 import.meta.url 不是 file: 协议，取进程工作目录（vitest 以仓库根启动）。
const ROOT = process.cwd();
const read = (...parts: string[]) => readFileSync(join(ROOT, ...parts), 'utf8');

/** HTML/JS 注释里写满了「不许」「不占」这类散文，扫描前摘掉，免得假绿 */
function stripComments(text: string): string {
  return text
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

const danmakuService = stripComments(read('src', 'services', 'danmakuService.ts'));
const downloadService = stripComments(read('src', 'services', 'downloadService.ts'));
const downloadStore = stripComments(read('src', 'stores', 'downloadStore.ts'));
const backupService = stripComments(read('src', 'services', 'backupService.ts'));
const migrations = stripComments(read('src', 'db', 'migrations.ts'));
/** B5（2026-12-21）：`danmakuPrefetch` 随类型契约拆进了下载域文件 */
const types = stripComments(read('src', 'types', 'download.ts'));
const downloadItem = stripComments(read('src', 'components', 'download', 'DownloadItem.vue'));
const iconDanmaku = stripComments(read('src', 'components', 'icons', 'IconDanmaku.vue'));

/**
 * `prefetch(...)` 的签名（到函数体左括号为止）。
 * 返回值类型里就有 `{`，所以只能按「行尾的左括号」切，不能找第一个 `{`。
 */
function prefetchSignature(text: string): string {
  const at = text.indexOf('async prefetch(');
  if (at < 0) return '';
  const body = text.slice(at).match(/\{[ \t]*\r?\n/);
  if (!body || body.index === undefined) return '';
  return text.slice(at, at + body.index);
}

describe('D-H① 预取交回真值', () => {
  it('返回条数与来路，不再是要调用方自行猜测的 void', () => {
    expect(prefetchSignature(danmakuService)).toMatch(
      /Promise<\{ count: number; provider: DanmakuProviderId \} \| null>/,
    );
    expect(prefetchSignature(danmakuService)).not.toMatch(/Promise<void>/);
  });

  it('空结果（未命中 / 命中零条）与异常都交回 null', () => {
    expect(danmakuService).toMatch(/if \(!hit \|\| hit\.comments\.length === 0\) return null;/);
    expect(danmakuService).toMatch(/logger\.debug\('弹幕预取失败（静默）'[\s\S]{0,80}return null;/);
  });

  it('正控制：void 版签名与漏掉零条判断的写法都判得出', () => {
    const broken = [
      'async prefetch(title: string, year: number | null, episode: number): Promise<void> {',
      '  const result = await this.match(title, year, episode, null, \'prefetch\');',
      '  return result.match ? { count: result.match.comments.length } : undefined;',
      '}',
    ].join('\n');
    expect(prefetchSignature(broken)).toMatch(/Promise<void>/);
    expect(prefetchSignature(broken)).not.toMatch(
      /Promise<\{ count: number; provider: DanmakuProviderId \} \| null>/,
    );
    expect(broken).not.toMatch(/if \(!hit \|\| hit\.comments\.length === 0\) return null;/);
  });
});

describe('D-H② 落账闸门与写键纪律', () => {
  it('闸门含弹幕这一路：只有预取成功、无字幕无封面也要落库', () => {
    expect(downloadService).toMatch(/if \(subtitlePaths\.length > 0 \|\| coverPath \|\| danmakuPrefetch\) \{/);
  });

  it('只存下时写键；列表靠专用事件立刻拿到新行', () => {
    expect(downloadService).toMatch(/\.\.\.\(danmakuPrefetch \? \{ danmakuPrefetch \} : \{\}\)/);
    expect(downloadService).toMatch(/if \(danmakuPrefetch\) emitDownload\(\{ type: 'danmaku', task: next \}\)/);
    expect(downloadService).toMatch(/type: 'danmaku';\s*\n\s*task: DownloadTask;/);
  });

  it('原有日志一个字没删（方案红线：保留 logger.debug/warn）', () => {
    expect(downloadService).toMatch(/logger\.debug\('弹幕已预取'/);
    expect(downloadService).toMatch(/logger\.warn\('弹幕预取失败（忽略）'/);
  });

  it('正控制：旧闸门、无条件写 null、漏 emit 都判得出', () => {
    const broken = [
      'if (subtitlePaths.length > 0 || coverPath) {',
      '  await downloadRepo.save({ ...updated, subtitlePaths, coverPath, danmakuPrefetch });',
      '}',
    ].join('\n');
    expect(broken).not.toMatch(/if \(subtitlePaths\.length > 0 \|\| coverPath \|\| danmakuPrefetch\) \{/);
    expect(broken).not.toMatch(/\.\.\.\(danmakuPrefetch \? \{ danmakuPrefetch \} : \{\}\)/);
    expect(broken).not.toMatch(/emitDownload\(\{ type: 'danmaku', task: next \}\)/);
  });
});

/**
 * 新事件变体是「搭既有分支的车」：store 对任何带 `task` 的事件都按 id 换行。
 * 一旦那里改成穷举 switch，`danmaku` 就会静默不落列表，而单测仍能绿（它测的是服务层）。
 */
describe('D-H③ 列表上屏不需要新分支', () => {
  it('store 按 `event.task` 通用换行，没给新事件类型加特例', () => {
    expect(downloadStore).toMatch(/findIndex\(\(task\) => task\.id === event\.task\.id\)/);
    expect(downloadStore).not.toMatch(/case 'danmaku'/);
  });

  it('正控制：穷举式处理判得出「新事件漏了分支」这种形态', () => {
    const broken = "switch (event.type) { case 'progress': patch(event.task); break; case 'status': patch(event.task); break; }";
    expect(broken).not.toMatch(/findIndex\(\(task\) => task\.id === event\.task\.id\)/);
  });
});

describe('D-H④ 零 DB 版位与备份透传', () => {
  it('字段是可选的，迁移脚本与备份投影都不认识它（不认识才对）', () => {
    expect(types).toMatch(/danmakuPrefetch\?: DownloadDanmakuPrefetch \| null;/);
    expect(migrations).not.toMatch(/danmakuPrefetch/);
    expect(backupService).not.toMatch(/danmakuPrefetch/);
  });

  it('备份仍是黑名单剔除：白名单式枚举一回来就会漏新字段', () => {
    expect(backupService).toMatch(/const \{ sink, filePath, blobKey, \.\.\.meta \} = task;/);
  });

  it('正控制：占版位的写法与白名单投影都判得出', () => {
    const migrated = "store.createObjectStore('downloads'); db.version(20); t.put({ danmakuPrefetch: null });";
    const whitelisted = 'return { id: task.id, title: task.title, danmakuPrefetch: task.danmakuPrefetch };';
    expect(migrated).toMatch(/danmakuPrefetch/);
    expect(whitelisted).toMatch(/danmakuPrefetch/);
    expect(whitelisted).not.toMatch(/const \{ sink, filePath, blobKey, \.\.\.meta \} = task;/);
  });
});

describe('D-H⑤ 角标取值与呈现同源', () => {
  it('判据带默认值：缺字段与 null 都是「不显示」，不是「预取失败」', () => {
    expect(downloadItem).toMatch(/danmakuPrefetch\?\.count \?\? 0\) > 0/);
    expect(downloadItem).toMatch(/v-if="danmakuStored"/);
  });

  it('照设计稿的字面形态：气泡框描线 + 9×9，且角标落在 meta 行内', () => {
    expect(iconDanmaku).toMatch(/<path d="M4 6h16v9\.5H9\.5L5\.5 19\.5V15\.5H4z" \/>/);
    expect(iconDanmaku).toMatch(/fill="none"\s*\n\s*stroke="currentColor"\s*\n\s*stroke-width="1\.9"/);
    const meta = downloadItem.slice(
      downloadItem.indexOf('class="download-item__meta"'),
      downloadItem.indexOf('download-item__progress'),
    );
    expect(meta).toMatch(/<IconDanmaku :size="9" \/>弹幕已存/);
  });

  it('「弹幕已存」这句文案在本组件只有一处（R2：不给第二套话）', () => {
    expect(downloadItem.match(/弹幕已存/g)).toHaveLength(1);
  });

  it('角标用令牌，不硬编码色值', () => {
    const at = downloadItem.indexOf('.danmaku-chip {');
    const block = downloadItem.slice(at, downloadItem.indexOf('}', at));
    expect(block).toMatch(/background-color: var\(--color-overlay-neutral\)/);
    expect(block).toMatch(/color: var\(--color-text-secondary\)/);
    expect(block).not.toMatch(/#[0-9a-fA-F]{3,8}/);
  });

  it('正控制：无默认值的判据、把文案写两遍、硬编码色都能被抓出', () => {
    const broken = [
      '<span v-if="task.danmakuPrefetch" class="danmaku-chip">弹幕已存</span>',
      '<span>弹幕已存</span>',
      '.danmaku-chip { background-color: #2c2f36; color: #9aa0a6; }',
    ].join('\n');
    expect(broken).not.toMatch(/danmakuPrefetch\?\.count \?\? 0\) > 0/);
    expect(broken).not.toMatch(/v-if="danmakuStored"/);
    expect(broken.match(/弹幕已存/g)).toHaveLength(2);
    const block = broken.slice(broken.indexOf('.danmaku-chip {'));
    expect(block).toMatch(/#[0-9a-fA-F]{3,8}/);
  });
});
