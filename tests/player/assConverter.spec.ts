import { describe, expect, it } from 'vitest';

import { activeAssCues, parseAss, parseAssTime } from '@/player/AssConverter';
import { styleToSpanStyle } from '@/player/assTypes';

/**
 * MD-04 批次 B：ASS / SSA 解析（验收标准 4 的解析半）。
 *
 * 钉三件事：
 * 1. **不支持的标签只丢标签，不丢文本**——一处 `\be` 不该让整句台词消失；
 * 2. **坏行不抛**：ASS 头部各家压制工具写法不一，抛异常等于把整条字幕判死；
 * 3. 单位口径：`\k` 是厘秒、`\t` / `\fad` / `\move` 是毫秒，混一次就差 10 倍。
 *
 * 样式换算（PlayRes → 视口、颜色、描边）在 `assRender.spec.ts`，这里只管"读对了没有"。
 */

const HEADER = [
  '[Script Info]',
  'Title: test',
  'PlayResX: 1920',
  'PlayResY: 1080',
  '',
  '[V4+ Styles]',
  'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
  'Style: Default,Arial,48,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,2,1,2,30,30,30,1',
  'Style: Karaoke,微软雅黑,56,&H000000FF,&H00FFFFFF,&H00000000,&H00000000,-1,0,0,0,100,100,0,0,1,3,2,8,20,20,40,1',
  '',
  '[Events]',
  'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
].join('\n');

function ass(events: string[], header = HEADER): string {
  return `${header}\n${events.join('\n')}\n`;
}

describe('头部与样式表', () => {
  it('读 PlayResX / PlayResY，缺失时用 libass 默认 384×288', () => {
    const doc = parseAss(ass(['Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,hi']));
    expect([doc.playResX, doc.playResY]).toEqual([1920, 1080]);
    const bare = parseAss('[Events]\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,hi');
    expect([bare.playResX, bare.playResY]).toEqual([384, 288]);
  });

  it('样式行的颜色按 BBGGRR 解，alpha 0 = 不透明', () => {
    const doc = parseAss(ass([]));
    const karaoke = doc.styles.karaoke;
    expect(karaoke?.primary).toEqual({ r: 255, g: 0, b: 0, a: 0 });
    expect(karaoke?.secondary).toEqual({ r: 255, g: 255, b: 255, a: 0 });
    // &H80000000 → alpha 0x80 = 半透明
    expect(doc.styles.default?.back.a).toBe(128);
  });

  it('样式保留字号 / 粗体(-1 也算开) / 对齐 / 边距 / 描边阴影', () => {
    const doc = parseAss(ass([]));
    const k = doc.styles.karaoke;
    expect(k?.size).toBe(56);
    expect(k?.bold).toBe(true);
    expect(k?.alignment).toBe(8);
    expect([k?.marginL, k?.marginR, k?.marginV]).toEqual([20, 20, 40]);
    expect([k?.outlineWidth, k?.shadowDepth, k?.borderStyle]).toEqual([3, 2, 1]);
  });

  it('自定义 Format 顺序照 Format 行取字段，不按位置硬数', () => {
    // SSA v4 的真实形状：没有 Layer，Style 在中间，Text 仍在最后
    const header = [
      '[V4+ Styles]',
      // 把 Name 挪到最后——压制工具真会这么写
      'Format: Fontname, Fontsize, PrimaryColour, OutlineColour, BackColour, SecondaryColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding, Name',
      'Style: V font,24,&H0000FF00,&H00000000,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,1,0,5,10,10,10,1,Custom',
      '[Events]',
      'Format: Marked, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
      'Dialogue: Marked=0,0:00:01.00,0:00:02.00,Custom,,0,0,0,,换序了，还有逗号',
    ].join('\n');
    const doc = parseAss(header);
    expect(doc.styles.custom?.font).toBe('V font');
    expect(doc.cues[0]?.text).toBe('换序了，还有逗号');
    expect(doc.cues[0]?.alignment).toBe(5);
  });
});

