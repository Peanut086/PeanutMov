/**
 * 分块流式 JSON 值读取（BK-03 第 5 条的实现，**当前不在生产路径上**）
 *
 * <h3>为什么做出来又关掉</h3>
 * §5.7 第 5 条要求「大备份流式解析或分块，避免一次性读入内存」。这条链做出来了，也和
 * `JSON.parse` 逐字对齐了（见 `tests/unit/backupStream.spec.ts` 63 例），但 2026-12-11 的
 * 三臂受控基准（同页同数据、ABBA 镜像序、`--enable-precise-memory-info` + OS 级工作集采样）
 * 给出的是反向结论：8.03 MB 正文上分块臂总耗时中位 **581.6 ms vs 一次性 253.0 ms**，
 * 渲染进程工作集增量中位 **48.4 MB vs 23.5 MB**；6.43 MB 那一档是 **447.9 vs 171.1** 与
 * **39.7 vs 15.6**——两条臂的差值不随正文变大而收窄（工作集反而稳定多 ~24 MB），所以
 * 「备份够大就会翻盘」这个前提是错的。原因在成本结构：一次性读入的那份 UTF-16 正文挂在
 * Blink 外部串上（`usedJSHeapSize` 看不见、实测增量 0 MB），而分块把「一次大分配」换成
 * 每补一块的 `+=` 与压实切片，反而抬高瞬时工作集。真正的内存地板是**摘要用的规范化字符串
 * 与解析出来的对象图**，分块不碰它们。详见 §5.7 的 BK-03 实施实况与
 * `docs/05-测试报告/evidence/bk03e-bench-2026-12-11/`。
 *
 * 于是 {@link BACKUP_STREAM_MIN_BYTES} 被设为不可达：生产两条入口都走一次性读正文 +
 * `JSON.parse`，Worker 那条照旧（主线程占用与这条无关）。留这个模块不是留着不用——
 * 它是那组读数的可复现载体（基准页拿 `minStreamBytes: 0` 强制它上场），也是「谁将来想
 * 抬回这个门槛」必须先过的等价性闸门。
 *
 * <h3>它若重新上场，解决的是哪一份内存</h3>
 * `await file.text()` 会先把整篇正文变成**一条 JS 字符串**（UTF-16 存放，5.53 MB 的备份约
 * 11 MB），而它只是 `JSON.parse` 的中间物。这里改成按字节窗口滑动：同一时刻手上只有一块
 * （默认 256 KB）解码后的文本，扫过当前成员起点之前的字符就丢掉。
 *
 * <h3>为什么按字节补块、按字符扫描是安全的</h3>
 * JSON 的结构字符（`"` `\` `{` `}` `[` `]` `,` `:`）全是 ASCII，UTF-8 多字节序列的每个字节都
 * ≥ 0x80，永远不会伪装成结构字符；`TextDecoder(stream: true)` 又保证跨块被劈开的多字节字符
 * 不会解成两个残缺码元。所以「块边界」对扫描器是透明的：边界只会落在我不解释的原始字节里。
 *
 * <h3>与 `JSON.parse` 逐字一致，靠的是分工而不是保证</h3>
 * 扫描器只回答「这个值到哪结束」，取值语义仍归 `JSON.parse`：
 * - 数字与带转义的字符串一律交给 `JSON.parse` 解析那一段（`\u`、`1e400` → `Infinity`、`-0`、
 *   超长数字字面量的舍入都是 V8 的行为，不在本文件重写）；
 * - **无反斜杠的字符串**直接取引号内的原文——JSON 里未转义的引号内文本就是字面码元，而裸
 *   控制字符（< 0x20）在定界时已按 `JSON.parse` 的口径拒掉，所以两者必然同值；
 * - 对象用 `Object.defineProperty` 落键：`out[key] = value` 遇到 `"__proto__"` 会触发原型
 *   setter（`JSON.parse` 把它当普通自有数据属性），那是真实的注入面；重复键「后值胜、键位按
 *   首次出现」也与 `JSON.parse` 一致；
 * - 尾逗号（`{"a":1,}`）、结尾垃圾（`{} x`）、键不用双引号：`JSON.parse` 拒，这里也拒。
 *
 * <h3>不确定就交回去，不猜</h3>
 * 任何「扫描器看不太懂」的形态都抛 {@link BackupStreamFallback}，由调用方回退到一次性读取。
 * 于是这个模块不可能悄悄改变备份的解析结论：要么给出与 `JSON.parse` 相同的值，要么根本不给出
 * 值。A6② 的正文摘要本身又是一次全量对账，两道叠着才算数。
 *
 * <h3>性能形态：为什么长成「同步扫描 + 只在见底处 await」</h3>
 * 第一版逐字节 `await byteAt()`，n=8000 实测比一次性臂慢 6.5 倍；改成「窗口内同步扫、见底才
 * 补块」仍慢 3.4 倍，因为每成员要穿两次 Promise、每叶子多一次 `TextDecoder` 加 `JSON.parse`。
 * 现在只有三种情况会 await：补块、进入嵌套容器、等嵌套容器返回；叶子一律同步定界后直接切
 * 文本。剩下的差距是「用 JS 扫一遍」对上「V8 的 C++ 解析器」的固有差距，不是本文件的额外开销；
 * 分段成本看跑分页的 `phaseProbe`（正文读取 / `JSON.parse` / 分块扫描 / 归一化 / 正则化 /
 * SHA-256 各一段），窗口是否真在滑动看它的取块次数与累计字节数。
 */

