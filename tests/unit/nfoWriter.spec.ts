/**
 * F09：NFO 生成与差异对照。
 *
 * 这一层的验收标准不是"字符串看着像 Kodi 格式"，而是**我们生成的文件能被本机自己的
 * nfo 解析器读回去**（`parseLocalNfo` = MD-02 定下的契约）：能读回去，下一轮扫描
 * 才认这份元数据，否则写出去就是一堆没人消费的文本。所以有整段的往返用例。
 *
 * 另半边是差异预览：`diffNfo` 的"改前"侧来自用户手写的历史 nfo，形状千奇百怪
 * （裸 `<actor>`、IMDb 的 `uniqueid`、大小写混写），这些用例钉住的是**不把没声明的东西
 * 说成要改**。
 */
import { describe, expect, it } from 'vitest';

import { parseLocalNfo } from '@/sources/mapping/localMetadata';
import { SCRAPE_OVERVIEW_MAX } from '@/shared/constants';
import {
  buildMovieNfo,
  buildNfo,
  buildNfoDraft,
  buildShowNfo,
  diffNfo,
  nfoFieldLabel,
  nfoFileName,
  valuesOfTag,
} from '@/services/nfoWriter';
import type { ScrapeMatch } from '@/types';

function matchOf(overrides: Partial<ScrapeMatch> = {}): ScrapeMatch {
  return {
    workId: 'w1',
    tmdbId: 27205,
    mediaKind: 'movie',
    title: ' 盗梦空间 ',
    originalTitle: 'Inception',
    year: 2010,
    firstDate: '2010-07-16',
    overview: ' Cobb 一伙能潜入他人梦境植入想法。',
    runtimeMin: 148,
    posterPath: '/abc.jpg',
    genres: ['科幻', '动作', '  '],
    countries: ['美国', '英国'],
    studios: ['Legendary Pictures'],
    tagline: 'Your mind is the scene of the crime.',
    actors: ['Leonardo DiCaprio', 'Tom Hardy', ''],
    directors: ['Christopher Nolan'],
    seasonCount: null,
    episodeCount: 1,
    confidence: 'high',
    source: 'auto',
    titleKey: '盗梦空间',
    score: 0.95,
    scrapedAt: 1700000000000,
    ...overrides,
  };
}

describe('nfoFileName / buildNfo 的落点', () => {
  it('电影与剧集各用一份目录级文件名', () => {
    expect(nfoFileName('movie')).toBe('movie.nfo');
    expect(nfoFileName('series')).toBe('tvshow.nfo');
  });

  it('按 mediaKind 选根元素，tvshow 那份不写只有电影才有的字段', () => {
    const movie = buildNfo(matchOf());
    const show = buildNfo(matchOf({ mediaKind: 'series' }));
    expect(movie).toContain('<movie>');
    expect(show).toContain('<tvshow>');
    expect(show).not.toContain('<runtime>');
    expect(show).not.toContain('<tagline>');
    expect(show).not.toContain('<episodeguide>');
  });

  it('空字段整行不写，不留空标签', () => {
    const xml = buildMovieNfo(
      matchOf({ originalTitle: '', tagline: '', overview: '', genres: [], countries: [], studios: [], directors: [], runtimeMin: null, year: null, firstDate: null }),
    );
    for (const tag of ['originaltitle', 'tagline', 'plot', 'genre', 'country', 'studio', 'director', 'runtime', 'year', 'premiered']) {
      expect(xml).not.toContain(`<${tag}>`);
    }
    expect(xml).toContain('<title>盗梦空间</title>');
  });
});

describe('生成的 NFO 能被本机解析器读回去', () => {
  it('电影：片名/年份/类型/国家/演员/导演逐项对得上', () => {
    const meta = parseLocalNfo(buildMovieNfo(matchOf()));
    expect(meta).not.toBeNull();
    expect(meta).toMatchObject({
      kind: 'movie',
      title: '盗梦空间',
      year: 2010,
      genres: ['科幻', '动作'],
      countries: ['美国', '英国'],
      actors: ['Leonardo DiCaprio', 'Tom Hardy'],
      directors: ['Christopher Nolan'],
    });
    expect(meta?.plot).toBe('Cobb 一伙能潜入他人梦境植入想法。');
  });

  it('剧集：根元素判成 series，目录级 nfo 不声明分集所以集数为 0', () => {
    const meta = parseLocalNfo(buildShowNfo(matchOf({ mediaKind: 'series', year: null, firstDate: '1990-01-01' })));
    expect(meta?.kind).toBe('series');
    expect(meta?.year).toBe(1990);
    expect(meta?.episodeCount).toBe(0);
    expect(meta?.actors).toEqual(['Leonardo DiCaprio', 'Tom Hardy']);
  });

  it('特殊字符写出去再读回来还是原样（转义不是装饰，是往返成立的前提）', () => {
    const match = matchOf({ title: 'Tom & Jerry <猫> "尾巴"', originalTitle: "It's & >  tricky" });
    const meta = parseLocalNfo(buildMovieNfo(match));
    expect(meta?.title).toBe('Tom & Jerry <猫> "尾巴"');
    expect(buildMovieNfo(match)).toContain('<title>Tom &amp; Jerry &lt;猫&gt; "尾巴"</title>');
  });

  it('简介超长时截到上限，且截完仍能读回', () => {
    const long = '很长的简介。'.repeat(600);
    const xml = buildMovieNfo(matchOf({ overview: long }));
    expect(valuesOfTag(xml, 'plot')[0]?.length).toBe(SCRAPE_OVERVIEW_MAX);
    expect(parseLocalNfo(xml)?.plot?.length).toBeLessThanOrEqual(SCRAPE_OVERVIEW_MAX);
  });

  it('多行简介的换行保留（Kodi 直接显示这段）', () => {
    const xml = buildMovieNfo(matchOf({ overview: '第一行\n第二行' }));
    expect(xml).toContain('    <plot>第一行\n第二行</plot>');
  });

  it('演员写成 <actor><name> 块，裸名字不会被当成一个人', () => {
    const xml = buildShowNfo(matchOf({ mediaKind: 'series', actors: ['张三', '李四'] }));
    expect((xml.match(/<actor>/g) ?? []).length).toBe(2);
    expect(xml).toContain('        <name>张三</name>');
  });
});