describe('事件行', () => {
  it('时间轴解成秒，支持逗号小数与毫秒三位', () => {
    expect(parseAssTime('0:01:25.50')).toBeCloseTo(85.5, 5);
    expect(parseAssTime('0:01:25,5')).toBeCloseTo(85.5, 5);
    expect(parseAssTime('1:00:00.000')).toBeCloseTo(3600, 5);
    expect(Number.isNaN(parseAssTime('25.5'))).toBe(true);
    expect(Number.isNaN(parseAssTime('abc'))).toBe(true);
  });

  it('坏时间轴的事件跳过，但同文件的其它事件照常出（永不整条判死）', () => {
    const doc = parseAss(
      ass([
        'Dialogue: 0,not-a-time,0:00:02.00,Default,,0,0,0,,坏行',
        'Dialogue: 0,0:00:03.00,0:00:04.00,Default,,0,0,0,,好行',
      ]),
    );
    expect(doc.cues).toHaveLength(1);
    expect(doc.cues[0]?.text).toBe('好行');
  });

  it('Comment 行参与 Format 但不渲染；缺 Style 或指向不存在的样式落 Default', () => {
    const doc = parseAss(
      ass([
        'Comment: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,被注释的',
        'Dialogue: 0,0:00:03.00,0:00:04.00,NonExist,,0,0,0,,指向不存在的样式',
        'Dialogue: 0,0:00:05.00,0:00:06.00,,,0,0,0,,没写样式名',
      ]),
    );
    expect(doc.cues.map((c) => c.text)).toEqual(['指向不存在的样式', '没写样式名']);
    expect(doc.cues[0]?.spans[0]?.style.size).toBe(48);
  });

  it('文件里根本没有 Default 样式时用内置兜底，字号仍可用', () => {
    const doc = parseAss(['[Events]', 'Dialogue: 0,0:00:01.00,0:00:02.00,Whatever,,0,0,0,,只有事件'].join('\n'));
    const style = doc.cues[0]?.spans[0]?.style;
    expect((style?.size ?? 0)).toBeGreaterThan(0);
  });

  it('事件边距为 0 表示"用样式的"，非 0 才覆盖', () => {
    const doc = parseAss(
      ass([
        'Dialogue: 0,0:00:01.00,0:00:02.00,Karaoke,,0,0,100,,顶部 100',
        'Dialogue: 0,0:00:03.00,0:00:04.00,Karaoke,,0,0,0,,沿用样式 40',
      ]),
    );
    expect(doc.cues[0]?.marginV).toBe(100);
    expect(doc.cues[1]?.marginV).toBe(40);
  });

  it('按 start 升序、同刻按 layer 升序；activeAssCues 同屏多条叠放', () => {
    const doc = parseAss(
      ass([
        'Dialogue: 1,0:00:01.00,0:00:03.00,Default,,0,0,0,,上层',
        'Dialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,下层',
        'Dialogue: 0,0:00:00.50,0:00:01.00,Default,,0,0,0,,更早',
      ]),
    );
    expect(doc.cues.map((c) => c.text)).toEqual(['更早', '下层', '上层']);
    expect(activeAssCues(doc, 2).map((c) => c.text)).toEqual(['下层', '上层']);
    expect(activeAssCues(doc, 2, 10).map((c) => c.text)).toEqual([]);
    expect(activeAssCues(doc, Number.NaN)).toEqual([]);
  });
});