/** 备份文件的分块字节源。`File` 与测试夹具共用同一条链，所以只要求这两个能力 */
export interface BackupByteSource {
  /** 总字节数；实际可读长度以 `read` 返回空数组为准（EOF） */
  readonly size: number;
  /** 读 `[offset, offset + length)`：越界按实际可用长度返回，空数组表示读到末尾 */
  read(offset: number, length: number): Promise<Uint8Array>;
}

/** 一次补块的字节数。太小会让 `read` 次数与固定开销一起涨，太大就吃不到分块的红利 */
export const BACKUP_STREAM_CHUNK_BYTES = 256 * 1024;

/**
 * 走分块臂的体积门槛（字节）。**不可达 = 分块不在生产路径上**，理由与读数见文件头；
 * 要重新评估就把这里改回 `2 * 1024 * 1024` 并复跑 `scripts/bench-backup-parse.cjs`
 * （三臂 + 工作集采样），别只凭「文件更大了大概就划算」上线。
 */
export const BACKUP_STREAM_MIN_BYTES = Number.POSITIVE_INFINITY;

/** 递归上限：超了就交回一次性解析（`JSON.parse` 自己的深度限制由 V8 管） */
const MAX_DEPTH = 64;

const SPACE = 0x20;
const TAB = 0x09;
const LF = 0x0a;
const CR = 0x0d;
const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const COLON = 0x3a;
const COMMA = 0x2c;
const OPEN_BRACE = 0x7b;
const CLOSE_BRACE = 0x7d;
const OPEN_BRACKET = 0x5b;
const CLOSE_BRACKET = 0x5d;

/** 扫描器看不懂这个文档——调用方回退到一次性读取，别把「我没读懂」伪装成「文件坏了」 */
export class BackupStreamFallback extends Error {
  constructor(reason: string) {
    super(`流式解析需要回退一次性读取：${reason}`);
    this.name = 'BackupStreamFallback';
  }
}

function fallback(reason: string): BackupStreamFallback {
  return new BackupStreamFallback(reason);
}

/**
 * 「窗口见底，补一块再从本成员起点重来」——不是错误，也不跨层传播。
 *
 * 只在同步扫描器里抛、只在**本层成员循环**里接。嵌套容器的补块由它自己那层的循环处理，所以
 * 一次重试只重扫「本层这一个成员」，不会出现「补一块就把整个数组从头再扫一遍」的平方级退化。
 */
class NeedMore {}

