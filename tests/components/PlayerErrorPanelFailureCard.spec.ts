/**
 * 失败卡重画（P-E，设计稿 note 14 / ⑤ 的 `err__k` `err__code` `abtn--go`）
 *
 * 稿子说得很清楚：出口是「全量搬进来」，重画只动**读法**——先说断在哪一段、技术码单独一行、
 * 实心主出口只留一颗。所以这批要钉的不是"多了几个按钮"，而是"一个按钮都没少、
 * 一句话都没编"：
 *
 * 1. 状态词只有两个取值，来自宿主传进来的 `started`（引擎的首帧位），面板自己不猜；
 * 2. 技术行只拼 `code` 与已收敛的明细，缺段不写段，两段都没有时整行不出现（红线 10）；
 * 3. 实心 pill 最多一颗，且必须是第一颗真能改变结果的动作；没有可执行动作时是零颗；
 * 4. 闸门语义原样：`retryable===false` 不渲染重试、倒计时内禁用、旁边那句解释只在禁用时出现。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';

import PlayerErrorPanel from '@/components/player/PlayerErrorPanel.vue';
import type { AppErrorShape, ErrorCode } from '@/types';

function shape(
  code: ErrorCode,
  overrides: Partial<AppErrorShape> = {},
): AppErrorShape {
  return {
    code,
    message: '视频加载失败，请检查网络',
    detail: 'm3u8 首段返回 text/html',
    retryable: true,
    httpStatus: null,
    ...overrides,
  };
}

/** 主出口 = 实心那颗（无 `--ghost`）；稿 `abtn--go` 在现树的对应物 */
function leadsOf(wrapper: ReturnType<typeof mountPanel>) {
  return wrapper
    .findAll('button.pl-cta:not(.pl-cta--ghost)')
    .map((b) => b.text());
}

function mountPanel(overrides: Record<string, unknown> = {}) {
  return mount(PlayerErrorPanel, {
    props: { error: shape('E_HTTP_403', { httpStatus: 403 }), ...overrides },
  });
}

afterEach(() => {
  vi.useRealTimers();
});

describe('状态词先行（稿 err__k）', () => {
  it('出过画再断是「播放中断」，没起来过是「播放失败」', () => {
    expect(mountPanel().get('[data-test="err-kicker"]').text()).toBe('播放失败');
    expect(
      mountPanel({ started: true }).get('[data-test="err-kicker"]').text(),
    ).toBe('播放中断');
  });

  it('面板不许自己判出画没有：没给 started 就是失败，不给第三种说法', () => {
    const wrapper = mountPanel({ started: false, canRetryNative: true });
    const kicker = wrapper.get('[data-test="err-kicker"]');
    expect(kicker.text()).toBe('播放失败');
    // 红点只是锚，结论写在字里：色弱与高对比下不丢信息
    expect(kicker.get('i').attributes('aria-hidden')).toBe('true');
    expect(wrapper.find('[data-test="err-tier"]').exists()).toBe(false);
  });

  it('没有错误形状时，标题不再把状态词念第二遍', () => {
    const wrapper = mount(PlayerErrorPanel, { props: { error: null } });
    expect(wrapper.get('[data-test="err-kicker"]').text()).toBe('播放失败');
    expect(wrapper.get('.pl-err__title').text()).not.toBe('播放失败');
    // 无数据 = 无入口：连错误码都没有时，技术行不许凭空出现
    expect(wrapper.find('[data-test="err-code"]').exists()).toBe(false);
  });
});

describe('技术码单独一行（稿 err__code）', () => {
  it('错误码与明细拼一行，缺的那段不占位', () => {
    expect(mountPanel().get('[data-test="err-code"]').text()).toBe(
      'E_HTTP_403 · m3u8 首段返回 text/html',
    );
    expect(
      mountPanel({ error: shape('E_TIMEOUT', { detail: null }) }).get(
        '[data-test="err-code"]',
      ).text(),
    ).toBe('E_TIMEOUT');
  });

  it('脚本异常原文不进这一行：明细仍走 `sanitizeSourceMessage` 那一套收敛', () => {
    const wrapper = mountPanel({
      error: shape('E_PARSE', { detail: "TypeError: 'data' is not defined" }),
    });
    expect(wrapper.get('[data-test="err-code"]').text()).toBe(
      'E_PARSE · 规则脚本异常（源站问题）',
    );
  });
});