describe('布局与事件级标签', () => {
  it('\\an 九宫格覆盖样式；旧式 \\a 按 SSA 网格翻转上下', () => {
    const doc = parseAss(
      ass([
        'Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,{\\an7}左上',
        'Dialogue: 0,0:00:03.00,0:00:04.00,Default,,0,0,0,,{\\a1}SSA 的左上是九宫格 7',
        'Dialogue: 0,0:00:05.00,0:00:06.00,Default,,0,0,0,,沿用样式 2',
      ]),
    );
    expect(doc.cues.map((c) => c.alignment)).toEqual([7, 7, 2]);
  });

  it('\\pos 与 \\move 落在 cue 上；参数不全就整个忽略而不是半个坐标', () => {
    const doc = parseAss(
      ass([
        'Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,{\\pos(120,80)}定住',
        'Dialogue: 0,0:00:03.00,0:00:05.00,Default,,0,0,0,,{\\move(0,0,100,200,250,1500)}飘走',
        'Dialogue: 0,0:00:06.00,0:00:07.00,Default,,0,0,0,,{\\pos(99)}缺 y',
      ]),
    );
    expect(doc.cues[0]?.pos).toEqual({ x: 120, y: 80 });
    expect(doc.cues[1]?.move).toEqual({ from: [0, 0], to: [100, 200], startSec: 0.25, endSec: 1.5 });
    expect(doc.cues[2]?.pos).toBeNull();
  });

  it('\\fad 的淡出走相对秒；淡出登记成"距结尾"再归一', () => {
    const doc = parseAss(ass(['Dialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,{\\fad(500,400)}呼吸']));
    expect(doc.cues[0]?.fade).toEqual({ inStart: 0, inEnd: 0.5, outStart: 1.6, outEnd: 2 });
  });

  it('\\fade 四段绝对毫秒直接换算', () => {
    const doc = parseAss(ass(['Dialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,{\\fade(100,600,1800,2600)}四段']));
    expect(doc.cues[0]?.fade).toEqual({ inStart: 0.1, inEnd: 0.6, outStart: 1.8, outEnd: 2.6 });
  });

  it('\\q2 关掉自动换行；\\p 矢量内容不进文本但留痕', () => {
    const doc = parseAss(
      ass([
        'Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,{\\q2}不换行',
        'Dialogue: 0,0:00:03.00,0:00:04.00,Default,,0,0,0,,{\\p1}m 0 0 l 10 10{\\p0}画完还有字',
        'Dialogue: 0,0:00:05.00,0:00:06.00,Default,,0,0,0,,{\\p1}m 0 0 l 10 10{\\p0}',
      ]),
    );
    expect(doc.cues[0]?.noWrap).toBe(true);
    expect(doc.cues[1]?.hasDrawing).toBe(true);
    expect(doc.cues[1]?.text).toBe('画完还有字');
    // 纯矢量事件没有可读文字：留 cue 但不假装解出了文本
    expect(doc.cues[2]?.spans).toEqual([]);
    expect(doc.cues[2]?.text).toBe('');
  });
});

