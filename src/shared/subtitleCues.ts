/**
 * F03：字幕 cue 的正向序列化与几何变换（纯函数层）。
 *
 * 为什么单开一份而不是往 `src/player/` 里加：`SrtConverter` / `subtitleCodec` 是**播放器解码面**，
 * 它们的职责是"把字节变成 cue"，硬门禁明令不重写既有字幕链路；工作台要的是相反方向
 * （"把 cue 变成可导出、可挂载的文件"）以及平移/缩放这类几何校正。两者放一起会让一次工作台
 * 改动顺带动到三条既有加载链（远程轨 / 下载轨 / 侧车轨）。
 *
 * 类型上不依赖 `@/player/SrtConverter` 的 `ParsedCue`：这里是结构兼容的 `SubtitleCueLike`，
 * TS 结构化类型让两边直接互通，shared 层也不必反向 import 播放器（分层守卫的口径）。
 */
import type { SubtitleCueLike } from '@/types';

/** `5.2` / `-1` / `NaN` / `1e9` 都不能当时间码用 */
function finiteSec(value: number): boolean {
  return Number.isFinite(value);
}

/**
 * 秒 → `hh:mm:ss.mmm`（`comma = true` 出 SRT 的 `,` 分隔）。
 *
 * 负数一律钳到 0 而不是输出 `-00:00:01`：两种格式都没有负时间的合法表达，
 * 写出负号会被解析端整行丢掉，那等于静默删字幕。
 */
export function formatCueTimestamp(sec: number, comma = false): string {
  const clamped = finiteSec(sec) && sec > 0 ? sec : 0;
  const totalMs = Math.round(clamped * 1000);
  const h = Math.floor(totalMs / 3_600_000);
  const m = Math.floor((totalMs % 3_600_000) / 60_000);
  const s = Math.floor((totalMs % 60_000) / 1000);
  const ms = totalMs % 1000;
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  const tail = `${pad(m)}:${pad(s)}${comma ? ',' : '.'}${pad(ms, 3)}`;
  return `${pad(h)}:${tail}`;
}

/** 换行归一 + 首尾空白剥掉；工作台里所有"文本进、文本出"的入口都先过这一道 */
export function normalizeCueText(text: string): string {
  return (text ?? '').replace(/\r\n?/g, '\n').trim();
}

/**
 * 剥掉 VTT / SRT 的行内标记（`<i>`、`{\i1}`、`{\an8}`…）。
 *
 * 渲染层是 `{{ text }}`（textContent），标记不会被执行，但会**照原样显示成尖括号**——
 * 网络 provider 与模型输出都常带这些，工作台负责清成纯文本。刻意只做保守的形状剥离，
 * 不做 HTML 解析：这里不需要"理解"标记，只需要别把它显示出来。
 */
export function stripCueMarkup(text: string): string {
  return normalizeCueText(text)
    .replace(/<[^>\n]{0,80}>/g, '')
    .replace(/\{[^}\n]{0,80}\}/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .trim();
}

/** cue → WebVTT 正文（`WEBVTT` 头 + 空行分块，可被 `parseVtt` 原样读回） */
export function cuesToVtt(cues: SubtitleCueLike[], header = 'F03 字幕工作台'): string {
  const blocks = cues.map((cue, index) => {
    const text = stripCueMarkup(cue.text).replace(/\n{3,}/g, '\n\n');
    return `${index + 1}\n${formatCueTimestamp(cue.startSec)} --> ${formatCueTimestamp(cue.endSec)}\n${text}`;
  });
  return `WEBVTT ${header}\n\n${blocks.join('\n\n')}\n`;
}

/** cue → SubRip 正文（逗号毫秒，与 VTT 同一时间基准，不做 fps 换算） */
export function cuesToSrt(cues: SubtitleCueLike[]): string {
  return cues
    .map((cue, index) => {
      const text = stripCueMarkup(cue.text).replace(/\n{3,}/g, '\n\n');
      return `${index + 1}\n${formatCueTimestamp(cue.startSec, true)} --> ${formatCueTimestamp(cue.endSec, true)}\n${text}`;
    })
    .join('\n\n')
    .concat('\n');
}

/**
 * 整体平移（秒）。
 *
 * 只动查表基准之外的"这一版文件本身"：播放面板里的偏移是 `SubtitleManager.setTrackOffset`
 * 的会话级修正（不落 cue，见其 `textAt` 注释），这里则是**导出用的永久平移**——
 * 两者口径不同，所以各留各的入口，不互相覆盖。
 */
export function shiftCues(cues: SubtitleCueLike[], deltaSec: number): SubtitleCueLike[] {
  const delta = finiteSec(deltaSec) ? deltaSec : 0;
  return cues.map((cue) => ({ ...cue, startSec: Math.max(0, cue.startSec + delta), endSec: Math.max(0, cue.endSec + delta) }));
}