describe('valuesOfTag：把任意历史 nfo 读成表', () => {
  it('uniqueid 只认 tmdb 那条，IMDb 编号不参与比对', () => {
    const xml = '<movie><uniqueid type="imdb" default="false">tt1375666</uniqueid><uniqueid type="tmdb" default="true">27205</uniqueid></movie>';
    expect(valuesOfTag(xml, 'uniqueid')).toEqual(['27205']);
  });

  it('演员两种真实写法都吃下：对象块取 <name>，裸串取正文', () => {
    const xml = [
      '<tvshow>',
      '<actor><name>张三</name><role>主角</role><thumb>http://x/1.jpg</thumb></actor>',
      '<actor>李四</actor>',
      '</tvshow>',
    ].join('');
    expect(valuesOfTag(xml, 'actor')).toEqual(['张三', '李四']);
  });

  it('标签大小写与缩进无关，实体能还原', () => {
    const xml = '<MOVIE><Title>A &amp; B</title>\n  <year>2010</year></MOVIE>';
    expect(valuesOfTag(xml, 'title')).toEqual(['A & B']);
    expect(valuesOfTag(xml, 'year')).toEqual(['2010']);
  });

  it('空标签不算声明', () => {
    expect(valuesOfTag('<movie><title></title><genre>  </genre></movie>', 'title')).toEqual([]);
    expect(valuesOfTag('<movie><title></title><genre>  </genre></movie>', 'genre')).toEqual([]);
  });
});

describe('diffNfo / buildNfoDraft：差异预览的说法', () => {
  it('本机没有文件时，改前侧全空且都标为变化', () => {
    const rows = diffNfo(null, buildMovieNfo(matchOf()));
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.before.length === 0 && r.changed)).toBe(true);
    expect(rows.find((r) => r.tag === 'title')?.label).toBe('片名');
  });

  it('同一份内容再比一次，没有任何一行是变化', () => {
    const xml = buildMovieNfo(matchOf());
    expect(diffNfo(xml, xml).every((r) => !r.changed)).toBe(true);
  });

  it('只把真正不同的标签标成变化，并给出前后值', () => {
    const existing = '<movie><title>盗梦空间</title><year>2011</year><genre>科幻</genre></movie>';
    const rows = diffNfo(existing, buildMovieNfo(matchOf()));
    const byTag = new Map(rows.map((r) => [r.tag, r]));
    expect(byTag.get('year')).toMatchObject({ before: ['2011'], after: ['2010'], changed: true });
    expect(byTag.get('title')).toMatchObject({ changed: false });
    expect(byTag.get('genre')).toMatchObject({ before: ['科幻'], after: ['科幻', '动作'], changed: true });
    expect(byTag.get('plot')?.changed).toBe(true);
  });

  it('演员换了次序算变化（credits 排序会变），不是"集合相同就不动"', () => {
    const a = '<movie><actor>A</actor><actor>B</actor></movie>';
    const b = '<movie><actor>B</actor><actor>A</actor></movie>';
    expect(diffNfo(a, b).find((r) => r.tag === 'actor')?.changed).toBe(true);
  });

  it('草稿没写的字段若本机声明过，要占一行说会丢掉；两边都空则不占行', () => {
    const draft = buildShowNfo(matchOf({ mediaKind: 'series' }));
    expect(diffNfo(null, draft).some((r) => r.tag === 'runtime')).toBe(false);
    expect(diffNfo('<tvshow><runtime>45</runtime></tvshow>', draft).find((r) => r.tag === 'runtime')).toMatchObject({
      before: ['45'],
      after: [],
      changed: true,
    });
  });

  it('nfoFieldLabel 对名单外的标签退回原名，不编中文名', () => {
    expect(nfoFieldLabel('premiered')).toBe('首播日期');
    expect(nfoFieldLabel('mpaa')).toBe('mpaa');
  });

  it('三态各自的说法：absent 不谎称有文件，unreadable 不谎称没有', () => {
    const match = matchOf({ mediaKind: 'series' });
    const absent = buildNfoDraft(match, { xml: null, state: 'absent' });
    const unreadable = buildNfoDraft(match, { xml: null, state: 'unreadable' });
    const ok = buildNfoDraft(match, { xml: '<tvshow><title>错的</title></tvshow>', state: 'ok' });
    expect(absent.hasExisting).toBe(false);
    expect(unreadable.hasExisting).toBe(false);
    expect(unreadable.existingState).toBe('unreadable');
    expect(ok.hasExisting).toBe(true);
    expect(ok.diffs.find((r) => r.tag === 'title')?.before).toEqual(['错的']);
  });

  it('草稿文件名跟随类型，正文与 buildNfo 同源', () => {
    const draft = buildNfoDraft(matchOf(), { xml: null, state: 'absent' });
    expect(draft.fileName).toBe('movie.nfo');
    expect(draft.xml).toBe(buildMovieNfo(matchOf()));
  });
});
