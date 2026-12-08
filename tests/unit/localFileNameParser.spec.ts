import { describe, expect, it } from 'vitest';

import { parseLocalFileName } from '@/sources/mapping/localFileNameParser';

/**
 * 本地文件名解析（MD-01 批次 A）。
 *
 * 解析器是「给候选 + 给把握度」的纯函数，所以这里的断言分两类，缺一类都不算钉住：
 * - **认得出的**：四层规则各自命中的字段值（季/集/年/片名/分集名）；
 * - **认不出来的**：该 `null` 的必须 `null`、该 `low` 的必须 `low`——
 *   「把猜的当真的」是这个模块唯一的致命失败模式，反例断言比正例更重要。
 *
 * `2001太空漫游` 与 `S01E02` 两条是方案 5.3 点名的回归（前者防裸年份误吃，
 * 后者防复用 `parseSeasonNumber` 时季号被丢），单独成例，不并进表格。
 */

const parse = (fileName: string, dirPath = '') =>
  parseLocalFileName({ fileName, dirPath });

describe('② 明确季集标记（命中即 high）', () => {
  it('S01E02 同时给出季号与集号，点号与下划线分隔都吃得下', () => {
    const a = parse('士兵突击.S01E02.1080p.mkv', '士兵突击');
    expect(a).toMatchObject({ season: 1, episode: 2, layer: 'mark', confidence: 'high', explicitMark: true });
    expect(a.evidence.map((e) => e.rule)).toContain('sxx-exx');
    expect(parse('士兵突击_S01_E02.mkv', '士兵突击')).toMatchObject({ season: 1, episode: 2, confidence: 'high' });
    expect(parse('S01E2.mp4', '士兵突击')).toMatchObject({ season: 1, episode: 2 });
  });

  it('集号标记没写季号时，目录名给的季号不能被抹成 null', () => {
    // `士兵突击/Season 2/第3集.mp4`：季号证据在目录，集号证据在文件名，两边都要留
    const r = parse('第3集.mp4', '士兵突击/Season 2');
    expect(r).toMatchObject({ season: 2, episode: 3, confidence: 'high', layer: 'mark' });
    expect(r.title).toBe('士兵突击');
    expect(r.titleSource).toBe('dirname');
  });

  it('中文「第N季第M集」整段吃掉，不被两条短规则分抢', () => {
    const r = parse('权力的游戏.第2季第3集.1080p.mkv', '权力的游戏');
    expect(r).toMatchObject({ season: 2, episode: 3, confidence: 'high' });
    expect(r.evidence.map((e) => e.rule)).toContain('cn-season-episode');
    expect(r.title).toBe('权力的游戏');
  });

  it('「第02集」「第二十二集」「十」开头的中文数字走同一条规则', () => {
    expect(parse('士兵突击 第02集.mp4', '士兵突击')).toMatchObject({ episode: 2, confidence: 'high' });
    expect(parse('进击的巨人 第二十二集.mp4', '进击的巨人')).toMatchObject({ episode: 22, season: null });
    expect(parse('第十集.mp4', '某剧')).toMatchObject({ episode: 10 });
    // 半角数字优先，中文数字兜底；全角数字先折半角再读
    expect(parse('０３.mp4', '老友记')).toMatchObject({ episode: 3, confidence: 'medium' });
  });

  it('EP / E 前缀与方括号变体只给集号', () => {
    expect(parse('EP03.mp4', '狂飙')).toMatchObject({ episode: 3, season: null, confidence: 'high' });
    expect(parse('[E02] 名侦探柯南.mp4', '名侦探柯南')).toMatchObject({ episode: 2, title: '名侦探柯南' });
    expect(parse('Episode 12.mp4', '漫长的季节')).toMatchObject({ episode: 12 });
  });

  it('NxN 形态（1x02）认季+集', () => {
    const r = parse('Friends.1x02.HDTV.x264.mkv', 'Friends');
    expect(r).toMatchObject({ season: 1, episode: 2, confidence: 'high' });
  });
});

