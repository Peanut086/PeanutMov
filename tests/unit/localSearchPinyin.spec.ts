/**
 * X10：本地片库的拼音首字母搜索
 *
 * 这条功能的形状很特殊——**查询侧一行代码都没改**。用户打 `sbtj` 时，分词器本来就把它
 * 当成一段连续英文（`run`），倒排查询本来就是前缀命中；缺的只是「中文片名在库里没有
 * 任何 ASCII 形态的键」。所以本批只在索引侧多落一条首字母 token，风险全在两个地方：
 * 1. 字面命中被压低（那会让《士兵突击》排到某个真叫 `sbtj` 的目录后面）；
 * 2. 中文查询顺带产首字母（那会让每个中文词都能召回一片首字母相近的片子）。
 * 下面这两组断言就是钉住这两处的。
 *
 * 生僻字那条是刻意的「宁可没有」：字表只收 GB2312 一级常用字，遇表外字整段放弃，
 * 不截断成半截前缀——半截前缀比原意宽得多，等于把「查不到」换成「查得不准」。
 */
import { beforeEach, describe, expect, it } from 'vitest';

import { KV_KEY_LOCAL_SEARCH_INDEX_VERSION } from '@/db/kvKeys';
import { kvRepo } from '@/db/repositories/kvRepo';
import { localSearchIndexRepo } from '@/db/repositories/localSearchIndexRepo';
import { localWorksRepo } from '@/db/repositories/localWorksRepo';
import { pinyinInitialOf } from '@/data/pinyinInitials';
import { libraryService } from '@/services/libraryService';
import { tokenizeQuery, tokenizeQueryRanked, tokenizeWork } from '@/services/localSearchTokenizer';
import { LOCAL_SEARCH_INDEX_VER } from '@/shared/constants';
import { stableId } from '@/shared/id';
import type { LocalSearchIndexRow, LocalWorkRecord } from '@/types';
import { resetAll } from './helpers';

const ROOT = 'lr:pinyin';

/** 一条 CJK 连续段产出的首字母 token（其余 token 都含中文或来自标点切分的英文段） */
function initialsTokenOf(title: string): string | null {
  const { rows } = tokenizeWork({ workId: 'w', rootId: 'r', title, dirPath: '', parsedTitle: null, fileNames: [] });
  const hit = rows.find((row) => /^[a-z]{2,}$/.test(row.token) && row.weight < 4);
  return hit?.token ?? null;
}

describe('X10 字表（pinyinInitialOf）', () => {
  it('常用字映到单个声母，且只可能是 a–z', () => {
    for (const [ch, want] of [
      ['士', 's'],
      ['兵', 'b'],
      ['突', 't'],
      ['击', 'j'],
      ['剑', 'j'],
      ['团', 't'],
    ] as const) {
      expect(pinyinInitialOf(ch), ch).toBe(want);
    }
  });

  it('槽位是定长对齐的，首尾两区的锚字都得落在该落的位置', () => {
    // 字表存的是「0xB0A1 起每槽一位声母」，运行期靠 GBK 解码还原汉字；槽位一错，
    // 最先露馅的就是这两个跨了 39 个区的锚字
    expect(pinyinInitialOf('啊')).toBe('a'); // 0xB0A1，首槽
    expect(pinyinInitialOf('座')).toBe('z'); // 0xD7F9，一级末字
    expect(pinyinInitialOf('丁')).toBe('d');
    expect(pinyinInitialOf('哦')).toBe('o');
  });

  it('表外字与非汉字一律回 null，不猜读音也不抛', () => {
    // 嬛 / 瑄 都在 GB2312 二级以外（影视人名用字里最常见的两类）
    expect(pinyinInitialOf('嬛')).toBeNull();
    expect(pinyinInitialOf('瑄')).toBeNull();
    const nonHanzi = ['a', '1', '·', ' ', ''];
    for (const junk of nonHanzi) expect(pinyinInitialOf(junk), JSON.stringify(junk)).toBeNull();
  });
});

describe('X10 索引侧产首字母', () => {
  it('中文片名多落一条首字母行，权重是字面命中的一半', () => {
    expect(initialsTokenOf('士兵突击')).toBe('sbtj');

    const { rows } = tokenizeWork({
      workId: 'w1',
      rootId: ROOT,
      title: '士兵突击',
      dirPath: '',
      parsedTitle: null,
      fileNames: [],
    });
    const byToken = new Map(rows.map((row) => [row.token, row]));
    expect(byToken.get('sbtj')?.weight).toBe(2);
    // 关键：片名本身仍是满权重，首字母只是多开一个入口，不是把字面命中换掉
    expect(byToken.get('士兵突击')?.weight).toBe(4);
    expect(byToken.get('士兵')?.weight).toBe(4);
  });

  it('目录路径与文件名不产首字母：那两格的字母串没人会打', () => {
    const { rows } = tokenizeWork({
      workId: 'w2',
      rootId: ROOT,
      title: 'Band Of Brothers',
      dirPath: '剧集/我的团长我的团',
      parsedTitle: null,
      fileNames: ['亮剑.mp4'],
    });
    const tokens = rows.map((row) => row.token);
    expect(tokens).not.toContain('wdtzwdt');
    expect(tokens).not.toContain('lj');
  });

  it('遇表外字整段放弃，既不产半截前缀也不抛', () => {
    // 「甄嬛传」的嬛不在字表里：截断会得到 zh（比原意宽得多），所以这段干脆没有首字母
    expect(initialsTokenOf('甄嬛传')).toBeNull();
    expect(initialsTokenOf('瑄姬传')).toBeNull();
    // 同一段里常用字与表外字混着，也是一起放弃
    expect(initialsTokenOf('士兵瑄突击')).toBeNull();
    // 但字面 token 一个不少：不该因为不认识某个字就连原名都搜不到
    const { rows } = tokenizeWork({
      workId: 'w3',
      rootId: ROOT,
      title: '甄嬛传',
      dirPath: '',
      parsedTitle: null,
      fileNames: [],
    });
    const tokens = rows.map((row) => row.token);
    expect(tokens).toContain('甄嬛传');
    expect(tokens).toContain('嬛传');
  });

  it('parsedTitle 也产，且与 title 同串时只留一条', () => {
    const { rows } = tokenizeWork({
      workId: 'w4',
      rootId: ROOT,
      title: '亮剑',
      dirPath: '',
      parsedTitle: '亮剑',
      fileNames: [],
    });
    expect(rows.filter((row) => row.token === 'lj')).toHaveLength(1);
  });
});

