/**
 * A7② 页面级回归：搜索命中 N 条，日志列表就渲染 N 行（验收口径「搜 5 条显示 5 条」）。
 *
 * 关键时序正是旧缺陷的触发条件：日志条目要等轮询才落地，列表容器挂在
 * `filteredEntries.length > 0` 的 v-else 分支里——首次挂载时容器不存在，旧实现只在
 * onMounted 测一次视口高（拿到 null）→ `viewportH` 恒为 0 → 窗口恒空 →
 * 命中 5 条也一行不出，只剩计数条在喊「5 条」。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';

import { parseLogText } from '@/shared/logLine';

const VIEWPORT_H = 600;

/** 12 条里 5 条含「片头」，2 条是 E 级——分别用于关键字命中与级别过滤断言 */
const TEXT = [
  '2026-12-01 10:00:01.001 I [JS] skipmark: 载入片头标记',
  '2026-12-01 10:00:02.001 I [JS] library: 搜索扇出完成',
  '2026-12-01 10:00:03.001 E [JS] db: withTx 事务已提前结束（片头）',
  '2026-12-01 10:00:04.001 I [JS] player: 首帧就绪',
  '2026-12-01 10:00:05.001 W [JS] skipmark: 片头投影置信度不足',
  '2026-12-01 10:00:06.001 I [JS] download: 分片续传',
  '2026-12-01 10:00:07.001 E [JS] netdisk: 登录态失效',
  '2026-12-01 10:00:08.001 I [JS] skipmark: 用户标记片头结束',
  '2026-12-01 10:00:09.001 I [JS] theme: 取色完成',
  '2026-12-01 10:00:10.001 I [JS] history: 续播位置落盘',
  '2026-12-01 10:00:11.001 I [JS] skipmark: 片头起点校准就绪',
  '2026-12-01 10:00:12.001 I [JS] cast: 设备列表刷新',
].join('\n');

const BUFFER = parseLogText(TEXT, 'app.log', 0).map((e, i) => ({ ...e, id: String(i + 1) }));

vi.mock('@/shared/logBus', () => ({
  getBuffer: () => BUFFER,
  clearBuffer: () => {},
}));

vi.mock('@/native/logs', () => ({
  logApi: {
    getStatus: async () => ({ enabled: true, fileCount: 0, totalBytes: 0, retentionDays: 7 }),
    listFiles: async () => [],
    readRange: async () => ({ text: '', offset: 0, eof: true, byteOffset: 0 }),
    readTail: async () => ({ text: '', file: '', offset: 0, reset: false }),
    getCrashEvents: async () => [],
    getCrashDetail: async () => null,
    setEnabled: async () => true,
    clearAll: async () => {},
    export: async () => ({ path: '' }),
    exportCrashEvent: async () => ({ path: '' }),
    appendLogs: async () => {},
  },
  restoreLogLevel: async () => {},
}));

vi.mock('@/stores/uiStore', () => ({
  useUiStore: () => ({ toast: vi.fn() }),
}));

vi.mock('@capacitor/share', () => ({
  Share: { share: async () => ({}) },
}));

import LogsView from '@/views/LogsView.vue';

beforeEach(() => {
  // happy-dom 不做布局：固定元素高度，等价于真机上「容器可见且有视口高」。
  //  afterEach 删掉，用例之间不互相残留（视口测不到就是 0 行，正是被断言的行为）。
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get: () => VIEWPORT_H,
  });
});

afterEach(() => {
  delete (HTMLElement.prototype as { clientHeight?: unknown }).clientHeight;
});

/** 打开日志页并等到轮询把 logBus 缓冲灌进列表（容器此刻才第一次进 DOM） */
async function openLogsPage() {
  const wrapper = mount(LogsView, { shallow: true });
  await flushPromises();
  await vi.waitFor(() => expect(wrapper.findAll('.log-entry').length).toBeGreaterThan(0));
  return wrapper;
}

describe('LogsView 搜索命中与渲染同源（A7②）', () => {
  it('无关键字时全量 12 条都渲染', async () => {
    const wrapper = await openLogsPage();
    expect(wrapper.findAll('.log-entry')).toHaveLength(12);
  });

  it('搜「片头」命中 5 条：列表出 5 行且逐行都含关键字，计数条显示 5', async () => {
    const wrapper = await openLogsPage();
    await wrapper.find('input.logs-filter__search').setValue('片头');
    await flushPromises();

    const rows = wrapper.findAll('.log-entry').map((r) => r.text());
    expect(rows).toHaveLength(5);
    expect(rows.every((t) => t.includes('片头'))).toBe(true);
    expect(wrapper.find('.logs-toolbar__match').text()).toContain('/5');
  });

  it('命中归零再恢复、级别过滤切换，都不留空窗口', async () => {
    const wrapper = await openLogsPage();
    await wrapper.find('input.logs-filter__search').setValue('片头');
    await flushPromises();
    expect(wrapper.findAll('.log-entry')).toHaveLength(5);

    await wrapper.find('input.logs-filter__search').setValue('查无此词');
    await flushPromises();
    expect(wrapper.findAll('.log-entry')).toHaveLength(0);
    expect(wrapper.find('.logs-empty').exists()).toBe(true);

    await wrapper.find('input.logs-filter__search').setValue('');
    await flushPromises();
    expect(wrapper.findAll('.log-entry')).toHaveLength(12);

    await wrapper.findAll('.logs-filter__chip')[2].trigger('click');
    await flushPromises();
    expect(wrapper.findAll('.log-entry')).toHaveLength(2);
  });
});
