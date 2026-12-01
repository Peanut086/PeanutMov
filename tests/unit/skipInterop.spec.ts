import { describe, expect, it } from 'vitest';

/**
 * P3：片头/片尾标记的对外格式适配
 *
 * 钉三件事，因为它们是唯一会「把别人的数当成自己的数」的地方：
 * 1. 单位只在边界换算一次（tick/ms/帧 → 秒），错了就是片头跳到几万秒；
 * 2. 自有格式往返幂等（导出→导入→再导出同一份文本），否则用户拿它当备份等于赌运气；
 * 3. 撞键时永远站本机人工标记那一边，外部数据只补空、不覆盖。
 */
import {
  OWN_FORMAT,
  buildOwnPayload,
  detectImporter,
  exportOwnJson,
  frameSecOf,
  importerLabels,
  planImport,
  secOf,
  SKIP_IMPORTERS,
} from '@/services/skipInterop';
import { EPISODE_ANY, skipMarkIdOf } from '@/services/skipProjection';
import type { SkipMarkRecord } from '@/types';

const SHOW_KEY = 's:破刃之剑#1';

function record(patch: Partial<SkipMarkRecord> = {}): SkipMarkRecord {
  const showKey = patch.showKey ?? SHOW_KEY;
  const episodeNumber = patch.episodeNumber ?? 3;
  return {
    id: skipMarkIdOf(showKey, episodeNumber),
    showKey,
    season: 1,
    episodeNumber,
    introEndSec: 90,
    creditsStartSec: 540,
    refDurationSec: 600,
    originMediaId: 'media-a',
    originDigest: null,
    originLine: null,
    source: 'manual',
    verified: true,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...patch,
  };
}

describe('secOf / frameSecOf · 单位换算（P3）', () => {
  it('秒、毫秒、tick 三种单位收到同一个出口', () => {
    expect(secOf(90)).toBe(90);
    expect(secOf(90_000, 'ms')).toBe(90);
    expect(secOf(900_000_000, 'tick')).toBe(90);
    expect(secOf(90.4)).toBe(90);
  });

  it('不足 1 秒、负数、非有限值都按「没标」处理', () => {
    expect(secOf(0)).toBeNull();
    expect(secOf(400, 'ms')).toBeNull();
    expect(secOf(-90)).toBeNull();
    expect(secOf(Number.NaN)).toBeNull();
    expect(secOf('90')).toBeNull();
    expect(secOf(null)).toBeNull();
  });

  it('按帧的载体只在这里除一次 fps，帧率不进模型', () => {
    expect(frameSecOf(2160, 24)).toBe(90);
    // fps 缺失/非法时宁可不给：按 25 猜会把 90s 变成 86.4s
    expect(frameSecOf(2160, 0)).toBeNull();
    expect(frameSecOf(2160, Number.NaN)).toBeNull();
    expect(frameSecOf(null, 24)).toBeNull();
  });
});

describe('自有格式往返（P3）', () => {
  it('导出 → 导入 → 再导出得到同一份文本（往返幂等）', () => {
    const rows = [
      record({ originDigest: 'sha256:v2', originLine: 'src1|item-a|线路A' }),
      record({ episodeNumber: 1, introEndSec: 88, creditsStartSec: null, source: 'kv_legacy' }),
      record({ episodeNumber: EPISODE_ANY, verified: false, refDurationSec: 0 }),
    ];
    const text = exportOwnJson(rows);
    const plan = planImport(text, []);

    expect(plan.format).toBe('peanutmov');
    expect(plan.conflicts).toBe(0);
    expect(plan.skipped).toBe(0);
    expect(plan.records.map((row) => row.episodeNumber).sort((a, b) => a - b)).toEqual([
      EPISODE_ANY,
      1,
      3,
    ]);
    // 导出按 showKey + 集号排序（稳定 diff），比对时同样排序
    const byEpisode = (a: SkipMarkRecord, b: SkipMarkRecord): number => a.episodeNumber - b.episodeNumber;
    expect(plan.records).toEqual(rows.slice().sort(byEpisode));
    expect(buildOwnPayload(plan.records, 0)).toEqual(buildOwnPayload(rows, 0));
  });

  it('两侧都没数的记录不进导出，重复导出字段顺序稳定', () => {
    const rows = [record({ episodeNumber: 7, introEndSec: null, creditsStartSec: null }), record()];
    const payload = buildOwnPayload(rows, 0);
    expect(payload.marks).toHaveLength(1);
    expect(payload.format).toBe(OWN_FORMAT);
    expect(JSON.stringify(payload)).toBe(JSON.stringify(buildOwnPayload([record()], 0)));
  });

  it('带时间戳的按时间比：本地更新就跳过并计入 conflicts', () => {
    const local = record({ updatedAt: 2_000, createdAt: 1_000 });
    const older = buildOwnPayload([record({ updatedAt: 1_000, createdAt: 900 })], 0);
    const stale = planImport(JSON.stringify(older), [local]);
    expect(stale.records).toHaveLength(0);
    expect(stale.conflicts).toBe(1);

    const newer = planImport(
      JSON.stringify(buildOwnPayload([record({ updatedAt: 3_000, createdAt: 1_000 })], 0)),
      [local],
    );
    expect(newer.records[0]).toMatchObject({ updatedAt: 3_000, createdAt: 1_000 });
    expect(newer.conflicts).toBe(0);
  });
});