describe('X10 查询侧不跟着产首字母', () => {
  it('中文查询词不会顺带产出首字母串', () => {
    expect(tokenizeQuery('士兵突击')).not.toContain('sbtj');
    expect(tokenizeQueryRanked('士兵突击').map((item) => item.token)).not.toContain('sbtj');
    // 中文查询该走的还是字面那几条
    expect(tokenizeQuery('士兵突击')).toContain('士兵突击');
  });

  it('英文串照常按连续段进查询，降级档 L2 的第 0 个 token 就是它', () => {
    const ranked = tokenizeQueryRanked('sbtj');
    expect(ranked[0]?.token).toBe('sbtj');
    expect(ranked[0]?.kind).toBe('whole');
    expect(tokenizeQuery('sbtj')).toContain('sbtj');
  });
});

describe('X10 端到端：首字母打进片库检索', () => {
  const titles = ['士兵突击', '我的团长我的团', '亮剑', '甄嬛传', 'sbtj小队'];

  function work(title: string): LocalWorkRecord {
    return {
      workId: stableId('lw', ROOT, title),
      rootId: ROOT,
      dirPath: title,
      title,
      fileCount: 1,
      subtitleCount: 0,
      hasSubtitle: false,
      hasMissing: false,
      hasPermissionIssue: false,
      availableCount: 1,
      lastScannedAt: 100,
      sourceRunId: 'run-1',
      scanGeneration: 1,
      builtAt: 1_000,
    };
  }

  const works = () => titles.map(work);

  /** 走真实的 `tokenizeWork` 建行：这样「索引里确实写了首字母」是被同一条代码路径证明的 */
  async function seedIndex(): Promise<void> {
    await kvRepo.set(KV_KEY_LOCAL_SEARCH_INDEX_VERSION, LOCAL_SEARCH_INDEX_VER);
    const rows: LocalSearchIndexRow[] = [];
    for (const item of works()) {
      const { rows: produced } = tokenizeWork({
        workId: item.workId,
        rootId: ROOT,
        title: item.title,
        dirPath: item.dirPath,
        parsedTitle: null,
        fileNames: [],
      });
      rows.push(...produced);
    }
    await localSearchIndexRepo.replaceRoot(ROOT, rows);
  }

  async function idsFor(keyword: string): Promise<string[]> {
    const hit = await libraryService.queryLocalLibrary({ keyword });
    return hit.items.map((item) => item.title);
  }

  beforeEach(async () => {
    await resetAll();
    await localWorksRepo.replaceRoot(ROOT, works());
    await seedIndex();
  });

  it('三组首字母样例各自命中预期作品，且不报索引缺失', async () => {
    expect(await idsFor('sbtj')).toContain('士兵突击');
    expect(await idsFor('wdtzwdt')).toEqual(['我的团长我的团']);
    expect(await idsFor('lj')).toEqual(['亮剑']);

    const hit = await libraryService.queryLocalLibrary({ keyword: 'wdtzwdt' });
    expect(hit.indexMissing).toBe(false);
    expect(hit.indexPartial).toBe(false);
  });

  it('打前几个字母也能找到（倒排本来就是前缀命中）', async () => {
    expect(await idsFor('sb')).toContain('士兵突击');
    expect(await idsFor('s')).toContain('士兵突击');
  });

  it('字面命中排在首字母命中前面，首字母只负责捞得到', async () => {
    // `sbtj小队` 的片名里真有这串字面（权重 4），《士兵突击》只靠首字母（2）
    expect(await idsFor('sbtj')).toEqual(['sbtj小队', '士兵突击']);
  });

  it('索引没建好时退回全表扫描，首字母仍命中（同一套分词）', async () => {
    await localSearchIndexRepo.replaceRoot(ROOT, []);
    await kvRepo.set(KV_KEY_LOCAL_SEARCH_INDEX_VERSION, LOCAL_SEARCH_INDEX_VER - 1);

    const hit = await libraryService.queryLocalLibrary({ keyword: 'sbtj' });
    expect(hit.items.map((item) => item.title)).toEqual(['sbtj小队', '士兵突击']);
    expect(hit.indexMissing).toBe(true);
  });

  it('原本的关键词搜索不受影响：中文照常，没有首字母的片子也能按原名搜到', async () => {
    expect(await idsFor('士兵')).toEqual(['士兵突击']);
    expect(await idsFor('甄嬛')).toEqual(['甄嬛传']);
    expect(await idsFor('团长')).toContain('我的团长我的团');
  });
});
