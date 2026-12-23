/**
 * 接力包格式单测（F06）
 *
 * 这份文档要发到别人手机上，所以主用例是「脏输入」而不是「干净回环」：
 * 剪贴板里来的任何形状都不能抛异常，自由文本里的链接与凭据必须进不了文档，
 * 白名单重建必须真的把未知字段挡在外面。
 */
import { describe, expect, it } from 'vitest';

import {
  RELAY_ITEMS_MAX,
  RELAY_NOTE_MAX_LENGTH,
  RELAY_TITLE_MAX_LENGTH,
} from '@/shared/constants';
import {
  buildRelayPack,
  buildRelayShareText,
  encodeRelayCode,
  parseRelayInput,
  relayDropText,
  sanitizeRelayText,
  serializeRelayPack,
  type RelayHintType,
  type RelayParseFailure,
} from '@/shared/relayPack';

function item(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: '庆余年 第二季',
    year: 2024,
    season: 2,
    type: 'series',
    episodeNumber: 5,
    positionSec: 312,
    durationSec: 2700,
    finished: false,
    note: null,
    ...overrides,
  };
}

/** 失败结论取值器：联合类型点不出 `reason`，而「失败」本身就是这组用例的前提 */
function failureOf(text: string): { reason: RelayParseFailure; message: string } {
  const result = parseRelayInput(text);
  if (result.ok) throw new Error(`本该判成不合法，却解析出 ${result.pack.items.length} 条`);
  return result;
}

describe('sanitizeRelayText', () => {
  it('普通中文写法原样保留', () => {
    expect(sanitizeRelayText('  庆余年 第二季  ', 80)).toBe('庆余年 第二季');
    expect(sanitizeRelayText('老友记 第 1-5 季', 80)).toBe('老友记 第 1-5 季');
  });

  it('带协议、www 与裸域名的链接一律打掉', () => {
    expect(sanitizeRelayText('源在 https://good.example.com/api', 80)).toBe('源在');
    expect(sanitizeRelayText('用 www.danmu.com 那个', 80)).toBe('用 那个');
    expect(sanitizeRelayText('订阅 xx.duckdns.org:8080 里买的', 80)).not.toMatch(/duckdns/);
    expect(sanitizeRelayText('磁力 magnet:?xt=urn:btih:abc', 80)).toBe('磁力');
    expect(sanitizeRelayText('ed2k://|file|a.mkv|', 80)).toBeNull();
  });

  it('凭据赋值整段打掉', () => {
    const cleaned = sanitizeRelayText('cookie: quark_cookie=abc123 token=xyz 备注', 80) ?? '';
    expect(cleaned).not.toMatch(/abc123|xyz|cookie|token/i);
    expect(cleaned).toContain('备注');
  });

  it('本机绝对路径打掉', () => {
    expect(sanitizeRelayText('放在 D:\\下载\\剧 里', 80)).not.toMatch(/D:/);
    expect(sanitizeRelayText('根目录 /storage/emulated/0/Movies', 80)).not.toMatch(/storage/);
  });

  it('先删后截：截断点不会落在链接中间留下半截正文', () => {
    const text = `前缀 ${'啊'.repeat(70)} https://very.long.example.com/api.php?a=1`;
    const cleaned = sanitizeRelayText(text, 80) ?? '';
    expect(cleaned.length).toBeLessThanOrEqual(80);
    expect(cleaned).not.toMatch(/https|example/);
    expect(cleaned.startsWith('前缀 ')).toBe(true);
  });

  it('洗到什么都不剩时回 null，控制字符不入库', () => {
    expect(sanitizeRelayText('\u0000\u001f\u007f', 80)).toBeNull();
    expect(sanitizeRelayText('<script>\u0000</script>', 80)).toBe('<script> </script>');
    expect(sanitizeRelayText(123 as unknown, 80)).toBeNull();
    expect(sanitizeRelayText('', 80)).toBeNull();
  });
});

