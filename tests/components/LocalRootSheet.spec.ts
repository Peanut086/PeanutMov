/**
 * IM-01 本地目录弹层（LocalRootSheet）单测
 *
 * 只替掉最外层的能力桥（`@/native/localFs`），服务与 IndexedDB 都走真实链路：
 * 弹层的价值恰恰在于"它显示的状态就是服务缓存里的状态"，把服务 mock 掉就只剩像素了。
 *
 * 钉住四条界面契约：
 * - 能力缺失是一段解释，不是红色报错，且"添加"禁用（决策：禁用态要说明原因）；
 * - `needs_action` / `revoked` 才给「重新授权」——它在 Web 端要弹系统框，给了也没用的地方不能给；
 * - 移除必须二次确认（删的是用户自己选的目录）；
 * - 达到上限时按钮文案带具体数字。
 *
 * MX-02 再加两条：同一格状态在两端的文案是两件事（Web 的 `revoked` 只能重新指认目录），
 * 以及系统侧残留授权要显形 + 一键清理——清理是不可逆动作，所以只给按钮、绝不自动执行。
 */
import { mount, type VueWrapper } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  supported: true,
  reason: null as string | null,
  probeOk: true,
  pickUri: 'local-fs:片库#pick-1',
  pickCalls: 0,
  pickCancel: false,
  accessCalls: 0,
  /** MX-02 决策 V2：系统台账里残留的授权（真机上 Web 端恒空表，靠这个桩才能画出这一格） */
  persisted: [] as Array<{ uri: string; displayName: string }>,
  releaseCalls: 0,
}));

// 只替 provider：能力文案（LOCAL_FS_CAPABILITY_HINT）必须用真模块那一份，
// 否则「能力缺失要给解释」这条断言测的是自己写的桩字面量。
vi.mock('@/native/localFs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/native/localFs')>();
  return {
    ...actual,
    getLocalFsProvider: () =>
      Promise.resolve({
        capability: async () => ({
          supported: h.supported,
          mode: h.supported ? 'fs-access' : 'none',
          reason: h.reason,
        }),
        pickRoot: async () => {
          h.pickCalls += 1;
          if (h.pickCancel) return null;
          return { uri: h.pickUri, displayName: '片库', handle: null };
        },
        listPersisted: async () => h.persisted,
        release: async (target: { uri: string }) => {
          h.releaseCalls += 1;
          // 放开成功要从台账里消失，否则「清完自己收起来」这条界面结论就没被测到
          h.persisted = h.persisted.filter((item) => item.uri !== target.uri);
        },
        probe: async () =>
          h.probeOk
            ? { ok: true, sampleCount: 5 }
            : { ok: false, code: 'E_PERMISSION_REQUIRED', reason: 'permission_denied', decision: null },
        requestAccess: async () => {
          h.accessCalls += 1;
          return h.probeOk ? 'granted' : 'denied';
        },
      }),
  };
});

const routerPush = vi.hoisted(() => vi.fn());
vi.mock('vue-router', () => ({
  useRouter: () => ({ push: routerPush, back: vi.fn() }),
}));

import { localRootRepo } from '@/db/repositories/localRootRepo';
import LocalRootSheet from '@/components/settings/LocalRootSheet.vue';
import { __resetLocalRootService, localRootIdOf } from '@/services/localRootService';
import { LOCAL_ROOT_MAX_COUNT, LOCAL_ROOT_STALE_CHECK_MS } from '@/shared/constants';
import type { LocalRootRecord, LocalRootState } from '@/types';

import { resetAll } from '../unit/helpers';

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
async function settle(times = 6): Promise<void> {
  for (let i = 0; i < times; i += 1) await flush();
}

/**
 * 等一个条件成立，而不是拍固定拍数。
 *
 * 本文件不 mock 服务层（要的就是「界面 == 缓存」），于是每次挂载都得走一次真实的
 * IndexedDB 打开：全量串行套件里这条链路要排的宏任务比单跑多得多，`settle(6)` 会停在
 * 「正在读取本地目录…」上（2026-12-07 全量实测：单跑绿、全量红，与本批改动无关）。
 * `vi.waitFor` 只改等待方式，断言内容一字不动。
 */
async function until(assertion: () => void): Promise<void> {
  await vi.waitFor(assertion, { timeout: 10_000, interval: 20 });
}

