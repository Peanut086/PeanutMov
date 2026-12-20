/**
 * 字幕修正的记忆接线（MD-04 批次 D，`usePlayerController` 这一跳）
 *
 * 服务层管「怎么存」、面板管「怎么说」、SubtitleManager 管「怎么解」，中间这一跳最容易断：
 * - 记忆必须在 `setSubtitle` **之后**下发（编码档只有落在当前激活轨上才会触发重解重载）；
 * - 同一档位不重复下发（换档等于重解，白付一次取数与解码）；
 * - 落库失败要 Toast 但本次会话的修正照样生效（「这次看清楚字」优先于「记住与否」）；
 * - 没有稳定 `bindingKey` 的轨不落盘（宁可不记，也不能把判断安到别人头上）；
 * - 「其余按此编码」逐条走单条路径、跳过当前轨，不把批量失败折叠成一句「部分成功」。
 *
 * `PlayerController` 与 `subtitlePrefsService` 整体打桩：这里核的是接线的顺序与条件，
 * 解码规则与落盘规则各有自己的用例（`tests/player/subtitleCorrections.spec.ts` /
 * `tests/services/subtitlePrefsService.spec.ts`）。
 */
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h } from 'vue';

import type { SubtitleCharset } from '@/player/subtitleCodec';
import type { SubtitleTrack } from '@/types';

type Api = ReturnType<typeof usePlayerController>;

interface Calls {
  charset: Array<[string, SubtitleCharset | null]>;
  offset: Array<[string, number | null]>;
  select: Array<string | null>;
  /** 双语副轨（X11）与上面几个口共用一条时序：副轨要求「先下发修正再激活」，顺序反了就得看得见 */
  seq: string[];
  overrides: Map<string, SubtitleCharset | null>;
  tracks: SubtitleTrack[];
  /** 指定档位模拟"解不出对白"（SubtitleManager 会抛 E_PARSE） */
  rejects: SubtitleCharset | null;
}

const stub = vi.hoisted(() => ({
  calls: null as unknown as Calls,
  prefs: {} as Record<string, { charset: SubtitleCharset | null; offsetSec: number | null }>,
  toast: vi.fn(),
  persistCharset: vi.fn(),
  persistOffset: vi.fn(),
  loadPrefs: vi.fn(),
}));