describe('样式标签与分段', () => {
  it('颜色 / 字号 / 缩放 / 描边 / 阴影 / 模糊 / 粗斜下划删除线都落到 span', () => {
    const doc = parseAss(
      ass([
        'Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,{\\c&H0000FF&\\fs60\\fscx150\\fscy80\\bord4\\shad3\\blur2\\b1\\i1\\u1\\s1}一行',
      ]),
    );
    const st = doc.cues[0]?.spans[0]?.style;
    // `&H0000FF&` 是 BBGGRR → 红，不是蓝（按 RRGGBB 解会把整部片子的颜色调反）
    expect(st?.color).toEqual({ r: 255, g: 0, b: 0, a: 0 });
    expect([st?.size, st?.scaleX, st?.scaleY]).toEqual([60, 1.5, 0.8]);
    expect([st?.outlineX, st?.outlineY, st?.shadowX, st?.blur, st?.bold, st?.italic, st?.underline, st?.strikeThrough]).toEqual([
      4, 4, 3, 2, true, true, true, true,
    ]);
  });

  it('\\bord(x,y) 与 \\xbord / \\ybord 分开给横纵；\\3c 是描边色、\\4c 是背景色', () => {
    const doc = parseAss(
      ass(['Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,{\\bord6\\3c&H00FF00&\\4c&HFF0000&\\xshad-2}x']),
    );
    const st = doc.cues[0]?.spans[0]?.style;
    expect([st?.outlineX, st?.outlineY]).toEqual([6, 6]);
    expect(st?.outlineColor).toEqual({ r: 0, g: 255, b: 0, a: 0 });
    expect(st?.backColor).toEqual({ r: 0, g: 0, b: 255, a: 0 });
    expect(st?.shadowX).toBe(-2);
  });

  it('标签前后的文字拆成两个 span，拼平文本仍是整句（渲染层因此不必知道标签存在过）', () => {
    const doc = parseAss(
      ass(['Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,前半{\\c&H0000FF&}后半']),
    );
    const cue = doc.cues[0];
    expect(cue?.spans.map((s) => s.text)).toEqual(['前半', '后半']);
    expect(cue?.spans[0]?.style.color).toEqual({ r: 255, g: 255, b: 255, a: 0 });
    expect(cue?.spans[1]?.style.color).toEqual({ r: 255, g: 0, b: 0, a: 0 });
    expect(cue?.text).toBe('前半后半');
  });

  it('\\borderstyle 切底框档；只认 1 与 3，别的值回到描边', () => {
    const doc = parseAss(
      ass([
        'Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,{\\borderstyle3}底框',
        'Dialogue: 0,0:00:03.00,0:00:04.00,Default,,0,0,0,,{\\borderstyle1}描边',
        'Dialogue: 0,0:00:05.00,0:00:06.00,Default,,0,0,0,,{\\borderstyle9}没这档',
      ]),
    );
    expect(doc.cues.map((c) => c.spans[0]?.style.borderStyle)).toEqual([3, 1, 1]);
  });

  it('\\r 回到样式基线；\\r[名字] 借另一条样式的属性', () => {
    const doc = parseAss(
      ass([
        // 行样式是 Karaoke（字号 56、粗体开），Default 是 48 / 非粗——三段各自对得上基线
        'Dialogue: 0,0:00:01.00,0:00:02.00,Karaoke,,0,0,0,,{\\fs20\\b0}改过{\\r}回样式{\\r[Default]}借 Default',
      ]),
    );
    const spans = doc.cues[0]?.spans ?? [];
    expect(spans.map((s) => s.style.size)).toEqual([20, 56, 48]);
    expect(spans.map((s) => s.style.bold)).toEqual([false, true, false]);
  });

  it('\\N \\n 换行、\\h 硬空格、\\\\ 是反斜杠本身而不是标签开头', () => {
    const doc = parseAss(
      ass(['Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,上\\N下\\n再\\h一次 \\\\ 收尾']),
    );
    expect(doc.cues[0]?.text).toBe('上\n下\n再\u00a0一次 \\ 收尾');
  });

  it('不认识的标签只丢标签本身，块外的文本一个字不少（\\be / \\frx / 裸反斜杠）', () => {
    const doc = parseAss(
      ass(['Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,前{\\be50}中{\\frx30}{\\an999}后 \\_ 结尾']),
    );
    const cue = doc.cues[0];
    // 花括号里是覆盖块（ASS 语义），不算正文；块外的文本必须留下
    expect(cue?.text).toBe('前中后 \\_ 结尾');
    // 未知标签不影响样式，`_` 不是标签名所以原样保留
    expect(cue?.spans.some((s) => s.text.includes('_'))).toBe(true);
  });

  it('\\{ 是字面花括号，不会被当成覆盖块起点吞掉后半句', () => {
    const doc = parseAss(ass(['Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,路径 C:\\{tmp} 在\\{这里}']));
    expect(doc.cues[0]?.text).toBe('路径 C:{tmp} 在{这里}');
  });

  it('\\fn 带空格与中文的字体名照原样保留', () => {
    const doc = parseAss(ass(['Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,{\\fn思源 黑体 CN}字']));
    expect(doc.cues[0]?.spans[0]?.style.font).toBe('思源 黑体 CN');
  });
});

describe('\\t 补间', () => {
  it('整段时长默认窗口，目标值只收真正变了的项', () => {
    const doc = parseAss(
      ass(['Dialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,{\\t(\\fs70\\c&H0000FF&)}渐变']),
    );
    const tf = doc.cues[0]?.spans[0]?.transforms ?? [];
    expect(tf).toHaveLength(1);
    expect(tf[0]).toMatchObject({ startSec: 0, endSec: 2, accel: 1 });
    expect(Object.keys(tf[0]?.to ?? {}).sort()).toEqual(['color', 'size']);
  });

  it('\\t(t1,t2,accel,命令) 带毫秒窗口与幂次；串联两个 \\t 各自成段', () => {
    const doc = parseAss(
      ass(['Dialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,{\\t(0,500,2,\\fs60)\\t(500,2000,\\fs80)}两段']),
    );
    const tf = doc.cues[0]?.spans[0]?.transforms ?? [];
    expect(tf.map((t) => [t.startSec, t.endSec, t.accel])).toEqual([
      [0, 0.5, 2],
      [0.5, 2, 1],
    ]);
    expect(tf[0]?.to.size).toBe(60);
    expect(tf[1]?.to.size).toBe(80);
  });

  it('\\t 里没有任何样式变化就不产出变换（避免一个空补间把 span 拆碎）', () => {
    const doc = parseAss(ass(['Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,{\\t(\\an5)}只有事件级标签']));
    expect(doc.cues[0]?.spans).toHaveLength(1);
    expect(doc.cues[0]?.spans[0]?.transforms).toEqual([]);
    expect(doc.cues[0]?.text).toBe('只有事件级标签');
  });
});