/**
 * 按比例缩放时间轴：整片 fps 不匹配（23.976 ↔ 25）时的唯一有效校正。
 *
 * 倍率取"源时长 / 目标时长"，所以传 1 就是原样；非正数与非有限数一律当 1 处理，
 * 免得一个脏参数把整份字幕压进第 0 秒。
 */
export function scaleCues(cues: SubtitleCueLike[], factor: number): SubtitleCueLike[] {
  const k = finiteSec(factor) && factor > 0 ? factor : 1;
  if (k === 1) return cues.map((cue) => ({ ...cue }));
  return cues.map((cue) => ({ ...cue, startSec: cue.startSec * k, endSec: cue.endSec * k }));
}

/** 清洗结果：留下的 + 被丢弃的分别报数，界面才能说"没漏，是这几条本来就不合法" */
export interface CueSanitizeResult {
  cues: SubtitleCueLike[];
  dropped: { nonFinite: number; empty: number; inverted: number };
}

/**
 * 丢掉解不出来的 cue：时间码非有限、结束不晚于开始、正文为空。
 *
 * 这是工作台对"乱码 / 空文件 / 越界时间码"那条验收的落点——**明确丢弃并计数**，
 * 而不是静默留一条空行或把时间倒着画回去。
 */
export function sanitizeCues(cues: SubtitleCueLike[]): CueSanitizeResult {
  const dropped = { nonFinite: 0, empty: 0, inverted: 0 };
  const kept: SubtitleCueLike[] = [];
  for (const cue of cues ?? []) {
    if (!cue || !finiteSec(cue.startSec) || !finiteSec(cue.endSec)) {
      dropped.nonFinite += 1;
      continue;
    }
    const text = stripCueMarkup(cue.text);
    if (text.length === 0) {
      dropped.empty += 1;
      continue;
    }
    const startSec = Math.max(0, cue.startSec);
    const endSec = Math.max(0, cue.endSec);
    // 钳位之后再看有没有剩长度：整条落在片头之前（负时间）的字幕没有可表达的位置，
    // 留一条 0→0 的 cue 只会显示一帧就消失，不如按「时间倒挂」如实丢弃
    if (endSec <= startSec) {
      dropped.inverted += 1;
      continue;
    }
    kept.push({ startSec, endSec, text });
  }
  kept.sort((a, b) => a.startSec - b.startSec);
  return { cues: kept, dropped };
}

/**
 * 内容指纹（FNV-1a 64 位，两个 32 位半段拼 16 位十六进制）。
 *
 * 不用 `crypto.subtle`：那是异步的，而且非安全上下文里整个对象是 undefined，
 * Web 端 http 部署会当场失效。这里只要"同一份内容稳定同号"，不要抗碰撞强度，
 * 纯算术的 FNV 两端一致、可单测。
 */
export function cueFingerprint(cues: SubtitleCueLike[]): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (const cue of cues) {
    const line = `${Math.round(cue.startSec * 1000)}|${Math.round(cue.endSec * 1000)}|${stripCueMarkup(cue.text)}`;
    for (let i = 0; i < line.length; i += 1) {
      const c = line.charCodeAt(i);
      h1 ^= c;
      h1 = Math.imul(h1, 0x01000193) >>> 0;
      h2 = (Math.imul(h2 ^ c, 0x811c9dc5) + (h1 >>> 16)) >>> 0;
    }
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

/** 按条数切块（翻译批量上限），空表回空数组而不是一块空 prompt */
export function chunkCues(cues: SubtitleCueLike[], size: number): SubtitleCueLike[][] {
  const n = Math.max(1, Math.floor(size));
  const out: SubtitleCueLike[][] = [];
  for (let i = 0; i < cues.length; i += n) out.push(cues.slice(i, i + n));
  return out;
}

/**
 * 双语合并：两条 cue 表按序号对位，时间码始终取源。
 *
 * 译文表短于源表时**只补缺的那部分**并保持对位不串台——宁可少一行双语，也不能把第 3 句
 * 挂到第 5 句的时间上（错位比缺一行更难发现）。
 */
export function mergeBilingual(
  source: SubtitleCueLike[],
  target: SubtitleCueLike[],
  order: 'source-first' | 'target-first' = 'source-first',
): SubtitleCueLike[] {
  return source.map((cue, index) => {
    const other = target[index];
    if (!other || !finiteSec(other.startSec) || !finiteSec(other.endSec)) return { ...cue };
    const top = stripCueMarkup(other.text);
    const bottom = stripCueMarkup(cue.text);
    if (!top || !bottom) return { ...cue };
    return {
      startSec: cue.startSec,
      endSec: cue.endSec,
      text: order === 'target-first' ? `${top}\n${bottom}` : `${bottom}\n${top}`,
    };
  });
}

/** cue 覆盖到的最后一刻（无 cue 回 0），用来判断平移后是否跑出片尾 */
export function cuesEndSec(cues: SubtitleCueLike[]): number {
  return (cues ?? []).reduce((max, cue) => (Number.isFinite(cue?.endSec) ? Math.max(max, cue.endSec) : max), 0);
}