vi.mock('@/shared/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('@/stores/uiStore', () => ({ useUiStore: () => ({ toast: stub.toast }) }));

vi.mock('@/services/subtitlePrefsService', () => ({
  ensureSubtitlePrefsLoaded: () => stub.loadPrefs(),
  isPersistable: (key: string | undefined | null) => typeof key === 'string' && key.length > 0,
  prefsOf: (key: string | undefined | null) =>
    (key ? stub.prefs[key] : undefined) ?? { charset: null, offsetSec: null },
  setSubtitleCharsetPref: (key: string, charset: SubtitleCharset | null) =>
    stub.persistCharset(key, charset),
  setSubtitleOffsetPref: (key: string, offsetSec: number | null) =>
    stub.persistOffset(key, offsetSec),
}));

vi.mock('@/player/PlayerController', () => {
  class FakePlayerController {
    on(): () => void {
      return () => {};
    }

    mount(): void {}

    destroy(): void {}

    setRate(): void {}

    setVolume(): void {}

    setResizeMode(): void {}

    setSubtitleOffset(): void {}

    setBackgroundPlayback(): void {}

    flushProgress(): Promise<void> {
      return Promise.resolve();
    }

    getSubtitleTracks(): SubtitleTrack[] {
      return stub.calls.tracks;
    }

    getSubtitleCharsetOverride(id: string): SubtitleCharset | null {
      return stub.calls.overrides.get(id) ?? null;
    }

    setSubtitle(id: string | null): Promise<void> {
      stub.calls.select.push(id);
      stub.calls.seq.push(`select:${id}`);
      return Promise.resolve();
    }

    /** 双语副轨（X11）：与主轨同一个「失败也同步」的收口，这里只记调用次序 */
    setSecondarySubtitle(id: string | null): Promise<void> {
      stub.calls.seq.push(`secondary:${id}`);
      return Promise.resolve();
    }

    setSubtitleCharset(id: string, charset: SubtitleCharset | null): Promise<void> {
      stub.calls.charset.push([id, charset]);
      stub.calls.seq.push(`charset:${id}=${charset}`);
      if (charset && charset === stub.calls.rejects) {
        return Promise.reject(new AppError('E_PARSE', '按你指定的编码没解出对白'));
      }
      stub.calls.overrides.set(id, charset);
      return Promise.resolve();
    }

    setSubtitleTrackOffset(id: string, offsetSec: number | null): void {
      stub.calls.offset.push([id, offsetSec]);
      stub.calls.seq.push(`offset:${id}=${offsetSec}`);
    }
  }
  return { PlayerController: FakePlayerController };
});

import { usePlayerController } from '@/composables/usePlayerController';
import { usePlayerStore } from '@/stores/playerStore';
import { AppError } from '@/shared/errors';

const track = (overrides: Partial<SubtitleTrack> = {}): SubtitleTrack => ({
  id: 'downloaded:t1:zh',
  label: '中文',
  lang: 'zh',
  url: 'blob:x',
  format: 'vtt',
  source: 'downloaded',
  bindingKey: 'downloaded:t1:zh',
  ...overrides,
});

const wrappers: ReturnType<typeof mount>[] = [];

/** 挂载播放页组合式函数并返回其对外 API（控制器桩已就位，无需真引擎） */
function setup(tracks: SubtitleTrack[]): Api {
  stub.calls = {
    charset: [],
    offset: [],
    select: [],
    seq: [],
    overrides: new Map(),
    tracks,
    rejects: null,
  };
  const box: { api: Api | null } = { api: null };
  const wrapper = mount(
    defineComponent({
      setup() {
        const created = usePlayerController({
          saveProgress: vi.fn().mockResolvedValue(undefined),
          describe: () => ({
            sourceId: 'src-1',
            mediaId: 'src-1:m1',
            episodeId: 'src-1:m1:e1',
            episodeNumber: 1,
            title: '士兵突击',
            posterUrl: null,
            totalEpisodes: 30,
          }),
          subtitle: {
            size: 'medium',
            color: 'white',
            background: 'black',
            offsetSec: 0,
            preferredLang: null,
          },
          defaultRate: 1 as never,
          autoPlayNext: false,
          backgroundPlayback: false,
          resizeMode: 'contain',
          longPressRate: 2 as never,
        });
        created.createController(document.createElement('div'));
        box.api = created;
        return () => h('div');
      },
    }),
  );
  wrappers.push(wrapper);
  if (!box.api) throw new Error('播放页组合式函数未初始化');
  return box.api;
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

beforeEach(() => {
  setActivePinia(createPinia());
  stub.prefs = {};
  stub.toast.mockReset();
  stub.persistCharset.mockReset().mockResolvedValue(undefined);
  stub.persistOffset.mockReset().mockResolvedValue(undefined);
  stub.loadPrefs.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  wrappers.splice(0).forEach((wrapper) => wrapper.unmount());
});

describe('usePlayerController 的字幕修正下发（MD-04 批次 D）', () => {
  it('选中带记忆的轨：先激活再按记忆下发编码与独立偏移', async () => {
    const api = setup([track({ id: 'a' }), track({ id: 'b', label: '英文', bindingKey: 'kb' })]);
    stub.prefs.kb = { charset: 'gb18030', offsetSec: 12 };

    await api.selectSubtitle('b');

    expect(stub.calls.select).toEqual(['b']);
    // 顺序是硬要求：编码档落在尚未激活的轨上不会触发重解重载，界面就会写着"已按 GB18030"而画面是旧的
    expect(stub.calls.charset).toEqual([['b', 'gb18030']]);
    expect(stub.calls.offset).toEqual([['b', 12]]);
    // 应用记忆不等于改写记忆
    expect(stub.persistCharset).not.toHaveBeenCalled();
    expect(stub.persistOffset).not.toHaveBeenCalled();
  });

  it('副轨：修正要在激活前下发（副轨还没进槽，激活时才认这份手选档）', async () => {
    const api = setup([track({ id: 'a' }), track({ id: 'b', label: '英文', bindingKey: 'kb' })]);
    stub.prefs.kb = { charset: 'gb18030', offsetSec: 12 };

    await api.selectSecondarySubtitle('b');

    // 与主轨那条顺序相反：主轨要「先激活再下发」才会触发重解；副轨此刻谁都不是，
    // 下发只是把档位记在 id 上，随后 `setSecondary` 的懒加载才按这份手选档取字节
    expect(stub.calls.seq).toEqual(['charset:b=gb18030', 'offset:b=12', 'secondary:b']);
    expect(stub.calls.select).toEqual([]);
    expect(stub.persistCharset).not.toHaveBeenCalled();
  });

  it('记忆里已是当前档位 → 不再重解一遍', async () => {
    const api = setup([track({ id: 'b', bindingKey: 'kb' })]);
    stub.calls.overrides.set('b', 'gb18030');
    stub.prefs.kb = { charset: 'gb18030', offsetSec: null };

    await api.selectSubtitle('b');

    expect(stub.calls.charset).toEqual([]);
    expect(stub.calls.offset).toEqual([]);
  });

  it('这条没有记忆 → 什么都不下发（首看不能被空档位触发重解）', async () => {
    const api = setup([track({ id: 'b', bindingKey: 'kb' })]);

    await api.selectSubtitle('b');

    expect(stub.calls.charset).toEqual([]);
    expect(stub.calls.offset).toEqual([]);
    expect(stub.persistCharset).not.toHaveBeenCalled();
  });

  it('用户改编码：先落记忆再下发；落库失败照样生效并 Toast', async () => {
    const api = setup([track({ id: 'b', bindingKey: 'kb' })]);
    stub.persistCharset.mockRejectedValueOnce(
      new AppError('E_DB', '字幕修正未能保存'),
    );

    await api.setSubtitleCharset('b', 'big5');

    expect(stub.persistCharset).toHaveBeenCalledWith('kb', 'big5');
    expect(stub.calls.charset).toEqual([['b', 'big5']]);
    expect(stub.toast).toHaveBeenCalledWith('字幕修正未能保存', 'error');
  });

  it('手选档解不动 → 记忆里那一档跟着撤掉，不留「库写着 big5、界面显示自动」', async () => {
    const api = setup([track({ id: 'b', bindingKey: 'kb' })]);
    stub.calls.rejects = 'big5';

    await api.setSubtitleCharset('b', 'big5');

    expect(stub.calls.charset).toEqual([['b', 'big5']]);
    expect(stub.persistCharset).toHaveBeenNthCalledWith(1, 'kb', 'big5');
    // 播放器撤销了这档，记忆必须跟着撤，否则下次进播放页又撞同一次失败
    expect(stub.persistCharset).toHaveBeenNthCalledWith(2, 'kb', null);
    expect(stub.toast).toHaveBeenCalledWith('按你指定的编码没解出对白', 'error');
  });

  it('轨没有稳定身份 → 会话内生效但不落盘', async () => {
    const api = setup([track({ id: 'local:1', bindingKey: undefined, source: 'local' })]);

    await api.setSubtitleCharset('local:1', 'gbk');
    await api.setTrackSubtitleOffset('local:1', 4);

    expect(stub.calls.charset).toEqual([['local:1', 'gbk']]);
    expect(stub.calls.offset).toEqual([['local:1', 4]]);
    expect(stub.persistCharset).not.toHaveBeenCalled();
    expect(stub.persistOffset).not.toHaveBeenCalled();
    expect(stub.toast).not.toHaveBeenCalled();
  });

  it('改独立偏移：播放器先行，按 bindingKey 落盘；null = 撤销该字段', async () => {
    const api = setup([track({ id: 'b', bindingKey: 'kb' })]);

    await api.setTrackSubtitleOffset('b', -7);
    expect(stub.calls.offset).toEqual([['b', -7]]);
    expect(stub.persistOffset).toHaveBeenCalledWith('kb', -7);

    await api.setTrackSubtitleOffset('b', null);
    expect(stub.calls.offset).toEqual([
      ['b', -7],
      ['b', null],
    ]);
    expect(stub.persistOffset).toHaveBeenLastCalledWith('kb', null);
  });

  it('偏移落库失败要让用户看见（面板显示"已记住"而库里没有，比没记更糟）', async () => {
    const api = setup([track({ id: 'b', bindingKey: 'kb' })]);
    stub.persistOffset.mockRejectedValueOnce(
      new AppError('E_DB', '字幕修正未能保存'),
    );

    await api.setTrackSubtitleOffset('b', 3);

    expect(stub.calls.offset).toEqual([['b', 3]]);
    expect(stub.toast).toHaveBeenCalledWith('字幕修正未能保存', 'error');
  });

  it('手选档解不出对白 → 把播放器的判词念给用户，而不是"保存失败"', async () => {
    const api = setup([track({ id: 'b', bindingKey: 'kb' })]);
    stub.calls.rejects = 'big5';

    await api.setSubtitleCharset('b', 'big5');

    expect(stub.calls.select).toEqual([]);
    expect(stub.toast).toHaveBeenCalledWith('按你指定的编码没解出对白', 'error');
  });

  it('「其余按此编码」跳过当前轨，逐条各自落盘（决策 U3 的批量档）', async () => {
    const api = setup([
      track({ id: 'a', bindingKey: 'ka' }),
      track({ id: 'b', bindingKey: 'kb' }),
      track({ id: 'c', bindingKey: 'kc' }),
    ]);
    await api.selectSubtitle('a');
    // 桩控制器不发 `subtitlechange`，激活态得由 store 侧补上（真链路由事件回写）
    usePlayerStore().patch({ activeSubtitleId: 'a' });
    stub.calls.charset.length = 0;
    stub.persistCharset.mockClear();

    await api.applySubtitleCharsetToOthers('gb18030');

    expect(stub.calls.charset).toEqual([
      ['b', 'gb18030'],
      ['c', 'gb18030'],
    ]);
    expect(stub.persistCharset.mock.calls.map((call) => call[0])).toEqual(['kb', 'kc']);
  });

  it('批量套档中途一条解不动，其余照样处理完（不折叠成一句"部分成功"）', async () => {
    const api = setup([
      track({ id: 'a', bindingKey: 'ka' }),
      track({ id: 'b', bindingKey: 'kb' }),
      track({ id: 'c', bindingKey: 'kc' }),
    ]);
    await api.selectSubtitle('a');
    usePlayerStore().patch({ activeSubtitleId: 'a' });
    stub.calls.rejects = 'big5';
    stub.calls.charset.length = 0;

    await api.applySubtitleCharsetToOthers('big5');

    expect(stub.calls.charset).toEqual([
      ['b', 'big5'],
      ['c', 'big5'],
    ]);
    // 两条各报一次：用户要知道是哪条没解动，而不是"批量操作部分失败"
    expect(stub.toast).toHaveBeenCalledTimes(2);
  });

  it('读库还没回来时用户先点了字幕 → 当场按记忆下发，回读完成不再重解一遍', async () => {
    let resolveLoaded: () => void = () => {};
    stub.loadPrefs.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveLoaded = resolve;
      }),
    );
    const api = setup([track({ id: 'b', bindingKey: 'kb' })]);
    stub.prefs.kb = { charset: 'gbk', offsetSec: 20 };

    await api.selectSubtitle('b');
    expect(stub.calls.charset).toEqual([['b', 'gbk']]);
    expect(stub.calls.offset).toEqual([['b', 20]]);

    resolveLoaded();
    await flush();

    // 同一档位重复下发等于白重解一次（面板文案不变，用户却掉帧）
    expect(stub.calls.charset).toEqual([['b', 'gbk']]);
  });

  it('进页面预读记忆：别的链路已挂上字幕时，读库回来补下发一次', async () => {
    let resolveLoaded: () => void = () => {};
    stub.loadPrefs.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveLoaded = resolve;
      }),
    );
    setup([track({ id: 'b', bindingKey: 'kb' })]);
    stub.prefs.kb = { charset: 'gbk', offsetSec: 20 };
    // 模拟续播链路直接写了 store（未经过 selectSubtitle，所以修正还没下发）
    usePlayerStore().patch({ activeSubtitleId: 'b' });

    resolveLoaded();
    await flush();

    expect(stub.calls.charset).toEqual([['b', 'gbk']]);
    expect(stub.calls.offset).toEqual([['b', 20]]);
  });

  it('没有激活字幕时读库回来是 no-op（不给空档位去找轨）', async () => {
    setup([track({ id: 'b', bindingKey: 'kb' })]);
    stub.prefs.kb = { charset: 'gbk', offsetSec: 20 };

    await flush();

    expect(stub.calls.charset).toEqual([]);
    expect(stub.calls.offset).toEqual([]);
  });
});