describe('③ 文件名模板', () => {
  it('纯数字基名算「像分集号」：medium 而不是 high', () => {
    const r = parse('01.mp4', '老友记');
    expect(r).toMatchObject({ episode: 1, layer: 'template', confidence: 'medium', explicitMark: false });
    expect(r.title).toBe('老友记');
    expect(parse('7.mp4', '老友记').episode).toBe(7);
    expect(parse('007.mp4', '老友记').episode).toBe(7);
  });

  it('② 层命中后，③ 层纯数字不再插手集号', () => {
    // `out.episode === null` 是这道闸：标记层的集号优先，纯数字只是兜底
    const r = parse('S01E05.mp4', '老友记');
    expect(r).toMatchObject({ episode: 5, confidence: 'high', layer: 'mark' });
    expect(r.evidence.map((e) => e.rule)).not.toContain('bare-number');
  });

  it('括号与「年」后缀是强年份证据', () => {
    expect(parse('Round 6 (2021) S01E07 1080p WEB-DL.mp4', 'Round 6')).toMatchObject({
      year: 2021, season: 1, episode: 7, title: 'Round 6',
    });
    expect(parse('霸王别姬 1993年.mkv')).toMatchObject({ year: 1993, title: '霸王别姬' });
    expect(parse('【2019】庆余年 第1集.mp4', '庆余年')).toMatchObject({ year: 2019, episode: 1 });
  });

  it('裸四位年份要两侧有分隔符，所以「2001太空漫游」不被当成 2001 年', () => {
    const r = parse('2001太空漫游.mp4', '2001太空漫游');
    expect(r.year).toBeNull();
    // 串首的裸年份同样不算；带分隔符的才算
    expect(parse('2012世界末日.mp4').year).toBeNull();
    expect(parse('Chungking Express 1994 1080p.mp4').year).toBe(1994);
    expect(parse('花样年华.2000.1080p.mkv').year).toBe(2000);
  });

  it('认定的年份不重复出现在片名里，画质/压制词也一并撤掉', () => {
    const r = parse('The.Movie.2019.1080p.x264-NF.mkv');
    expect(r.year).toBe(2019);
    expect(r.title).toBe('The Movie');
    expect(r.titleSource).toBe('filename');
    expect(r.confidence).toBe('medium');
    expect(r.layer).toBe('template');
  });

  it('只有画质标记也能把把握度从 low 抬到 medium（它是发布文件名，不是随手起的名字）', () => {
    const r = parse('Some.Show.720p.BluRay.mkv');
    expect(r).toMatchObject({ year: null, episode: null, confidence: 'medium', layer: 'template' });
    expect(r.title).toBe('Some Show');
  });

  it('完结标记「【全12集】」是噪声，不读成第 12 集', () => {
    const r = parse('庆余年【全12集】.mp4', '庆余年');
    expect(r.episode).toBeNull();
    expect(r.title).toBe('庆余年');
  });

  it('孤立季号给季号并抬到 medium，但不算「明确集号标记」', () => {
    const r = parse('庆余年 第二季.mp4', '庆余年');
    expect(r).toMatchObject({ season: 2, episode: null, confidence: 'medium', explicitMark: false });
    expect(parse('Season 3 第5集.mp4').season).toBe(3);
  });
});

describe('④ 目录名推断', () => {
  it('目录叶子只是季号时，片名退到上一级', () => {
    const r = parse('S01E02.mp4', '绝命毒师/Season 1');
    expect(r).toMatchObject({ title: '绝命毒师', season: 1, episode: 2, confidence: 'high' });
    expect(r.titleSource).toBe('dirname');
  });

  it('目录名带画质噪声时先抹噪声再当片名', () => {
    expect(parse('01.mp4', '阿凡达 1080p').title).toBe('阿凡达');
  });

  it('根目录没有名字可读，只留文件名证据', () => {
    const r = parse('S01E02.mp4', '');
    expect(r.title).toBeNull();
    expect(r.titleSource).toBeNull();
  });
});

describe('分集名与把握度下限', () => {
  it('标记之后的那一段读成分集名', () => {
    const r = parse('士兵突击.S01E02.生命的重量.1080p.mkv', '士兵突击');
    expect(r).toMatchObject({ episodeTitle: '生命的重量', episode: 2 });
  });

  it('标记之后只剩噪声时不给分集名', () => {
    expect(parse('士兵突击.S01E02.1080p.mkv', '士兵突击').episodeTitle).toBeNull();
  });

  it('四层全空时全 null + low + none，而不是编一个默认值', () => {
    const r = parse('x.mp4', '');
    expect(r).toMatchObject({
      title: null, titleSource: null, year: null, season: null, episode: null,
      episodeTitle: null, confidence: 'low', layer: 'none', explicitMark: false,
    });
    expect(r.evidence).toEqual([]);
    // 空的中文单字名同理：`looksLikeTitle` 不接收一个字符，宁可交回调用方
    expect(parse('【】.mp4', '').title).toBeNull();
  });

  it('文件名只剩标点噪声时回落目录名，把握度仍是 low', () => {
    const r = parse('（）.mp4', '士兵突击');
    expect(r).toMatchObject({ title: '士兵突击', titleSource: 'dirname', confidence: 'low', layer: 'dirname' });
    expect(r.episode).toBeNull();
  });

  it('没有标记的裸中文名按文件名段当候选片名（作品身份归 MD-02）', () => {
    const r = parse('花絮.mp4', '士兵突击');
    expect(r).toMatchObject({ title: '花絮', titleSource: 'filename', confidence: 'low', layer: 'dirname' });
    expect(r.episode).toBeNull();
  });
});

describe('调用姿势', () => {
  it('同一输入两次调用结果一致，且不共享 evidence 数组', () => {
    const a = parse('士兵突击.S01E02.1080p.mkv', '士兵突击');
    const b = parse('士兵突击.S01E02.1080p.mkv', '士兵突击');
    expect(a).toEqual(b);
    expect(a.evidence).not.toBe(b.evidence);
  });

  it('裸年份那两条全局正则不跨调用残留 lastIndex', () => {
    // `BARE_YEAR` 带 `g`：定位与抹除任一处在退出时漏复位，第二次的年份就会凭空消失
    const first = parse('A.B 1994 1080p.mp4');
    const second = parse('A.B 1994 1080p.mp4');
    expect(first.year).toBe(1994);
    expect(second).toEqual(first);
    expect(second.title).toBe('A B');
  });

  it('超长脏名截断到上限，不抛异常', () => {
    const r = parse(`${'很长的片名'.repeat(120)}.mp4`, '目录');
    expect(r.episode).toBeNull();
    expect((r.title ?? '').length).toBeLessThanOrEqual(240);
  });

  it('扩展名与大小写不干扰读取', () => {
    expect(parse('MOV001.MOV', '家庭录像').episode).toBeNull();
    expect(parse('s01e02.mkv', '士兵突击')).toMatchObject({ season: 1, episode: 2 });
  });
});
