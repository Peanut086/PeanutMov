/**
 * 版本面板的判死角标接线（PL-03 批次 D / 决策 V1）：`VersionSheet.vue`。
 *
 * 判定本身在 `tests/player/playbackCapability.spec.ts`（纯函数），嗅探预算与 IO 闸门在
 * `tests/services/playbackLocatorService.spec.ts`（真 IndexedDB）。这里只钉界面这三条：
 *
 * 1. 角标**只跟着 `unplayable`**：`unknown` 与未判定（超预算/读头失败）一律不渲染，
 *    否则「不知道」又在界面上被画成了「不行」；
 * 2. 判死档**不禁用按钮**——与「文件已缺失 / 需重新授权」不同，那是确定性 IO 失败；
 *    嗅探只有 8 个预算且可能误判，点一次拿到的是秒级准确结论而不是白等元数据超时；
 * 3. 角标文案来自 `capabilityBadgeOf` 这一处，面板不自己拼第二套措辞。
 */
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ listWorkVersions: vi.fn() }));

vi.mock('@/services/playbackLocatorService', () => ({ playbackLocatorService: mocks }));

// 与 `SubtitleSheetCorrections.spec.ts` 同一手法：`BottomSheet` 把内容 teleport 到 body 还带进出场
// 动画，与这里要验的角标无关，换成透传桩直接读组件自身的 DOM。
const SHEET_STUB = {
  props: ['modelValue', 'title'],
  template: '<div class="sheet"><slot /></div>',
};

import VersionSheet from '@/components/library/VersionSheet.vue';
import type { PlaybackCapabilityAssessment } from '@/types';
import type { PlaybackVersion, WorkEpisodeVersions } from '@/types/playbackLocator';

function capability(over: Partial<PlaybackCapabilityAssessment> = {}): PlaybackCapabilityAssessment {
  return {
    verdict: 'unplayable',
    reason: 'container_unsupported',
    action: 'remux',
    container: 'avi',
    evidence: 'head',
    platform: 'web',
    ...over,
  };
}

function version(id: string, name: string, over: Partial<PlaybackVersion> = {}): PlaybackVersion {
  return {
    versionId: id,
    fileId: id,
    label: name,
    size: 1024 * 1024 * 1024,
    mtimeMs: null,
    resolution: '1080p',
    codec: null,
    availability: 'available',
    hasSidecar: false,
    preferred: false,
    ...over,
  };
}

async function openWith(versions: PlaybackVersion[]): Promise<ReturnType<typeof mount>> {
  mocks.listWorkVersions.mockResolvedValue([
    { episodeKey: 'movie', label: '正片', versions },
  ] satisfies WorkEpisodeVersions[]);
  const wrapper = mount(VersionSheet, {
    props: { modelValue: true, workId: 'lw:1', title: '测试作品' },
    global: { plugins: [createPinia()], stubs: { BottomSheet: SHEET_STUB } },
  });
  await flushPromises();
  return wrapper;
}

function factsOf(wrapper: ReturnType<typeof mount>, name: string): string {
  const row = wrapper.findAll('.version-sheet__version').find((b) => b.find('.version-sheet__name').text() === name);
  return row?.find('.version-sheet__facts').text() ?? '';
}

describe('VersionSheet · 容器判死角标', () => {
  beforeEach(() => {
    // 弹层用 pinia 记叠层，脱离 app 上下文的取值也要有活动实例
    setActivePinia(createPinia());
    mocks.listWorkVersions.mockReset();
  });

  it('判死的版本挂角标，未判定与「不知道」不挂', async () => {
    const wrapper = await openWith([
      version('f1', 'x.avi', { capability: capability() }),
      version('f2', 'y.mkv', { capability: capability({ verdict: 'unknown', reason: 'device_capability_unknown', container: 'mkv', action: 'try' }) }),
      version('f3', 'z.mp4'),
      version('f4', 'w.avi', { capability: null }),
    ]);
    expect(factsOf(wrapper, 'x.avi')).toContain('网页端播不了');
    expect(factsOf(wrapper, 'y.mkv')).not.toContain('网页端播不了');
    expect(factsOf(wrapper, 'y.mkv')).not.toContain('本机解不开');
    // 超预算/读头失败：既没有角标，也不该出现「未判定」这类占位字样
    expect(factsOf(wrapper, 'z.mp4')).not.toContain('网页端播不了');
    expect(factsOf(wrapper, 'z.mp4')).not.toContain('本机解不开');
    expect(factsOf(wrapper, 'w.avi')).not.toContain('网页端播不了');
  });

  it('判死档仍可点：只有缺失与需授权才禁用', async () => {
    const wrapper = await openWith([
      version('f1', 'x.avi', { capability: capability({ platform: 'android_native' }) }),
      version('f2', 'gone.mkv', { availability: 'missing' }),
      version('f3', 'locked.mkv', { availability: 'permission_required' }),
    ]);
    const clickable = wrapper.findAll('.version-sheet__version').filter((b) => !(b.element as HTMLButtonElement).disabled);
    expect(clickable).toHaveLength(1);
    expect(clickable[0]!.find('.version-sheet__name').text()).toBe('x.avi');
    expect(factsOf(wrapper, 'x.avi')).toContain('本机解不开');
    expect(factsOf(wrapper, 'gone.mkv')).toContain('文件已缺失');
    expect(factsOf(wrapper, 'locked.mkv')).toContain('需重新授权');
    // 点了仍然把选择抛出去（由起播闸门给结论，面板不自己吞）
    await clickable[0]!.trigger('click');
    expect(wrapper.emitted('select')?.[0]?.[0]).toEqual({ workId: 'lw:1', episodeKey: 'movie', versionId: 'f1' });
  });

  it('角标不承诺应用内转封装（决策 U3：没有 remux 入口）', async () => {
    const wrapper = await openWith([version('f1', 'x.ts', { capability: capability({ container: 'ts' }) })]);
    expect(wrapper.text()).not.toContain('转封装');
    expect(wrapper.findAll('.version-sheet__version').length).toBe(1);
  });
});