/**
 * 解码文本的滑动窗口。
 *
 * `base` 是 `text[0]` 的绝对字符下标，`mark` 是「本层当前成员的起点」——压实只走到 `mark`，
 * 因为成员定界之后没人再回看它前面的字节（`mark` 之后的区域只会被更深的层写过，而那之后
 * 本层只剩向前扫分隔符这一件事）。文本只在补块时切片与拼接（每块两次 O(窗口) 拷贝）：
 * 逐成员切片会让 V8 反复摊平绳子串，那是实测过的坑。
 */
class TextWindow {
  private text = '';
  private base = 0;
  private bytesRead = 0;
  private exhausted = false;
  private readonly decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  /** 本层成员起点（压实界），由 {@link beginMember} 设置 */
  private mark = 0;
  /** 「上一次从 `pendingFrom` 起扫到 `pendingAt` 停住」：只被同一起点的扫描取走一次 */
  private pendingFrom = -1;
  private pendingAt = -1;
  pos = 0;

  constructor(
    private readonly src: BackupByteSource,
    private readonly chunkBytes: number,
  ) {}

  /** 已解码文本末尾的绝对下标 */
  get end(): number {
    return this.base + this.text.length;
  }

  /** 开始一个成员：本成员的重试与压实都以它为界 */
  beginMember(): void {
    this.mark = this.pos;
  }

  /** 已解码文本里取一个码元；越过窗口末端返回 -1（是 EOF 还是待补块由调用方判） */
  private char(abs: number): number {
    const i = abs - this.base;
    if (i < 0) throw fallback('回看了已丢弃的字符区间');
    return i < this.text.length ? this.text.charCodeAt(i) : -1;
  }

  /**
   * 推进游标到下一个非空白字符并返回它；文档在游标处结束返回 -1。
   *
   * 空白扫描是无状态的（扫过的都是要丢的空白），所以见底时抛 {@link NeedMore} 后**不需要**
   * 续扫提示，游标停在哪就从哪继续；调用方要么本层循环重试，要么用 {@link nextTokenFill} 就地补块。
   */
  nextNonSpace(): number {
    for (;;) {
      const c = this.char(this.pos);
      if (c >= 0) {
        if (c !== SPACE && c !== TAB && c !== LF && c !== CR) return c;
        this.pos += 1;
        continue;
      }
      if (this.exhausted) return -1;
      throw new NeedMore();
    }
  }

  /** 字符串定界：返回闭合引号之后的下标；`from` 处必须是引号。裸控制字符按 `JSON.parse` 的口径拒 */
  scanString(from: number): number {
    let i = this.takeResume(from) ?? from + 1;
    for (;;) {
      const c = this.char(i);
      if (c < 0) {
        if (this.exhausted) throw fallback('字符串没有闭合引号');
        throw this.needMore(from, i);
      }
      if (c === BACKSLASH) {
        // 连下一字节一起跳过：它落在窗口外也没关系，下一轮 `char(i)` 会带上续扫位置抛回退
        i += 2;
        continue;
      }
      if (c === QUOTE) return i + 1;
      if (c < SPACE) throw fallback('字符串里有未转义的控制字符');
      i += 1;
    }
  }

  /** 裸值（数字 / `true` / `false` / `null`）的结束下标：到分隔符为止，文档末尾也算 */
  scanBare(from: number): number {
    let i = this.takeResume(from) ?? from + 1;
    for (;;) {
      const c = this.char(i);
      if (c < 0) {
        if (this.exhausted) return Math.max(i, this.end);
        throw this.needMore(from, i);
      }
      if (c === COMMA || c === CLOSE_BRACE || c === CLOSE_BRACKET || c === SPACE || c === TAB || c === LF || c === CR) return i;
      i += 1;
    }
  }

  /** 取 `[from, to)` 的文本；越界就是不变量被破坏，交回去而不是猜一个值 */
  slice(from: number, to: number): string {
    if (from < this.base) throw fallback('回看了已丢弃的字符区间');
    if (to > this.end) throw fallback('取值区间跨越了窗口边界');
    return this.text.slice(from - this.base, to - this.base);
  }