describe('主出口只留一颗（稿 abtn--go）', () => {
  it('默认形状：重试是主出口，线路与返回降级为描边', () => {
    const wrapper = mountPanel();
    expect(leadsOf(wrapper)).toEqual(['重试']);
    expect(wrapper.get('[data-test="switch-line-cta"]').classes()).toContain(
      'pl-cta--ghost',
    );
  });

  it('磁力在前时主出口跟着挪，不许两颗实心并存', () => {
    const wrapper = mountPanel({
      error: shape('E_UNSUPPORTED_FORMAT', {
        message: '磁力链接需用外部下载器/播放器打开',
        detail: 'magnet:?xt=urn:btih:abc',
        reason: 'magnet_link',
      }),
      canRedownload: true,
    });
    expect(leadsOf(wrapper)).toEqual(['用外部应用打开']);
    expect(wrapper.get('[data-test="retry-cta"]').classes()).toContain(
      'pl-cta--ghost',
    );
    // 重新下载本集同样是候选，但主出口已经给了唯一有效的动作
    expect(wrapper.text()).toContain('重新下载本集');
  });

  it('重试被关掉时，重新下载接住主出口；一颗动作都没有就一颗实心都不给', () => {
    expect(
      leadsOf(mountPanel({ error: shape('E_DECODE', { retryable: false }), canRedownload: true })),
    ).toEqual(['重新下载本集']);
    const retreat = mountPanel({ error: shape('E_DECODE', { retryable: false }) });
    expect(leadsOf(retreat)).toEqual([]);
    // 「返回」是退路不是出路：即使它是唯一动作，也不涂品牌色
    expect(retreat.text()).toContain('返回');
  });
});

describe('出口集合只增不减（批次红线）', () => {
  it('全部条件为真时，九个出口都在，链接两条也在', () => {
    const wrapper = mountPanel({
      error: shape('E_UNSUPPORTED_FORMAT', {
        message: '磁力链接需用外部下载器/播放器打开',
        detail: 'magnet:?xt=urn:btih:abc',
        reason: 'magnet_link',
      }),
      canSwitchLine: true,
      canSwitchSource: true,
      canHealthCheck: true,
      canRedownload: true,
      canRetryNative: true,
    });
    const texts = wrapper.findAll('.pl-err__acts button').map((b) => b.text());
    expect(texts).toEqual([
      '用外部应用打开',
      '重新下载本集',
      '重试',
      '用原生引擎重试',
      '换一条线路',
      '换一个源',
      '返回',
    ]);
    expect(wrapper.findAll('.pl-err__links button').map((b) => b.text())).toEqual([
      '去源体检',
      '复制错误信息',
    ]);
  });

  it('线路与源拆成两级说法，点下去的动作与字面一致', async () => {
    const wrapper = mountPanel({ canSwitchSource: true });
    await wrapper.get('[data-test="switch-line-cta"]').trigger('click');
    await wrapper.get('[data-test="switch-source-cta"]').trigger('click');
    expect(wrapper.emitted('switch-line')).toHaveLength(1);
    expect(wrapper.emitted('switch-source')).toHaveLength(1);
  });
});

describe('闸门那一句解释（稿 err__links 的 tip）', () => {
  it('倒计时内禁用并解释承诺；归零后那句话跟着消失', async () => {
    vi.useFakeTimers();
    const wrapper = mountPanel({
      error: shape('E_SOURCE_BUSY', { retryAfterMs: 5_000, message: '该源正忙，上一次调用还没跑完' }),
    });
    expect(wrapper.get('[data-test="retry-cta"]').attributes('disabled')).toBeDefined();
    expect(wrapper.get('[data-test="err-gate-tip"]').text()).toContain('自动重试一次');

    await vi.advanceTimersByTimeAsync(5_500);
    expect(wrapper.find('[data-test="err-gate-tip"]').exists()).toBe(false);
    expect(wrapper.emitted('retry')).toHaveLength(1);
  });

  it('正控制：不受闸门约束的错误没有那句解释（不许常驻一行假提示）', () => {
    expect(mountPanel().find('[data-test="err-gate-tip"]').exists()).toBe(false);
  });
});
