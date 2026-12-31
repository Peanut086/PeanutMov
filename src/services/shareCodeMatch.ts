import type { MediaItem, SearchResultGroup } from '@/types';
import type { ShareCodePayload } from '@/services/shareCodeService';
import { normalizeTitleForMatch } from '@/sources/douban/playMatch';
import { showIdentityOf } from '@/services/searchAggregate';

const SEASON_LABEL_RE =
  /第\s*(?:[0-9]{1,3}|[一二两三四五六七八九十百零]{1,4})\s*[季部篇]|\b(?:season|series)\s*[0-9]{1,2}\b|\bs\s*[0-9]{1,2}\b|(?:[0-9]{1,3}|[一二两三四五六七八九十]{1,4})\s*[-–~至]\s*s?\s*(?:[0-9]{1,3}|[一二两三四五六七八九十]{1,4})\s*[季部篇]?/gi;

function baseTitleOf(title: string): string {
  const stripped = title.replace(SEASON_LABEL_RE, ' ');
  return normalizeTitleForMatch(stripped) || normalizeTitleForMatch(title);
}

function yearOfItem(item: MediaItem): number | null {
  if (item.year !== null) return item.year;
  const match = item.title.match(/\b((?:19|20)\d{2})\b(?![集话期])/);
  if (!match) return null;
  const year = Number.parseInt(match[1]!, 10);
  return year >= 1900 && year <= 2099 ? year : null;
}

function isStrongMatch(code: Pick<ShareCodePayload, 'title' | 'year'>, item: MediaItem): boolean {
  if (baseTitleOf(item.title) !== baseTitleOf(code.title)) return false;
  const targetSeason = showIdentityOf(code.title).season;
  const itemSeason = showIdentityOf(item.title).season;
  if (targetSeason !== null && itemSeason !== targetSeason) return false;
  if (code.year !== null && yearOfItem(item) !== code.year) return false;
  return true;
}

export interface ShareCodeChoice {
  key: string;
  title: string;
  year: number | null;
  season: number | null;
  items: MediaItem[];
}

type RankedChoice = ShareCodeChoice & { strong: boolean };

export type ShareCodeResolution =
  | { kind: 'play'; choice: ShareCodeChoice; item: MediaItem }
  | { kind: 'choose'; choices: ShareCodeChoice[] }
  | { kind: 'none' };

function variantOf(item: MediaItem): { year: number | null; season: number | null } {
  return {
    year: yearOfItem(item),
    season: showIdentityOf(item.title).season,
  };
}

function choicesOf(code: Pick<ShareCodePayload, 'title' | 'year'>, groups: SearchResultGroup[]): RankedChoice[] {
  const targetBase = baseTitleOf(code.title);
  if (!targetBase) return [];
  const choices: RankedChoice[] = [];
  for (const group of groups) {
    const baseItems = group.items.filter((item) => baseTitleOf(item.title) === targetBase);
    if (baseItems.length === 0) continue;
    const byVariant = new Map<string, { year: number | null; season: number | null; items: MediaItem[] }>();
    for (const item of baseItems) {
      const variant = variantOf(item);
      const key = `${variant.year ?? 'unknown'}:${variant.season ?? 'na'}`;
      const bucket = byVariant.get(key);
      if (bucket) bucket.items.push(item);
      else byVariant.set(key, { ...variant, items: [item] });
    }
    for (const [variantKey, bucket] of byVariant) {
      const representative = bucket.items[0]!;
      choices.push({
        key: `${group.key}:${variantKey}`,
        title: representative.title,
        year: bucket.year,
        season: bucket.season,
        items: bucket.items,
        strong: bucket.items.some((item) => isStrongMatch(code, item)),
      });
    }
  }
  return choices;
}

export function resolveShareCodeMatch(
  code: Pick<ShareCodePayload, 'title' | 'year'>,
  groups: SearchResultGroup[],
): ShareCodeResolution {
  const all = choicesOf(code, groups);
  if (all.length === 0) return { kind: 'none' };
  const strong = all.filter((choice) => choice.strong);
  if (strong.length === 1) {
    const [choice] = strong;
    return { kind: 'play', choice, item: choice.items[0]! };
  }
  const choices = (strong.length > 1 ? strong : all).map(
    (choice): ShareCodeChoice => ({
      key: choice.key,
      title: choice.title,
      year: choice.year,
      season: choice.season,
      items: choice.items,
    }),
  );
  return { kind: 'choose', choices };
}