  /** 补一块：先压实到 `mark`，再顺序解码追加；源见底就标 EOF */
  async refill(): Promise<void> {
    if (this.exhausted) return;
    if (this.mark > this.base) {
      this.text = this.text.slice(this.mark - this.base);
      this.base = this.mark;
    }
    const part = await this.src.read(this.bytesRead, this.chunkBytes);
    if (!part || part.length === 0) {
      this.exhausted = true;
      return;
    }
    this.bytesRead += part.length;
    this.text += this.decoder.decode(part, { stream: true });
  }

  /** 记下「从 `from` 扫到 `at` 停住」，供同一起点的下一次扫描续扫（长值跨块时避免平方级重扫） */
  private needMore(from: number, at: number): NeedMore {
    this.pendingFrom = from;
    this.pendingAt = at;
    return new NeedMore();
  }

  /** 取走属于这个起点的续扫位置；不是同一起点就不取（提示只能兑现一次） */
  private takeResume(from: number): number | undefined {
    if (this.pendingFrom !== from) return undefined;
    this.pendingFrom = -1;
    return this.pendingAt;
  }
}

/** 无反斜杠、无裸控制字符：引号内就是字面码元，与 `JSON.parse` 必然同值，不必再解析一遍 */
function leafOf(span: string, quoted: boolean): unknown {
  if (span.length === 0) throw fallback('取到空值区间');
  if (quoted) {
    if (span.indexOf('\\') < 0) return span.slice(1, span.length - 1);
    return parseLeaf(span);
  }
  if (span === 'true') return true;
  if (span === 'false') return false;
  if (span === 'null') return null;
  return parseLeaf(span);
}

/** 需要语义的值（数字字面量、带转义的字符串）交回 `JSON.parse`：这些规则不在本文件重写 */
function parseLeaf(span: string): unknown {
  try {
    return JSON.parse(span) as unknown;
  } catch (e) {
    throw fallback(`叶子值无法解析：${String(e)}`);
  }
}

/**
 * 键必须与 `JSON.parse` 一样按自有属性落下来：`out['__proto__'] = v` 会触发原型 setter，
 * 而 `JSON.parse` 把它当成普通自有数据属性——那是真实的注入面。
 */
function setMember(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
}

/** 无状态的空白跳过：见底就就地补块，不回退游标（所以任何层都能安全调用） */
async function nextTokenFill(win: TextWindow): Promise<number> {
  for (;;) {
    try {
      return win.nextNonSpace();
    } catch (e) {
      if (!(e instanceof NeedMore)) throw e;
      await win.refill();
    }
  }
}

/** 读一个值：容器交给本层以下的循环，叶子同步定界后直接切文本 */
async function readValue(win: TextWindow, depth: number): Promise<unknown> {
  if (depth > MAX_DEPTH) throw fallback(`嵌套超过 ${MAX_DEPTH} 层`);
  const first = await nextTokenFill(win);
  if (first < 0) throw fallback('文档在值的位置就结束了');
  if (first === OPEN_BRACE) {
    win.pos += 1;
    return readMembers(win, depth + 1, true);
  }
  if (first === OPEN_BRACKET) {
    win.pos += 1;
    return readMembers(win, depth + 1, false);
  }
  const from = win.pos;
  const quoted = first === QUOTE;
  const end = quoted ? win.scanString(from) : win.scanBare(from);
  const span = win.slice(from, end);
  win.pos = end;
  return leafOf(span, quoted);
}

/**
 * 容器成员循环（对象 / 数组共用）。`win.pos` 此刻已越过 `{` / `[`。
 *
 * 本层只接自己扫出来的 {@link NeedMore}：复位到本成员起点、补一块、重试。复位是安全的，因为
 * 压实界 `mark` 正是这个起点；而嵌套层自己消化它的补块，返回后本层只剩向前扫分隔符，
 * 再不会回看已丢弃的区间。
 */