describe('Jellyfin 适配（P3）', () => {
  it('核心 MediaSegmentDto：ticks 折成秒，Intro 取末尾、Outro 取起点', () => {
    const payload = JSON.stringify({
      TotalRecordCount: 2,
      Items: [
        {
          Id: 'item-9',
          SeriesName: '测试剧',
          IndexNumber: 2,
          Segments: [
            { Type: 'Intro', StartTicks: 0, EndTicks: 950_000_000 },
            { Type: 'Outro', StartTicks: 5_400_000_000, EndTicks: 5_700_000_000 },
          ],
        },
      ],
    });
    expect(detectImporter(payload)?.id).toBe('jellyfin');
    const plan = planImport(payload, []);
    expect(plan.records).toHaveLength(1);
    expect(plan.records[0]).toMatchObject({
      introEndSec: 95,
      creditsStartSec: 540,
      episodeNumber: 2,
      originMediaId: 'item-9',
      source: 'imported',
      verified: false,
    });
  });

  it('带 SeriesName/IndexNumber/ParentIndexNumber 的宿主条目才归得出属', () => {
    const plan = planImport(
      JSON.stringify([
        {
          SeriesName: '绝命毒师',
          ParentIndexNumber: 2,
          IndexNumber: 5,
          RunTimeTicks: 3_000_000_000,
          Segments: [{ Type: 'Introduction', Start: 10, End: 105 }],
        },
      ]),
      [],
    );
    expect(plan.records[0]).toMatchObject({
      season: 2,
      episodeNumber: 5,
      introEndSec: 105,
      refDurationSec: 300,
    });
    expect(plan.records[0]!.showKey).toBe('s:绝命毒师#2');
  });

  it('v1 的 IntroEnd / CreditsStart（秒、无 Type）与模式字典都能读', () => {
    const plan = planImport(
      JSON.stringify({
        EpisodeId: 'ep-1',
        IntroStart: 5,
        IntroEnd: 88,
        CreditsStart: 512,
        SeriesName: '测试剧',
        IndexNumber: 4,
      }),
      [],
    );
    expect(plan.records[0]).toMatchObject({ introEndSec: 88, creditsStartSec: 512 });

    const dict = planImport(
      JSON.stringify({
        SeriesName: '测试剧',
        IndexNumber: 4,
        Introduction: { IntroStart: 5, IntroEnd: 91 },
        Credits: { CreditsStart: 500, CreditsEnd: 530 },
      }),
      [],
    );
    expect(dict.records[0]).toMatchObject({ introEndSec: 91, creditsStartSec: 500 });
  });

  it('认不出作品身份的裸段落算 skipped，不落一条匹配不上的孤儿标记', () => {
    const plan = planImport(
      JSON.stringify([{ Type: 'Intro', StartTicks: 0, EndTicks: 900_000_000 }]),
      [],
    );
    expect(plan.records).toHaveLength(0);
    expect(plan.skipped).toBe(1);
  });

  it('Preview / Recap / Commercial 段落与读不出的秒数一律不要', () => {
    const plan = planImport(
      JSON.stringify([
        { SeriesName: '测试剧', IndexNumber: 1, Type: 'Preview', Start: 0, End: 30 },
        { SeriesName: '测试剧', IndexNumber: 2, Type: 'Intro', Start: 0, End: 0 },
      ]),
      [],
    );
    expect(plan.records).toHaveLength(0);
    expect(plan.skipped).toBe(1);
  });

  it('JSON 语法坏掉时降级为「没解析出来」，不把异常抛给用户', () => {
    const plan = planImport('{"Type":"Intro","EndTicks":', []);
    expect(plan.records).toHaveLength(0);
    expect(plan.conflicts).toBe(0);
  });

  it('季号进键：第二季另起一键，第一季沿用本机「标题不带季号」的 #0 口径', () => {
    const plan = planImport(
      JSON.stringify([
        { SeriesName: '绝命毒师', ParentIndexNumber: 1, IndexNumber: 5, Type: 'Intro', Start: 0, End: 100 },
        { SeriesName: '绝命毒师', ParentIndexNumber: 2, IndexNumber: 5, Type: 'Intro', Start: 0, End: 105 },
      ]),
      [],
    );
    expect(plan.records.map((row) => row.showKey).sort()).toEqual([
      's:绝命毒师#0',
      's:绝命毒师#2',
    ]);
    // S01E05 与 S02E05 是两个主键，不会互相盖掉
    expect(new Set(plan.records.map((row) => row.id)).size).toBe(2);
  });
});

