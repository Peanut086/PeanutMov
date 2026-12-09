/**
 * 本地文件的「集键」唯一口径（HI-01 批次 B 从 `playbackLocatorService` 抽出）。
 *
 * 为什么单开一页而不是留在使用它的那个服务里：`episodeKey` 既是版本面板的分组键
 * （`playbackLocatorService.listVersions` / `resolveLocalWork`），又是作品级投影卡片
 * 的起播线索（`workHistoryService` 要拿 `fileId` 反推出「点这张卡该打开哪一集」）。
 * 两处各写一份，就会出现「版本面板里叫 `1|8`、投影卡片里叫 `movie`」——那是静默播错集，
 * 不是显示瑕疵。抽成叶子模块而不是互相 import：两个服务都不该为了一个字符串口径认识对方。
 *
 * 口径与 `parseLocalFileName` 一致：用户确认（`LocalParseOverride`）压过文件名推断，
 * 没有集号的文件一律并到 `movie`。
 */
import { dirOfPath, nameOfPath } from '@/shared/localPaths';
import { parseLocalFileName } from '@/sources/mapping/localFileNameParser';
import type { LocalFileEntry, LocalParseOverride } from '@/types';

/** 该字段是不是被显式确认过（`patch.season = null` 是「确认无季」，与「没确认」不同） */
function asserted(patch: LocalParseOverride['patch'] | undefined, key: keyof LocalParseOverride['patch']): boolean {
  return patch !== undefined && Object.prototype.hasOwnProperty.call(patch, key);
}

export interface LocalEpisodeInfo {
  episodeKey: string;
  episodeNumber: number | null;
}

/** 一个本地文件的集键与集号（确认压过推断） */
export function localEpisodeInfoOf(entry: LocalFileEntry, override: LocalParseOverride | null): LocalEpisodeInfo {
  const parsed = parseLocalFileName({
    fileName: nameOfPath(entry.relativePath),
    dirPath: dirOfPath(entry.relativePath),
  });
  const patch = override?.patch;
  const episode = patch && asserted(patch, 'episode') ? (patch.episode ?? null) : parsed.episode;
  const season = patch && asserted(patch, 'season') ? (patch.season ?? null) : parsed.season;
  // 没有集号的文件全部并到 `movie`：目录级作品本来就是一部片，逐个列出来让用户认
  return {
    episodeKey: episode === null ? 'movie' : `${season ?? '-'}|${episode}`,
    episodeNumber: episode,
  };
}