async function readMembers(win: TextWindow, depth: number, object: boolean): Promise<unknown> {
  const obj: Record<string, unknown> | null = object ? {} : null;
  const arr: unknown[] | null = object ? null : [];
  let sawMember = false;
  for (;;) {
    const start = win.pos;
    win.beginMember();
    try {
      const head = await nextTokenFill(win);
      if (head < 0) throw fallback(object ? '对象没有闭合花括号' : '数组没有闭合方括号');
      if (head === (object ? CLOSE_BRACE : CLOSE_BRACKET)) {
        // `{,}` 与 `{"a":1,}` 都归这一条：`JSON.parse` 不认尾逗号
        if (sawMember) throw fallback(object ? '对象里出现了尾逗号' : '数组里出现了尾逗号');
        win.pos += 1;
        return obj ?? arr;
      }
      if (obj) {
        if (head !== QUOTE) throw fallback('对象的键不是双引号字符串');
        // 键的定界从**词元位置**起，不是从 `start` 起：真实备份正文是缩进过的
        // （`JSON.stringify(..., null, 2)`），`start` 到 `win.pos` 之间是空白，从它起扫会把
        // 缩进当成引号内内容，把键的闭合引号读成开始引号。
        const keyStart = win.pos;
        const keyEnd = win.scanString(keyStart);
        const key = leafOf(win.slice(keyStart, keyEnd), true);
        if (typeof key !== 'string') throw fallback('键解析结果不是字符串');
        win.pos = keyEnd;
        if ((await nextTokenFill(win)) !== COLON) throw fallback('键后面不是冒号');
        win.pos += 1;
        setMember(obj, key, await readValue(win, depth));
      } else {
        arr?.push(await readValue(win, depth));
      }
      sawMember = true;

      const sep = await nextTokenFill(win);
      if (sep === (object ? CLOSE_BRACE : CLOSE_BRACKET)) {
        win.pos += 1;
        return obj ?? arr;
      }
      if (sep !== COMMA) throw fallback(object ? '成员后面既不是逗号也不是花括号' : '元素后面既不是逗号也不是方括号');
      win.pos += 1;
    } catch (e) {
      if (!(e instanceof NeedMore)) throw e;
      win.pos = start;
      await win.refill();
    }
  }
}

/**
 * 字节流 → JS 值，与 `JSON.parse(整篇文本)` 等价（不等价的情形一律抛 {@link BackupStreamFallback}）。
 *
 * 顶层也要盯住：值结束后还有非空白内容就交回去——`JSON.parse('{} x')` 是拒的，这里若放行，
 * 同一份备份就会因「从哪个入口读」而得到两种结论。
 */
export async function readJsonStream(
  src: BackupByteSource,
  chunkBytes: number = BACKUP_STREAM_CHUNK_BYTES,
): Promise<unknown> {
  const win = new TextWindow(src, chunkBytes);
  await win.refill();
  for (;;) {
    const start = win.pos;
    win.beginMember();
    try {
      const value = await readValue(win, 0);
      if ((await nextTokenFill(win)) >= 0) throw fallback('文档末尾还有多余内容');
      return value;
    } catch (e) {
      if (!(e instanceof NeedMore)) throw e;
      win.pos = start;
      await win.refill();
    }
  }
}

/**
 * 能不能对某个文件用流式路径：需要 `File.slice()` + `Blob.arrayBuffer()` 两件都在。
 * 缺一件就回一次性读取，不为了「用上优化」去猜一个能读的假姿势。
 */
export function canStreamFile(file: File): boolean {
  return typeof file === 'object' && typeof file.slice === 'function' && typeof file.arrayBuffer === 'function';
}

/** `File` → 分块字节源（`slice` 之后才 `arrayBuffer`，一次手上只有一块） */
export function byteSourceOf(file: File): BackupByteSource {
  return {
    size: file.size,
    read: async (offset: number, length: number) => {
      const part = file.slice(offset, Math.min(offset + length, file.size));
      return new Uint8Array(await part.arrayBuffer());
    },
  };
}