/** 首屏读取结束（转圈消失）后才算挂载完成 */
async function waitLoaded(wrapper: VueWrapper): Promise<void> {
  await until(() => expect(wrapper.find('[role="status"]').exists()).toBe(false));
}

async function seed(
  uri: string,
  state: LocalRootState,
  over: Partial<LocalRootRecord> = {},
): Promise<LocalRootRecord> {
  const record: LocalRootRecord = {
    id: localRootIdOf(uri),
    platform: 'web',
    uri,
    displayName: 'Movies',
    state,
    stateReason: state === 'granted' ? null : 'permission_denied',
    stateCheckedAt: Date.now(),
    lastScanAt: null,
    addedAt: 10,
    updatedAt: 10,
    handle: null,
    ...over,
  };
  await localRootRepo.save(record);
  return record;
}

const wrappers: VueWrapper[] = [];

function mountSheet(): VueWrapper {
  const wrapper = mount(LocalRootSheet, {
    props: { modelValue: true },
    global: {
      stubs: {
        BottomSheet: { props: ['modelValue'], template: '<div class="sheet"><slot /></div>' },
        LoadingSpinner: true,
      },
    },
  });
  wrappers.push(wrapper);
  return wrapper;
}

beforeEach(async () => {
  await resetAll();
  __resetLocalRootService();
  h.supported = true;
  h.reason = null;
  h.probeOk = true;
  h.pickUri = 'local-fs:片库#pick-1';
  h.pickCalls = 0;
  h.pickCancel = false;
  h.accessCalls = 0;
  h.persisted = [];
  h.releaseCalls = 0;
  routerPush.mockReset();
});

afterEach(() => {
  for (const wrapper of wrappers.splice(0)) wrapper.unmount();
});

