/**
 * SE-02 批次 F：搜索建议的第 2 路换成「本地片库」
 *
 * 这批要保证的是同一个词在建议里和在结果页里认得同一批片名——两侧共用
 * `normalizeTitleForMatch`，所以「流浪 地球」这种带空格的写法不再一边能选、一边搜不出。
 * 另一条同样重要：纯符号输入归一化后是空串，空串 `includes` 恒真会把整库都当成命中。
 */
import { describe, expect, it } from 'vitest';

import { getSearchSuggestions, getHotSearchTags } from '@/services/suggestService';

const works = (titles: string[]): Array<{ title: string }> => titles.map((title) => ({ title }));
/** 只挑片库那一路出来看：内置热词也会补位，整表断言会把「热词命中」算成本批的行为 */
const libraryHits = (
  keyword: string,
  limit: number,
  historyItems: string[],
  items: Array<{ title: string }>,
): string[] =>
  getSearchSuggestions(keyword, limit, historyItems, items)
    .filter((s) => s.source === 'library')
    .map((s) => s.text);

describe('suggestService 本地片库那一路（SE-02 批次 F）', () => {
  it('片名里的空格与全角标点不再把同一个写法劈成两个：与查询侧同一归一化', () => {
    const hit = getSearchSuggestions('流浪地球', 8, [], works(['流浪 地球']));
    expect(hit[0]).toMatchObject({ text: '流浪 地球', source: 'library' });
    expect(libraryHits('流浪地球', 8, [], works(['流浪 地球']))).toEqual(['流浪 地球']);
    expect(libraryHits('阿凡达水之道', 8, [], works(['阿凡达（水之道）']))).toEqual(['阿凡达（水之道）']);
  });

  it('纯符号输入归一化后为空串，这一路直接不给（否则整库都算命中）', () => {
    expect(getSearchSuggestions('。', 8, [], works(['流浪地球', '三体']))).toEqual([]);
    expect(getSearchSuggestions('！～', 8, [], works(['流浪地球']))).toEqual([]);
  });

  it('空关键词不给任何建议', () => {
    expect(getSearchSuggestions('   ', 8, ['流浪地球'], works(['流浪地球']))).toEqual([]);
  });

  it('历史优先、片库补位，同一片名不出现两次', () => {
    const hit = getSearchSuggestions('流浪', 8, ['流浪地球'], works(['流浪地球', '流浪地球 2']));
    expect(hit.slice(0, 2).map((s) => [s.source, s.text])).toEqual([
      ['history', '流浪地球'],
      ['library', '流浪地球 2'],
    ]);
    expect(hit.filter((s) => s.text === '流浪地球')).toHaveLength(1);
  });

  it('limit 到数即停：历史占满时片库那一路不会挤进来', () => {
    const hit = getSearchSuggestions('流浪', 2, ['流浪地球', '流浪地球2'], works(['流浪地球三部曲']));
    expect(hit).toHaveLength(2);
    expect(hit.every((s) => s.source === 'history')).toBe(true);
  });

  it('没给片库数据时行为与旧版一致：只剩历史与热词', () => {
    const hit = getSearchSuggestions('三体', 8, [], []);
    expect(hit.map((s) => s.source)).toContain('hot');
  });

  it('热词清单仍是内置那一份，不受本批改影响', () => {
    expect(getHotSearchTags(3)).toEqual(['流浪地球', '三体', '庆余年']);
  });
});