describe('buildRelayPack', () => {
  it('白名单构造：未知字段与本机身份进不了文档', () => {
    const { pack } = buildRelayPack({
      createdAt: 1_700_000_000_000,
      items: [
        item({
          sourceId: 's1',
          mediaId: 'm1',
          episodeId: 'e1',
          posterUrl: 'https://img.example.com/p.jpg',
          localPath: '/storage/emulated/0/Movies/1.mkv',
          lineId: 'l2',
        } as Record<string, unknown>),
      ],
    });
    const text = JSON.stringify(pack);
    for (const leak of ['sourceId', 'mediaId', 'episodeId', 'posterUrl', 'localPath', 'lineId', 'example.com', 'storage']) {
      expect(text).not.toContain(leak);
    }
    expect(pack.items).toHaveLength(1);
    expect(pack.items[0].title).toBe('庆余年 第二季');
  });

  it('超长标题截到上限，越界的年份/季号/集号/秒数逐格作废', () => {
    const { pack } = buildRelayPack({
      items: [
        item({
          title: '片'.repeat(200),
          year: 1800,
          season: 0,
          episodeNumber: 9_999_999,
          positionSec: 25 * 60 * 60,
          durationSec: 100,
        }),
      ],
    });
    const [only] = pack.items;
    expect(only.title).toHaveLength(RELAY_TITLE_MAX_LENGTH);
    expect(only.year).toBeNull();
    expect(only.season).toBeNull();
    expect(only.episodeNumber).toBeNull();
    expect(only.positionSec).toBeNull();
    expect(only.durationSec).toBeNull();
    expect(only.type).toBe('series');
  });

  it('没有位置就不留时长，未知类型归到 other', () => {
    const { pack } = buildRelayPack({ items: [item({ positionSec: null, durationSec: 2700, type: '不认识的' })] });
    expect(pack.items[0].durationSec).toBeNull();
    expect(pack.items[0].type).toBe('other');
  });

  it('条目触顶后按条计入丢弃，而不是静默少一条', () => {
    const { pack, dropped } = buildRelayPack({
      items: Array.from({ length: RELAY_ITEMS_MAX + 5 }, (_, i) => item({ title: `片 ${i}` })),
    });
    expect(pack.items).toHaveLength(RELAY_ITEMS_MAX);
    expect(dropped.items).toBe(5);
    expect(relayDropText(dropped)).toBe('已跳过不合规的 5 条作品');
  });

  it('标题洗空的那条被丢掉并计数', () => {
    const { pack, dropped } = buildRelayPack({ items: [item({ title: 'https://only.example.com' }), item({ title: '' })] });
    expect(pack.items).toHaveLength(0);
    expect(dropped.items).toBe(2);
  });

  it('空片单不占格，条目全丢的片单计入丢弃', () => {
    const { pack, dropped } = buildRelayPack({
      items: [item()],
      collections: [
        { name: '在看', items: [{ title: 'A', year: 2020, note: null }] },
        { name: '空单', items: [] },
        { name: 'https://x.com', items: [{ title: 'B', year: null, note: null }] },
      ],
    });
    expect(pack.collections).toHaveLength(1);
    expect(pack.collections[0].name).toBe('在看');
    expect(dropped.collections).toBe(2);
  });

  it('片单条目超量时算进作品丢弃数（外发面只有一个上限口径）', () => {
    const many = Array.from({ length: RELAY_ITEMS_MAX + 1 }, (_, i) => ({ title: `片 ${i}`, year: null, note: null }));
    const { pack, dropped } = buildRelayPack({ items: [], collections: [{ name: '大单', items: many }] });
    expect(pack.collections[0].items.length).toBeLessThanOrEqual(200);
    expect(dropped.items).toBeGreaterThan(0);
  });

  it('片源说明的名字只剩链接时丢掉该条', () => {
    const { pack, dropped } = buildRelayPack({
      items: [item()],
      sourceHints: [
        { name: '老友记常用采集站', type: 'collect', note: '画质选 1080P' },
        { name: 'http://bad.example.com', type: 'nope' as RelayHintType, note: null },
      ],
    });
    expect(pack.sourceHints).toHaveLength(1);
    expect(pack.sourceHints[0].type).toBe('collect');
    expect(dropped.sourceHints).toBe(1);
    expect(relayDropText(dropped)).toBe('已跳过不合规的 1 条片源说明');
  });

  it('备注按 RELAY_NOTE_MAX_LENGTH 截断', () => {
    const { pack } = buildRelayPack({ items: [item({ note: '字'.repeat(500) })] });
    expect(pack.items[0].note).toHaveLength(RELAY_NOTE_MAX_LENGTH);
  });
});

describe('编码与回环', () => {
  it('文件形态是缩进两格的 JSON，可直接读', () => {
    const { pack } = buildRelayPack({ createdAt: 1, items: [item()] });
    const text = serializeRelayPack(pack);
    expect(text.split('\n')[1]).toMatch(/^ {2}"format": "PeanutRelay"/);
  });

  it('接力码回环还原同一份条目', () => {
    const { pack } = buildRelayPack({ createdAt: 1_700_000_000_000, items: [item(), item({ title: '流浪地球2', season: null, type: 'movie' })] });
    const parsed = parseRelayInput(encodeRelayCode(pack));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.form).toBe('code');
    expect(parsed.pack.items.map((row) => row.title)).toEqual(['庆余年 第二季', '流浪地球2']);
    expect(parsed.pack.createdAt).toBe(1_700_000_000_000);
  });

  it('分享文案里嵌的接力码能直接粘回导入框', () => {
    const { pack } = buildRelayPack({ items: [item()] });
    const text = buildRelayShareText(pack);
    expect(text).toContain('这份 PeanutMov 接力包有 1 部片子');
    expect(text).toContain('#PeanutRelay1.');
    const parsed = parseRelayInput(text);
    expect(parsed.ok).toBe(true);
  });

  it('文件形态与代码形态都能带出片单和片源说明', () => {
    const { pack } = buildRelayPack({
      items: [item()],
      collections: [{ name: '在看', items: [{ title: 'A', year: null, note: null }] }],
      sourceHints: [{ name: '采集站甲', type: 'collect', note: null }],
    });
    const parsed = parseRelayInput(serializeRelayPack(pack));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.form).toBe('file');
    expect(parsed.pack.collections[0].name).toBe('在看');
    expect(parsed.pack.sourceHints[0].name).toBe('采集站甲');
  });
});

