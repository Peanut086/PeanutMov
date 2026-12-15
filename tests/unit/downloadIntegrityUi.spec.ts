import { mount } from '@vue/test-utils';
import { describe, expect, it, vi } from 'vitest';

import type { DownloadIntegrityMark, DownloadTask } from '@/types';
import DownloadItem from '@/components/download/DownloadItem.vue';
import { buildDownloadRecordGroups } from '@/services/downloadBatch';

vi.mock('@/services/sparkField', () => ({ burstSparks: vi.fn(() => 16) }));

/**
 * B5 的展示面：徽标 + 「不完整」筛选口径。
 *
 * 自检只写标记，用户能不能在几百条记录里找到那条，取决于这两处：
 * 行内 `疑似不完整` 徽标（title 给完整原因）与按 suspect 分组的筛选。
 */

const NOW = 1_700_000_000_000;
const suspectMark: DownloadIntegrityMark = {
  state: 'suspect',
  reason: 'artifact-short',
  artifactBytes: 3 * 1024 * 1024,
  expectedBytes: 10 * 1024 * 1024,
  ratio: 0.3,
  checkedAt: NOW,
};

function task(overrides: Partial<DownloadTask> = {}): DownloadTask {
  return {
    id: 'task-1',
    sourceId: 'demo',
    mediaId: 'demo:m1',
    episodeId: 'demo:m1:e1',
    episodeNumber: 1,
    title: '影片',
    episodeTitle: '第 1 集',
    posterUrl: null,
    url: 'https://cdn.example.com/a.mp4',
    headers: {},
    format: 'mp4',
    quality: '1080p',
    status: 'completed',
    priority: NOW,
    totalBytes: 10 * 1024 * 1024,
    downloadedBytes: 10 * 1024 * 1024,
    speedBps: 0,
    retries: 0,
    maxRetries: 2,
    resumable: true,
    sink: 'filesystem',
    filePath: 'downloads/m1/m1-e1.mp4',
    blobKey: null,
    errorCode: null,
    errorMessage: null,
    createdAt: NOW,
    updatedAt: NOW,
    completedAt: NOW,
    ...overrides,
  };
}

describe('DownloadItem 疑似不完整徽标', () => {
  it('重下中的行不留旧徽标（标记只对 completed 成立）', () => {
    const wrapper = mount(DownloadItem, {
      props: { task: task({ status: 'downloading', integrity: suspectMark }) },
    });
    expect(wrapper.find('[data-test="integrity-chip"]').exists()).toBe(false);
  });

  it('suspect 标记 → 出徽标，title 带完整原因', () => {
    const wrapper = mount(DownloadItem, { props: { task: task({ integrity: suspectMark }) } });
    const chip = wrapper.get('[data-test="integrity-chip"]');
    expect(chip.text()).toBe('疑似不完整');
    expect(chip.attributes('title')).toBe('疑似不完整：仅记录字节的 30%');

    // X-B：:title 触屏与读屏都取不到，同一句话必须有第二条通道；
    // 描述节点是兄弟而非子节点——用例钉着徽标只念「疑似不完整」
    const ref = chip.attributes('aria-describedby');
    expect(ref).toBeTruthy();
    const note = wrapper.find(`[id="${ref}"]`);
    expect(note.exists()).toBe(true);
    expect(note.text()).toBe('疑似不完整：仅记录字节的 30%');
  });

  it('ok 标记 / 未扫过（缺字段）→ 不出徽标', () => {
    expect(mount(DownloadItem, {
      props: { task: task({ integrity: { state: 'ok', checkedAt: NOW } }) },
    }).find('[data-test="integrity-chip"]').exists()).toBe(false);
    expect(mount(DownloadItem, { props: { task: task() } })
      .find('[data-test="integrity-chip"]').exists()).toBe(false);
  });
});

describe('下载记录「不完整」筛选', () => {
  it('按 suspect 分组时只保留自检判为疑似不完整的记录', () => {
    const rows = [
      task({ id: 'bad', integrity: suspectMark }),
      task({ id: 'ok', integrity: { state: 'ok', checkedAt: NOW }, episodeNumber: 2 }),
      task({ id: 'unscanned', episodeNumber: 3 }),
      task({ id: 'stale', status: 'downloading', integrity: suspectMark, episodeNumber: 4 }),
    ];
    const groups = buildDownloadRecordGroups(rows, { filter: 'suspect' });

    expect(groups).toHaveLength(1);
    // 只有「completed + suspect」那条留下；重下中那行的标记描述的是已被替换的旧产物
    expect(groups[0].visibleCount).toBe(1);
    expect(groups[0].completedTasks.map((t) => t.id)).toEqual(['bad']);
    // 总组的 totalCount 不受筛选影响（徽标只减可见项）
    expect(groups[0].totalCount).toBe(4);
  });

  it('没有可疑记录时该筛选返回空组（视图据此隐藏 tab）', () => {
    const rows = [task({ id: 'ok', integrity: { state: 'ok', checkedAt: NOW } }), task({ id: 'unscanned' })];
    expect(buildDownloadRecordGroups(rows, { filter: 'suspect' })).toEqual([]);
    expect(buildDownloadRecordGroups(rows, { filter: 'all' })).toHaveLength(1);
  });
});