describe('卡拉 OK', () => {
  it('\\k 是厘秒：\\k100 = 1 秒，逐段接上不重叠', () => {
    const doc = parseAss(
      ass(['Dialogue: 0,0:00:01.00,0:00:04.00,Karaoke,,0,0,0,,{\\k50}唱{\\k100}完{\\kf150}拉走']),
    );
    const spans = doc.cues[0]?.spans ?? [];
    expect(spans.map((s) => s.karaoke)).toEqual([
      { startSec: 0, endSec: 0.5, mode: 'step' },
      { startSec: 0.5, endSec: 1.5, mode: 'step' },
      { startSec: 1.5, endSec: 3, mode: 'fill' },
    ]);
    expect(spans.map((s) => s.text)).toEqual(['唱', '完', '拉走']);
  });

  it('\\K 是 \\kf 的别名（大小写有意义）；\\kt 先挪游标', () => {
    const doc = parseAss(
      ass(['Dialogue: 0,0:00:01.00,0:00:04.00,Karaoke,,0,0,0,,{\\kt200\\K100}填色']),
    );
    expect(doc.cues[0]?.spans[0]?.karaoke).toEqual({ startSec: 2, endSec: 3, mode: 'fill' });
  });

  it('\\ko / \\ke 按填充近似（不做项已登记），不再当成普通文本丢掉节奏', () => {
    const doc = parseAss(ass(['Dialogue: 0,0:00:01.00,0:00:03.00,Karaoke,,0,0,0,,{\\ko100}描边{\\ke50}近似']));
    expect(doc.cues[0]?.spans.map((s) => s.karaoke?.mode)).toEqual(['fill', 'fill']);
    expect(doc.cues[0]?.text).toBe('描边近似');
  });
});

describe('鲁棒性', () => {
  it('BOM 与 CRLF 不影响解析', () => {
    const doc = parseAss(`\uFEFF${HEADER.replace(/\n/g, '\r\n')}\r\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,换行风格\r\n`);
    expect(doc.cues[0]?.text).toBe('换行风格');
  });

  it('空文件 / 只有乱码 / 缺 [Events] 都回一份能用的空文档，绝不抛', () => {
    for (const raw of ['', '不是字幕\n就是随手写的两行', '[Script Info]\nPlayResX: 0\nPlayResY: -5\n']) {
      const doc = parseAss(raw);
      expect(doc.cues).toEqual([]);
      expect(doc.playResX).toBeGreaterThan(0);
      expect(doc.playResY).toBeGreaterThan(0);
    }
  });

  it('脏数值退默认而不是 NaN：字号 0 / 对齐 99 / 旋转非数都收得住', () => {
    const doc = parseAss(
      ass(['Dialogue: 0,0:00:03.00,0:00:04.00,Default,,0,0,0,,{\\fs0\\an99\\frzabc}脏标签']),
    );
    expect(doc.cues.map((c) => c.text)).toEqual(['脏标签']);
    expect(doc.cues[0]?.spans[0]?.style.size).toBe(48);
    expect(doc.cues[0]?.alignment).toBe(2);
    expect(doc.cues[0]?.spans[0]?.style.rotation).toBe(0);
  });

  it('结束早于开始的行整条丢掉：宁可不显示，也不造一条"永远在播"的字幕', () => {
    const doc = parseAss(
      ass([
        'Dialogue: 0,0:00:02.00,0:00:01.00,Default,,0,0,0,,倒挂',
        'Dialogue: 0,0:00:03.00,0:00:04.00,Default,,0,0,0,,正常',
      ]),
    );
    expect(doc.cues.map((c) => c.text)).toEqual(['正常']);
  });

  it('未闭合的覆盖块吞到行尾（与 libass 同口径），该行读不出事件但不抛', () => {
    const doc = parseAss(ass(['Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,{\\c&H0000FF& 忘了闭合']));
    expect(doc.cues).toHaveLength(0);
  });

  it('样式基线能直接喂给渲染层（styleToSpanStyle 的倍率从 1 起）', () => {
    const doc = parseAss(ass([]));
    const st = doc.styles.default;
    expect(st && styleToSpanStyle(st)).toMatchObject({ scaleX: 1, scaleY: 1, rotation: 0, blur: 0 });
  });
});