describe('parseRelayInput 面对不可信输入', () => {
  it('脏文本永不抛错，只给结论', () => {
    const junk = [
      '',
      '   ',
      '普通搜索词',
      'PeanutRelay1.nonsense',
      '#PeanutRelay0.AAAA#',
      '#PeanutRelay2.AAAA#',
      '#PeanutRelay1.@@@非法base64@@@#',
      `#${'PeanutRelay1.' + btoa('{"a":1}')}`,
      `{`,
      '[]',
      '{"format":"PeanutRelay","version":1}',
      '{"format":"PeanutRelay","version":1,"items":"不是数组"}',
      '{"format":"PeanutRelay","version":1,"items":[],"collections":null}',
    ];
    for (const text of junk) {
      expect(() => parseRelayInput(text)).not.toThrow();
      const result = parseRelayInput(text);
      if (result.ok) {
        expect(result.pack.items).toEqual([]);
      } else {
        expect(['empty', 'not-relay', 'version-unsupported', 'malformed', 'encrypted']).toContain(result.reason);
        expect(result.message.length).toBeGreaterThan(0);
      }
    }
  });

  it('区分「不是接力包」「版本不支持」「结构坏了」', () => {
    expect(failureOf('随便一段话').reason).toBe('not-relay');
    expect(failureOf('#PeanutRelay9.YWJj#').reason).toBe('version-unsupported');
    expect(failureOf('{"format":"PeanutRelay","version":1,"items":"x"}').reason).toBe('malformed');
    expect(failureOf('{"format":"PeanutMov","version":9,"sources":[]}').reason).toBe('not-relay');
  });

  it('加密外壳报的是「请输入密码」，不是「不是接力包」', () => {
    const envelope = JSON.stringify({ format: 'peanutmov-backup', version: 1, salt: 'AA==', iv: 'BB==', data: 'CC==' });
    const parsed = parseRelayInput(envelope);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.reason).toBe('encrypted');
  });

  it('对方文件里的敏感字段与超长文本在归一化时被洗掉', () => {
    const hostile = {
      format: 'PeanutRelay',
      version: 1,
      createdAt: 1,
      items: [
        {
          title: '好东西 https://pay.example.com/vip',
          year: 2024,
          season: 1,
          type: 'series',
          episodeNumber: 3,
          positionSec: 600,
          durationSec: 2400,
          finished: false,
          note: 'cookie: __pus=abcdef 记得用 xxx.site 的源',
          sourceId: 's9',
          fileId: 'f9',
          taskId: 't9',
          playUrl: 'https://cdn.example.com/m3u8',
        },
      ],
      collections: [],
      sourceHints: [{ name: '老站', type: 'collect', note: '订阅 http://sub.example.com/1.json' }],
      device: { model: 'P', androidId: 'abc' },
    };
    const parsed = parseRelayInput(JSON.stringify(hostile));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const text = JSON.stringify(parsed.pack);
    for (const leak of ['sourceId', 'fileId', 'taskId', 'playUrl', 'androidId', 'device', '__pus', 'example.com', 'sub.']) {
      expect(text).not.toContain(leak);
    }
    expect(parsed.pack.items[0].title).toBe('好东西');
    expect(parsed.pack.items[0].note).toBe('记得用 的源');
  });

  it('空 items 的文件仍然算合法（对方可以只发片单）', () => {
    const parsed = parseRelayInput(
      JSON.stringify({ format: 'PeanutRelay', version: 1, createdAt: 1, items: [], collections: [], sourceHints: [] }),
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.pack.items).toHaveLength(0);
    expect(relayDropText(parsed.dropped)).toBeNull();
  });

  it('比当前版本更新的文档拒绝导入并提示升级', () => {
    const parsed = parseRelayInput(JSON.stringify({ format: 'PeanutRelay', version: 99, items: [{ title: 'x' }] }));
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.message).toContain('请升级');
  });
});