describe('Plex 适配（P3）', () => {
  const XML = `<?xml version="1.0" encoding="UTF-8"?>
<MediaContainer size="1">
  <Video ratingKey="42" key="/library/metadata/42" index="3" parentIndex="2"
         parentTitle="第二季" grandparentTitle="破刃之剑" title="第 3 集" duration="1500000">
    <Media id="1" duration="1500000" bitrate="4000">
      <Marker type="intro" startTimeOffset="5000" endTimeOffset="96000" final="1" id="1"/>
      <Marker type="credits" startTimeOffset="1380000" endTimeOffset="1450000" final="1" id="2"/>
      <Marker type="commercial" startTimeOffset="300000" endTimeOffset="330000" id="3"/>
      <Part key="/library/parts/1" file="/tv/s02e03.mkv"/>
    </Media>
  </Video>
</MediaContainer>`;

  it('毫秒折成秒，片头取 endTimeOffset、片尾取 startTimeOffset，广告段忽略', () => {
    expect(detectImporter(XML)?.id).toBe('plex');
    const plan = planImport(XML, []);
    expect(plan.records).toHaveLength(1);
    expect(plan.records[0]).toMatchObject({
      introEndSec: 96,
      creditsStartSec: 1380,
      refDurationSec: 1500,
      episodeNumber: 3,
      season: 2,
      originMediaId: '42',
      source: 'imported',
      verified: false,
    });
    // 作品键来自 grandparentTitle，不是单集标题——否则「第 3 集」会变成一部新片
    expect(plan.records[0]!.showKey).toBe('s:破刃之剑#2');
  });

  it('没有作品名（只有单集标题）时不落地', () => {
    const plan = planImport(
      `<Video title="第 3 集" index="3" duration="1500000"><Media><Marker type="intro" endTimeOffset="96000"/></Media></Video>`,
      [],
    );
    expect(plan.records).toHaveLength(0);
  });

  it('同一集多版本只取先出现的那条边界（一个季集位存不下两个偏移）', () => {
    const plan = planImport(
      `<Video grandparentTitle="破刃之剑" index="1" duration="1500000">
         <Media duration="1500000"><Marker type="intro" endTimeOffset="96000"/></Media>
         <Media duration="1480000"><Marker type="intro" endTimeOffset="120000"/></Media>
       </Video>`,
      [],
    );
    expect(plan.records).toHaveLength(1);
    expect(plan.records[0]).toMatchObject({ introEndSec: 96, refDurationSec: 1500 });
  });

  it('没有 Marker 的 XML 不算命中，也不报错', () => {
    expect(detectImporter('<MediaContainer><Video title="x"/></MediaContainer>')).toBeNull();
  });
});

describe('外部数据与本机人工标记相撞（P3）', () => {
  // 本机这条标在「标题不带季号写法」的单季条目上，正是 Jellyfin 给 parentIndex=1 时算出的同一键
  const local = record({
    showKey: 's:破刃之剑#0',
    season: null,
    episodeNumber: 5,
    introEndSec: 100,
    creditsStartSec: 520,
  });

  it('不带时间戳的外部标记绝不覆盖本机人工标记', () => {
    const plan = planImport(
      JSON.stringify([
        { SeriesName: '破刃之剑', ParentIndexNumber: 1, IndexNumber: 5, Type: 'Intro', Start: 0, End: 130 },
      ]),
      [local],
    );
    expect(plan.records).toHaveLength(0);
    expect(plan.conflicts).toBe(1);
  });

  it('本机没这条时才写入，且默认未锁定（跳得不准也不自动跳）', () => {
    const plan = planImport(
      JSON.stringify([
        { SeriesName: '别的剧', ParentIndexNumber: 1, IndexNumber: 5, Type: 'Intro', Start: 0, End: 130 },
      ]),
      [local],
    );
    expect(plan.records).toHaveLength(1);
    expect(plan.records[0]).toMatchObject({ verified: false, source: 'imported' });
  });
});

describe('格式注册表（P3）', () => {
  it('按注册顺序命中，自有格式优先', () => {
    expect(SKIP_IMPORTERS.map((importer) => importer.id)).toEqual([
      'peanutmov',
      'jellyfin',
      'plex',
    ]);
    expect(importerLabels()).toHaveLength(3);
    expect(detectImporter('随便一段文字')).toBeNull();
    expect(detectImporter('   ')).toBeNull();
  });

  it('未知格式给出可读的 plan，不抛异常', () => {
    const plan = planImport('not a marker file at all', []);
    expect(plan.format).toBe('unknown');
    expect(plan.label).toBe('无法识别的格式');
  });
});