describe('LocalRootSheet（IM-01）', () => {
  it('空列表给的是引导文案，不是空表', async () => {
    const wrapper = mountSheet();
    await waitLoaded(wrapper);
    expect(wrapper.text()).toContain('还没有添加本地目录');
    expect(wrapper.find('.local-root__unsupported').exists()).toBe(false);
    expect(wrapper.find('.local-root__add').attributes('disabled')).toBeUndefined();
  });

  it('能力缺失：解释性说明 + 添加禁用，且不出红色报错', async () => {
    h.supported = false;
    h.reason = 'fs_access_api_missing';
    const wrapper = mountSheet();
    await waitLoaded(wrapper);

    expect(wrapper.find('.local-root__unsupported').exists()).toBe(true);
    expect(wrapper.text()).toContain('File System Access API');
    expect(wrapper.find('.local-root__error').exists()).toBe(false);
    expect(wrapper.find('.local-root__add').attributes('disabled')).toBeDefined();
  });

  it('按状态出徽标与动作：granted 不给救回按钮，revoked 给', async () => {
    // addedAt 递增：列表按添加时间升序，别靠 IndexedDB 的主键顺序碰运气
    await seed('local-fs:Movies#ok', 'granted', { addedAt: 10 });
    await seed('local-fs:Download#bad', 'revoked', { displayName: 'Download', addedAt: 20 });
    const wrapper = mountSheet();
    await until(() => expect(wrapper.findAll('.local-root__row')).toHaveLength(2));

    // list() 只读表，探针只在用户点「重新核验」时发生：否则界面会自己把 revoked 洗成 granted
    const rows = wrapper.findAll('.local-root__row');
    expect(rows).toHaveLength(2);
    expect(rows[0]!.text()).toContain('Movies');
    expect(rows[0]!.find('.local-root__badge--ok').exists()).toBe(true);
    expect(rows[0]!.text()).not.toContain('重新授权');
    expect(rows[1]!.find('.local-root__badge--bad').exists()).toBe(true);
    expect(rows[1]!.text()).toContain('重新选择该目录');
    expect(rows[1]!.text()).toContain('上次扫描：未扫描');
  });

  it('MX-02：同一格 revoked 在两端的文案是两件事，Web 还说明数据不会丢', async () => {
    await seed('local-fs:Web#web', 'revoked', { platform: 'web', addedAt: 10 });
    await seed('local-fs:Native#and', 'revoked', { platform: 'android', addedAt: 20 });
    const wrapper = mountSheet();
    await until(() => expect(wrapper.findAll('.local-root__row')).toHaveLength(2));
    const rows = wrapper.findAll('.local-root__row');

    // 原生端 SAF 撤销后只能重新指认目录，本来就没有「点一下就换得回」这档
    expect(rows[1]!.text()).toContain('重新授权');
    expect(rows[1]!.text()).not.toContain('重新选择该目录');
    // Web 端换绑只换句柄：不写这句，用户会以为重选目录等于重来一遍
    expect(rows[0]!.text()).toContain('重新选择该目录');
    expect(rows[0]!.text()).toContain('已扫描出的索引、播放进度与作品归组都会保留');
  });

  it('核验超过 24 小时才提示"可能已过期"，且原因只在非 granted 时显示', async () => {
    await seed('local-fs:A#fresh', 'granted', { stateReason: null, addedAt: 10 });
    await seed('local-fs:B#stale', 'revoked', {
      stateCheckedAt: Date.now() - LOCAL_ROOT_STALE_CHECK_MS - 60_000,
      addedAt: 20,
    });
    const wrapper = mountSheet();
    await until(() => expect(wrapper.findAll('.local-root__row')).toHaveLength(2));
    const rows = wrapper.findAll('.local-root__row');
    expect(rows[0]!.text()).toContain('核验于');
    expect(rows[0]!.text()).not.toContain('可能已过期');
    expect(rows[1]!.text()).toContain('可能已过期');
    expect(rows[1]!.find('.local-root__reason').text()).toContain('permission_denied');
  });

  it('「重新核验」才允许改状态，并把结论落库', async () => {
    const record = await seed('local-fs:Movies#recheck', 'revoked');
    const wrapper = mountSheet();
    await until(() => expect(wrapper.findAll('.local-root__row')).toHaveLength(1));
    expect((await localRootRepo.get(record.id))?.state).toBe('revoked');

    const row = wrapper.findAll('.local-root__row')[0]!;
    await row.findAll('button').find((b) => b.text() === '重新核验')!.trigger('click');
    // 徽标翻转发生在落库之后：等到它亮了，库里的结论必然已经写死
    await until(() => expect(row.find('.local-root__badge--ok').exists()).toBe(true));
    expect((await localRootRepo.get(record.id))?.state).toBe('granted');
  });

  it('「重新授权」先向系统要到权限再核验（原生端的措辞）', async () => {
    await seed('local-fs:Download#reauth', 'revoked', {
      displayName: 'Download',
      platform: 'android',
    });
    const wrapper = mountSheet();
    await until(() => expect(wrapper.findAll('.local-root__row')).toHaveLength(1));
    const row = wrapper.findAll('.local-root__row')[0]!;
    await row.findAll('button').find((b) => b.text() === '重新授权')!.trigger('click');
    await until(() => expect(h.accessCalls).toBe(1));
    await until(() => expect(row.find('.local-root__badge--ok').exists()).toBe(true));
    expect(row.text()).toContain('Download');
  });

  it('MX-02：Web 端那颗「重新选择该目录」走的还是同一条救回链', async () => {
    await seed('local-fs:Movies#webreauth', 'revoked', { platform: 'web' });
    const wrapper = mountSheet();
    await until(() => expect(wrapper.findAll('.local-root__row')).toHaveLength(1));
    const row = wrapper.findAll('.local-root__row')[0]!;
    await row.findAll('button').find((b) => b.text() === '重新选择该目录')!.trigger('click');
    // 文案换了，链路没换：还是 ensureRootAccess（追问 → 换绑 → 核验），不是另开一套
    await until(() => expect(h.accessCalls).toBe(1));
    await until(() => expect(row.find('.local-root__badge--ok').exists()).toBe(true));
  });

  it('移除需要两次点击，第二次才真的删（记录从库里消失）', async () => {
    const record = await seed('local-fs:Movies#rm', 'granted');
    const wrapper = mountSheet();
    await until(() => expect(wrapper.findAll('.local-root__row')).toHaveLength(1));
    const removeBtn = wrapper
      .findAll('.local-root__row')[0]!
      .findAll('button')
      .find((b) => b.text() === '移除')!;

    await removeBtn.trigger('click');
    await until(() => expect(removeBtn.text()).toBe('确认移除'));
    expect(await localRootRepo.get(record.id)).not.toBeNull();

    await removeBtn.trigger('click');
    // 删库在前、刷界面在后：行消失即可断定记录已落库删除
    await until(() => expect(wrapper.findAll('.local-root__row')).toHaveLength(0));
    expect(await localRootRepo.get(record.id)).toBeNull();
    expect(wrapper.text()).toContain('还没有添加本地目录');
  });

  it('达到上限时按钮文案带具体数字并禁用', async () => {
    for (let i = 0; i < LOCAL_ROOT_MAX_COUNT; i += 1) {
      await seed(`local-fs:Movies#${i}`, 'granted', { displayName: `目录 ${i}` });
    }
    const wrapper = mountSheet();
    await until(() => expect(wrapper.findAll('.local-root__row')).toHaveLength(LOCAL_ROOT_MAX_COUNT));
    const add = wrapper.find('.local-root__add');
    expect(add.attributes('disabled')).toBeDefined();
    expect(add.text()).toContain(`已达上限（${LOCAL_ROOT_MAX_COUNT} 个）`);
  });

  it('「添加本地目录」拉起选择器并把新行画出来', async () => {
    const wrapper = mountSheet();
    await waitLoaded(wrapper);
    await wrapper.find('.local-root__add').trigger('click');
    await until(() => expect(wrapper.findAll('.local-root__row')).toHaveLength(1));
    expect(h.pickCalls).toBe(1);
    // 行先画出来、徽章要等探针回来才翻绿：紧跟着断言徽章，全量串行套件里正好卡在这一拍
    await until(() => expect(wrapper.findAll('.local-root__row')[0]?.find('.local-root__badge--ok').exists()).toBe(true));
    const rows = wrapper.findAll('.local-root__row');
    expect(rows[0]!.text()).toContain('片库');
    expect((await localRootRepo.get(localRootIdOf('local-fs:片库#pick-1')))?.state).toBe('granted');
  });

  it('用户取消选择器：不新增行、不报错', async () => {
    h.pickCancel = true;
    const wrapper = mountSheet();
    await waitLoaded(wrapper);
    await wrapper.find('.local-root__add').trigger('click');
    await until(() => expect(h.pickCalls).toBe(1));
    // 「什么都没有」只能等一拍再断：取消不产生任何可观测的状态翻转
    await settle();
    expect(wrapper.find('.local-root__error').exists()).toBe(false);
    expect(wrapper.findAll('.local-root__row')).toHaveLength(0);
    expect(await localRootRepo.count()).toBe(0);
  });

  it('MX-02：系统侧残留授权会显形，且挂载时不会自己动手清理', async () => {
    await seed('local-fs:Movies#ok', 'granted', { addedAt: 10 });
    h.persisted = [
      { uri: 'local-fs:Movies#ok', displayName: 'Movies' },
      { uri: 'local-fs:Old#ghost', displayName: 'Old' },
    ];
    const wrapper = mountSheet();
    await until(() => expect(wrapper.findAll('.local-root__row')).toHaveLength(1));

    const block = wrapper.find('.local-root__orphans');
    expect(block.exists()).toBe(true);
    expect(block.text()).toContain('还留着 1 条已移除目录的授权');
    // 打开面板不等于放授权：这一步不可逆，必须有确认面
    expect(h.releaseCalls).toBe(0);
  });

  it('MX-02：正在用的根不会被算进残留，点「清理残留授权」才放开', async () => {
    await seed('local-fs:Movies#ok', 'granted', { addedAt: 10 });
    h.persisted = [{ uri: 'local-fs:Old#ghost', displayName: 'Old' }];
    const wrapper = mountSheet();
    await until(() => expect(wrapper.find('.local-root__orphans').exists()).toBe(true));

    await wrapper.find('.local-root__orphans button').trigger('click');
    await until(() => expect(h.releaseCalls).toBe(1));
    // 清完后台账空了 → 区块自己消失（不靠手工隐藏，读的是重新取回的结果）
    await until(() => expect(wrapper.find('.local-root__orphans').exists()).toBe(false));
    expect(await localRootRepo.count()).toBe(1);
  });

  it('IM-02 批次 D：行内只给扫描入口，点击后收起面板并跳到控制页', async () => {
    await seed('local-fs:Movies#ok', 'granted', { addedAt: 10 });
    const wrapper = mountSheet();
    await until(() => expect(wrapper.findAll('.local-root__row')).toHaveLength(1));

    const row = wrapper.findAll('.local-root__row')[0]!;
    // 决策 V7：进度、统计、台账都在 ScanView，面板行内不摆第二套状态
    expect(row.text()).not.toContain('已入库');
    const entry = row.findAll('button').find((b) => b.text() === '去扫描');
    expect(entry).toBeTruthy();

    await entry!.trigger('click');
    expect(routerPush).toHaveBeenCalledWith('/settings/local-scan');
    expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual([false]);
  });
});
