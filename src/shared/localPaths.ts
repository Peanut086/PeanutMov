/**
 * 本地相对路径的公共口径（IM-02 落库形状 + HM-01/HM-02B 的目录与主干切分）
 *
 * 这里的规则必须**只有一个实现**：`localFiles.relativePath` 由 `localScanService` 规范化后落库
 * （`/` 分隔、无前导斜杠、无 `.`/`..`），而 HM-01 的「含字幕」小标和 HM-02B 的作品投影
 * 都要从同一条路径推出目录与主干。两处各写一份的后果不是算错一次，而是**首页说「有字幕」、
 * 片库页说「没有」**——同一个文件在两个界面上给出矛盾答案，用户无从发现哪份是错的。
 */

/** 所在目录的相对路径；根目录下的文件返回 `''`（与投影的 `dirPath` 同一值域） */
export function dirOfPath(path: string): string {
  const idx = path.lastIndexOf('/');
  return idx < 0 ? '' : path.slice(0, idx);
}

/** 文件名叶子（含扩展名）：解析器吃的是「这个名字」，不是它在树里的位置 */
export function nameOfPath(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

/** 文件名主干（去最后一段扩展名、小写）：字幕与视频的配对只看它 */
export function stemOfPath(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return (dot > 0 ? name.slice(0, dot) : name).toLowerCase();
}

/**
 * 一条字幕主干是否属于这个视频主干：完全相同，或以「视频主干 + `.`」开头。
 *
 * 后半句是为了 `士兵突击.S01E10.zh.srt` 这类多语言命名——它们确实就是这一集的字幕。
 * 再宽的模糊匹配（剥掉季集号再比、按相似度比）就会把隔壁那部的字幕算进来，
 * 而界面上只有「含字幕」三个字可说，猜错了用户没有任何途径发现。
 */
export function subtitleStemMatchesVideo(subtitleStem: string, videoStem: string): boolean {
  return subtitleStem === videoStem || subtitleStem.startsWith(`${videoStem}.`);
}

/** 目录 → 该目录下的字幕主干；配对判定复用 `subtitleStemMatchesVideo`，不另起规则 */
export function hasSubtitleSidecar(
  dir: string,
  videoStem: string,
  stemsByDir: Map<string, string[]>,
): boolean {
  const stems = stemsByDir.get(dir);
  if (!stems) return false;
  return stems.some((stem) => subtitleStemMatchesVideo(stem, videoStem));
}
