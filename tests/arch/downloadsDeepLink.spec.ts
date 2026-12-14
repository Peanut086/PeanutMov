/**
 * 下载页深链的结构守卫（D-F，设计稿 note 2251/2252/2253/2254）
 *
 * 这一批改的是「跳转的两端」：详情页回执、设置页入口、Tab 角标写落点，下载页兑现落点。
 * 两端各自都对、拼起来却是断的——所以行为用例（`tests/components/DownloadsView.spec.ts`）
 * 之外还要有源码形态守卫：任何一端换写法把契约拆了，这里就红。
 *
 * 1. **下载页真的读 query**：`?filter=` 必须经 `parseDownloadRecordFilter`（认不得就不改），
 *    且入口裁决排在数据到手之后（列表还没载入就筛，首帧会先铺全量再收起）。
 * 2. **锚点两头同键**：定位靠 `data-task-row`，属性名改了任一侧，深链就静默失效。
 * 3. **动效可降级**：滚动必须带 reduced-motion 分支（全站滚动同一规矩）。
 * 4. **回执带落点**：详情页两条「查看下载」共用一个 `gotoQueue`，落点带 `filter` + `taskId`，
 *    不许退回裸 `push('/downloads')`（note 2254 明确说不要只落在页首）。
 * 5. **角标一个口径**：Tab 角标与「进行中」页签同数（都取 `countDownloadRecords`），
 *    并且读数要进 `aria-label`——视觉角标是 `aria-hidden` 的，读屏拿不到就等于没报。
 *
 * 每条扫描都配正控制：同一套函数必须能在人造文本里抓到违规，防止正则退化成永真断言。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

// happy-dom 下 import.meta.url 不是 file: 协议，取进程工作目录（vitest 以仓库根启动）。
const ROOT = process.cwd();
const read = (...parts: string[]) => readFileSync(join(ROOT, ...parts), 'utf8');

/** HTML/JS 注释里写满了「不放」「不读」这类散文，扫描前摘掉，免得假绿 */
function stripComments(text: string): string {
  return text
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

const downloadsView = stripComments(read('src', 'views', 'DownloadsView.vue'));
const downloadItem = stripComments(read('src', 'components', 'download', 'DownloadItem.vue'));
const detailView = stripComments(read('src', 'views', 'DetailView.vue'));
const settingsView = stripComments(read('src', 'views', 'SettingsView.vue'));
const tabBar = stripComments(read('src', 'components', 'layout', 'AppTabBar.vue'));

/** onMounted 的函数体：入口裁决必须排在这里面 */
function onMountedBody(text: string): string {
  const at = text.indexOf('onMounted(');
  return at < 0 ? '' : text.slice(at, text.indexOf('});', at));
}

const RECEIPT_LABEL = /label:\s*'查看下载'/g;

describe('D-F① 下载页读路由参数并按参数落页签', () => {
  it('filter 走 parseDownloadRecordFilter，不用裸字符串比对', () => {
    expect(downloadsView).toMatch(/parseDownloadRecordFilter\(route\.query\.filter\)/);
    expect(downloadsView).not.toMatch(/route\.query\.filter\s*===\s*['"]/);
  });

  it('taskId 从 query 取，且取字符串而不是直接当选择器用', () => {
    expect(downloadsView).toMatch(/typeof route\.query\.taskId === 'string'/);
    // 参数是外部可控输入，拼进 querySelector 等于把选择器交给 URL
    expect(downloadsView).not.toMatch(/querySelector\w*\(\s*`?\[data-task-row="\$\{/);
  });

  it('入口裁决排在 onMounted 里（数据到手之后）', () => {
    expect(onMountedBody(downloadsView)).toMatch(/await applyRouteEntry\(\)/);
  });

  it('定位后按 data-task-row 找行，组件侧确实在挂这个锚点', () => {
    expect(downloadsView).toMatch(/querySelectorAll\('\[data-task-row\]'\)/);
    expect(downloadItem).toMatch(/:data-task-row="task\.id"/);
  });

  it('滚动带 reduced-motion 降级分支', () => {
    expect(downloadsView).toMatch(/scrollIntoView\(\{[^}]*behavior:\s*prefersReducedMotion\(\)\s*\?\s*'auto'\s*:\s*'smooth'/);
  });

  it('正控制：人造的裸 push / 拼选择器 / 无降级写法都能被抓出', () => {
    const broken = [
      'if (route.query.filter === "done") filter.value = "all";',
      'const row = document.querySelector(`[data-task-row="${taskId}"]`);',
      'onMounted(async () => { await downloads.load(); });',
      'row.scrollIntoView({ block: "center", behavior: "smooth" });',
    ].join('\n');
    expect(broken).toMatch(/route\.query\.filter\s*===\s*['"]/);
    expect(broken).toMatch(/querySelector\w*\(\s*`?\[data-task-row="\$\{/);
    expect(onMountedBody(broken)).not.toMatch(/await applyRouteEntry\(\)/);
    expect(broken).not.toMatch(/scrollIntoView\(\{[^}]*behavior:\s*prefersReducedMotion\(\)\s*\?\s*'auto'\s*:\s*'smooth'/);
  });
});

describe('D-F② 详情页回执把落点写进跳转', () => {
  it('两条「查看下载」都指向同一个 gotoQueue（口径不留两份）', () => {
    expect(detailView.match(RECEIPT_LABEL)).toHaveLength(2);
    expect(detailView).toMatch(/\{\s*label:\s*'查看下载',\s*onClick:\s*gotoQueue\s*\}/);
    expect(detailView.match(/label:\s*'查看下载',\s*onClick:\s*gotoQueue/g)).toHaveLength(2);
  });

  it('gotoQueue 带 filter 与可选 taskId，不再是裸路径', () => {
    const at = detailView.indexOf('const gotoQueue');
    expect(at).toBeGreaterThan(-1);
    const body = detailView.slice(at, detailView.indexOf('};', at));
    expect(body).toMatch(/path:\s*'\/downloads'/);
    expect(body).toMatch(/query:\s*\{\s*filter:\s*'active'/);
    expect(body).toMatch(/taskId:\s*created\[0\]\.id/);
  });

  it('正控制：只 push 裸路径的旧写法判得出缺参数', () => {
    const broken = "const gotoQueue = () => { void router.push('/downloads'); };";
    const body = broken.slice(broken.indexOf('const gotoQueue'), broken.lastIndexOf('};') + 2);
    expect(body).not.toMatch(/query:\s*\{\s*filter:\s*'active'/);
    expect(body).not.toMatch(/taskId:\s*created\[0\]\.id/);
  });
});

describe('D-F③ 设置页「下载占用」有去下载记录的入口', () => {
  it('入口存在且带 filter，落点不是空白页首', () => {
    expect(settingsView).toMatch(/go\('\/downloads\?filter=[a-z]+'\)/);
    expect(settingsView).toMatch(/去下载记录/);
  });

  it('正控制：只写路径不给 filter 时判得出', () => {
    expect("go('/downloads')").not.toMatch(/go\('\/downloads\?filter=[a-z]+'\)/);
  });
});

describe('D-F④ Tab 角标与「进行中」页签同数、且可读', () => {
  it('角标取 countDownloadRecords 的口径，不再手加三个状态', () => {
    expect(tabBar).toMatch(/countDownloadRecords\(downloads\.tasks\)\.active/);
    expect(tabBar).not.toMatch(/downloading\s*\+\s*\w+\.queued/);
  });

  it('读数进 aria-label（视觉角标是 aria-hidden 的，读屏只能从这里拿）', () => {
    expect(tabBar).toMatch(/:aria-label="[\s\S]{0,160}下载，进行中 \$\{pendingCount\} 项/);
    expect(tabBar).toMatch(/class="tabbar__badge"[\s\S]{0,80}aria-hidden="true"/);
  });

  it('正控制：手写求和与无标签按钮都能被抓出', () => {
    const broken = 'const pendingCount = computed(() => s.downloading + s.queued + s.paused);';
    const bareButton = '<button class="tabbar__item" @click="go(tab)"><span class="tabbar__badge" aria-hidden="true">3</span></button>';
    expect(broken).toMatch(/downloading\s*\+\s*\w+\.queued/);
    expect(bareButton).not.toMatch(/:aria-label="[\s\S]{0,160}下载，进行中 \$\{pendingCount\} 项/);
  });
});
