import { describe, expect, it } from 'vitest';

import { parseAss } from '@/player/AssConverter';
import {
  ASS_USER_SIZE_SCALE,
  cueOpacityAt,
  renderActiveAssCues,
  renderAssCue,
  resolveSpanStyle,
} from '@/player/assRender';
import { styleToSpanStyle, type AssSpanStyle } from '@/player/assTypes';
import type { SubtitleSettings } from '@/types';

/**
 * MD-04 批次 B（决策 Y4）：结构化渲染的换算口径。
 *
 * 这一层是「ASS 看起来对不对」的全部成因，而且错法都很安静——轴向反了只是字号偏小，
 * 九宫格行号忘了翻转只是整条字幕跑到顶上，alpha 记反了只是全透明看不见。
 * 所以逐条钉死在纯函数上，不起浏览器：
 * 1. **轴**：PlayRes → 视口，横向按宽、纵向按高，**字号跟纵向**（libass 口径），`\fscx` 只再乘横；
 * 2. **对齐**：小键盘 1~3 在底部，行号要反一次；
 * 3. **alpha**：ASS 的 0 = 不透明；
 * 4. **面板三档设置是叠加**，不是替换 ASS 自带样式；
 * 5. 厂商前缀键写成带连字符的原样——Vue 会 camelize，小写开头的 `webkitTextStroke*` 在 CSSOM 上不存在。
 *
 * 视口故意取 1920×540（sx=1、sy=0.5），任何拿错轴的换算都会露出来。
 */

const HEADER = [
  '[Script Info]',
  'PlayResX: 1920',
  'PlayResY: 1080',
  '',
  '[V4+ Styles]',
  'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
  // 主色白、副色蓝、描边黑、底色半透明；描边 2 / 阴影 1 / 底部居中 / 边距 30
  'Style: Default,Arial,48,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,2,1,2,30,30,30,1',
  // 主色红（BBGGRR）、副色白、描边 3 / 阴影 2 / 顶部居中 / 边距 20-20-40
  'Style: Karaoke,微软雅黑,56,&H000000FF,&H00FFFFFF,&H00000000,&H00000000,-1,0,0,0,100,100,0,0,1,3,2,8,20,20,40,1',
  '',
  '[Events]',
  'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
].join('\n');

const VIEWPORT = { width: 1920, height: 540 };

const SETTINGS: SubtitleSettings = {
  size: 'medium',
  color: 'white',
  background: 'none',
  offsetSec: 0,
  preferredLang: null,
};

function ass(events: string[]): string {
  return `${HEADER}\n${events.join('\n')}\n`;
}

/** 解一份文档并渲染 0:00:02 那一刻（多数事件的相对时间是 1s 处） */
function renderAt(text: string, timeSec: number, settings: SubtitleSettings = SETTINGS, style = 'Default') {
  const doc = parseAss(ass([`Dialogue: 0,0:00:01.00,0:00:03.00,${style},,0,0,0,,${text}`]));
  const cues = renderActiveAssCues(doc, doc.cues, timeSec, VIEWPORT, settings);
  return { doc, cue: doc.cues[0], rendered: cues[0] };
}

describe('PlayRes → 视口', () => {
  it('字号跟纵向比例，横向比例只来自 \\fscx', () => {
    const { rendered } = renderAt('字号', 2);
    // 48 × sy(540/1080=0.5) = 24；横向 sx=1 不参与，否则手机上 ASS 会胖一倍
    expect(rendered.spans[0].style.fontSize).toBe('24.00px');

    const wide = renderAt('{\\fscx150}字号', 2);
    expect(wide.rendered.spans[0].style.fontSize).toBe('24.00px');
    expect(wide.rendered.spans[0].style.transform).toBe('scaleX(1.500)');
  });

  it('边距按各自的轴换算：左右用宽、上下用高', () => {
    const { rendered } = renderAt('边距', 2);
    expect(rendered.box.left).toBe('30.00px');
    expect(rendered.box.right).toBe('30.00px');
    // 底部居中（\\an2 缺省）→ 只给 bottom，且按纵向比例
    expect(rendered.box.bottom).toBe('15.00px');
    expect(rendered.box.top).toBeUndefined();
  });

  it('\\spacing 走横向，\\blur 走纵向', () => {
    const spaced = renderAt('{\\fsp10}间距', 2);
    expect(spaced.rendered.spans[0].style.letterSpacing).toBe('10.00px');
    const blurred = renderAt('{\\blur2}模糊', 2);
    expect(blurred.rendered.spans[0].style.filter).toBe('blur(1.00px)');
  });

  it('视口还没量出来（0×0）时不渲染，而不是画一排 0px 的字', () => {
    const doc = parseAss(ass(['Dialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,hi']));
    expect(renderActiveAssCues(doc, doc.cues, 2, { width: 0, height: 0 }, SETTINGS)).toEqual([]);
    expect(renderActiveAssCues(doc, doc.cues, 2, { width: 100, height: 0 }, SETTINGS)).toEqual([]);
  });
});

describe('定位与对齐', () => {
  it('小键盘九宫格：1~3 在底部，行号翻过一次才对', () => {
    const bottom = renderAt('{\\an1}左下', 2);
    expect(bottom.rendered.box.bottom).toBe('15.00px');
    expect(bottom.rendered.box.textAlign).toBe('left');

    const top = renderAt('{\\an7}左上', 2);
    expect(top.rendered.box.top).toBe('15.00px');
    expect(top.rendered.box.bottom).toBeUndefined();
    expect(top.rendered.box.textAlign).toBe('left');

    const middle = renderAt('{\\an6}右中', 2);
    expect(middle.rendered.box.top).toBe('0px');
    expect(middle.rendered.box.bottom).toBe('0px');
    expect(middle.rendered.box.justifyContent).toBe('center');
    expect(middle.rendered.box.alignItems).toBe('flex-end');
    expect(middle.rendered.box.textAlign).toBe('right');
  });

  it('\\pos 用锚点定位，边距不参与；锚点按对齐方式自身位移', () => {
    const { rendered } = renderAt('{\\an5\\pos(100,200)}钉住', 2);
    expect(rendered.box.left).toBe('100.00px');
    expect(rendered.box.top).toBe('100.00px'); // 200 × 0.5
    expect(rendered.box.transform).toBe('translate(-50%, -50%)');
    expect(rendered.box.right).toBeUndefined();
    expect(rendered.box.bottom).toBeUndefined();
  });

  it('\\move 在窗口内线性插值，窗口外钉在两端', () => {
    const doc = parseAss(ass(['Dialogue: 0,0:00:01.00,0:00:05.00,Default,,0,0,0,,{\\move(0,0,100,200,250,1500)}飘']));
    const cue = doc.cues[0];
    const at = (t: number) => renderAssCue(cue, doc, t, VIEWPORT, SETTINGS).box;
    // 事件起于 1s：移动窗口是相对 0.25s~1.5s，即绝对 1.25s~2.5s
    expect(at(1).left).toBe('0.00px');
    expect(at(2.5).left).toBe('100.00px'); // p=1 → 终点，且漏除 1000 的话这里还在起点
    expect(at(2.5).top).toBe('100.00px'); // 200 × 0.5
    expect(at(4).top).toBe('100.00px');
    expect(at(1.875).left).toBe('50.00px');
  });

  it('\\q2 关自动换行时盒子用 pre，其余用 pre-line（\\N 仍要换行）', () => {
    expect(renderAt('{\\q2}不换行', 2).rendered.box.whiteSpace).toBe('pre');
    expect(renderAt('两行', 2).rendered.box.whiteSpace).toBe('pre-line');
  });
});

describe('颜色与淡变', () => {
  it('ASS 的 alpha 0 = 不透明；\\fad 的淡入按比例压不透明度', () => {
    const solid = renderAt('实心', 2); // 事件内相对 1s，淡变之外
    expect(solid.rendered.spans[0].style.color).toBe('rgba(255, 255, 255, 1.000)');

    const fading = renderAt('{\\fad(500,400)}呼吸', 1.25); // 淡入到一半
    expect(fading.rendered.spans[0].style.color).toBe('rgba(255, 255, 255, 0.500)');
    expect(fading.rendered.spans[0].style.color).not.toBe(solid.rendered.spans[0].style.color);
  });

  it('\\c 的 &H0000FF& 是红（BBGGRR），不是蓝', () => {
    const { rendered } = renderAt('{\\c&H0000FF&}红', 2);
    expect(rendered.spans[0].style.color).toBe('rgba(255, 0, 0, 1.000)');
  });

  it('cueOpacityAt 给出淡入平台淡出三段', () => {
    const { cue } = renderAt('{\\fad(500,400)}呼吸', 2);
    expect(cueOpacityAt(cue, 0)).toBe(0);
    expect(cueOpacityAt(cue, 0.25)).toBeCloseTo(0.5, 5);
    expect(cueOpacityAt(cue, 1)).toBe(1);
    expect(cueOpacityAt(cue, 1.8)).toBeCloseTo(0.5, 5);
    expect(cueOpacityAt(cue, 2)).toBe(0);
    expect(cueOpacityAt(renderAt('无淡变', 2).cue, 1)).toBe(1);
  });

  it('描边用厂商键的带连字符写法，且 paint-order 让描边垫在字下面', () => {
    const { rendered } = renderAt('描边', 2);
    const style = rendered.spans[0].style;
    // outline 2 × sy(0.5) = 1px；写成 webkitTextStrokeWidth 会被 Vue camelize 成一个不存在的属性
    expect(style['-webkit-text-stroke-width']).toBe('1.00px');
    expect(style['-webkit-text-stroke-color']).toBe('rgba(0, 0, 0, 1.000)');
    expect(style.paintOrder).toBe('stroke fill text');
    expect(style.textShadow).toBe('0.50px 0.50px 0px rgba(0, 0, 0, 0.498)');
    expect(style.webkitTextStrokeWidth).toBeUndefined();
  });

  it('\\bord0 关掉描边时不该留下 0px 描边与阴影', () => {
    const { rendered } = renderAt('{\\bord0\\shad0}裸字', 2);
    expect(rendered.spans[0].style['-webkit-text-stroke-width']).toBeUndefined();
    expect(rendered.spans[0].style.textShadow).toBeUndefined();
  });

  it('\\borderstyle 3 是不透明底框：有背景色、没有描边', () => {
    const { rendered } = renderAt('{\\borderstyle3}底框', 2);
    const style = rendered.spans[0].style;
    // Default 的 BackColour 是 &H80000000 → alpha 0x80，ASS 语义下是「半透明」而不是「几乎不可见」
    expect(style.backgroundColor).toBe('rgba(0, 0, 0, 0.498)');
    expect(style.padding).toBe('0.05em 0.25em');
    expect(style['-webkit-text-stroke-width']).toBeUndefined();
    expect(style.textShadow).toBeUndefined();
  });
});

describe('卡拉 OK', () => {
  it('\\k 到点整段跳色，未跳色时用副色且没有覆盖层', () => {
    const doc = parseAss(ass(['Dialogue: 0,0:00:01.00,0:00:04.00,Karaoke,,0,0,0,,{\\k50}唱{\\k100}完']));
    const cue = doc.cues[0];
    const at = (t: number) => renderAssCue(cue, doc, t, VIEWPORT, SETTINGS).spans;
    // rel 0.25 落在第一段（0~0.5）内 → 未唱 = secondary（白）
    expect(at(1.25)[0].karaoke).toBeNull();
    expect(at(1.25)[0].style.color).toBe('rgba(255, 255, 255, 1.000)');
    // rel 0.75 已过第一段 → 跳到 primary（红）
    expect(at(1.75)[0].style.color).toBe('rgba(255, 0, 0, 1.000)');
  });

  it('\\kf 按比例填色：底层留副色，覆盖层给主色与进度', () => {
    const doc = parseAss(ass(['Dialogue: 0,0:00:01.00,0:00:04.00,Karaoke,,0,0,0,,{\\kf200}拉走']));
    const cue = doc.cues[0];
    const fill = renderAssCue(cue, doc, 2, VIEWPORT, SETTINGS).spans[0]; // 事件内相对 1s = 2s 窗口的一半
    expect(fill.style.color).toBe('rgba(255, 255, 255, 1.000)');
    expect(fill.karaoke).toEqual({ progress: 0.5, fillColor: 'rgba(255, 0, 0, 1.000)' });
    // 覆盖层要能定位，底字就得是个 inline-block 的相对盒
    expect(fill.style.position).toBe('relative');
    expect(fill.style.display).toBe('inline-block');
    // 唱完了就退回普通主色渲染，不再留一层覆盖
    const done = renderAssCue(cue, doc, 3.4, VIEWPORT, SETTINGS).spans[0];
    expect(done.karaoke).toBeNull();
    expect(done.style.color).toBe('rgba(255, 0, 0, 1.000)');
  });
});

describe('面板设置的叠加', () => {
  it('字号三档是对 ASS 自带字号的倍率', () => {
    for (const size of ['small', 'medium', 'large'] as const) {
      const { rendered } = renderAt('档', 2, { ...SETTINGS, size });
      expect(rendered.spans[0].style.fontSize).toBe(`${(48 * 0.5 * ASS_USER_SIZE_SCALE[size]).toFixed(2)}px`);
    }
    expect(ASS_USER_SIZE_SCALE).toEqual({ small: 0.8, medium: 1, large: 1.25 });
  });

  it('「黄色」覆盖主色，但保留 ASS 自己的 alpha（淡变不能被设置吃掉）', () => {
    const { rendered } = renderAt('{\\fad(1000,0)}黄', 1.5, { ...SETTINGS, color: 'yellow' });
    expect(rendered.spans[0].style.color).toBe('rgba(255, 224, 66, 0.500)');
  });

  it('「半透明黑」给每个 span 补一块底，不覆盖 ASS 自己已有的底色', () => {
    const plain = renderAt('底', 2, { ...SETTINGS, background: 'black' });
    expect(plain.rendered.spans[0].style.backgroundColor).toBe('rgba(0, 0, 0, 0.450)');
    const boxed = renderAt('{\\borderstyle3\\4c&H000000&}底', 2, { ...SETTINGS, background: 'black' });
    expect(boxed.rendered.spans[0].style.backgroundColor).toBe('rgba(0, 0, 0, 1.000)');
  });
});

describe('字体与变换', () => {
  it('\\frz 逆时针为正，落到 CSS 取负；有旋转就得是可变换的盒', () => {
    const { rendered } = renderAt('{\\frz30}转', 2);
    expect(rendered.spans[0].style.transform).toBe('rotate(-30.00deg)');
    expect(rendered.spans[0].style.display).toBe('inline-block');
  });

  it('含空格与非 ASCII 的字体名加引号，普通名原样', () => {
    expect(renderAt('{\\fnArial}a', 2).rendered.spans[0].style.fontFamily).toContain('Arial,');
    expect(renderAt('{\\fn思源 黑体 CN}a', 2).rendered.spans[0].style.fontFamily).toContain('"思源 黑体 CN",');
  });

  it('样式基线倍率从 1 起（否则 \\fscx 会乘两次）', () => {
    const doc = parseAss(HEADER + '\n');
    const base = styleToSpanStyle(doc.styles.default!);
    expect([base.scaleX, base.scaleY, base.rotation, base.blur]).toEqual([1, 1, 0, 0]);
    expect([base.outlineX, base.outlineY, base.shadowX, base.shadowY]).toEqual([2, 2, 1, 1]);
  });
});

describe('resolveSpanStyle 补间', () => {
  const base = (): AssSpanStyle => ({
    ...styleToSpanStyle(parseAss(HEADER).styles.default!),
  });

  it('没有变换时原样返回同一个对象（避免每帧白拷一份）', () => {
    const b = base();
    expect(resolveSpanStyle(b, [], 1)).toBe(b);
  });

  it('窗口前不动，窗口内线性，窗口后就是目标值', () => {
    const tf = [{ startSec: 0, endSec: 2, accel: 1, to: { size: 100 } }];
    expect(resolveSpanStyle(base(), tf, -1).size).toBe(48);
    expect(resolveSpanStyle(base(), tf, 1).size).toBe(74);
    expect(resolveSpanStyle(base(), tf, 5).size).toBe(100);
  });

  it('accel 是幂次：0.5 进度在 accel=2 时只走完四分之一', () => {
    const linear = resolveSpanStyle(base(), [{ startSec: 0, endSec: 2, accel: 1, to: { size: 100 } }], 1).size;
    const eased = resolveSpanStyle(base(), [{ startSec: 0, endSec: 2, accel: 2, to: { size: 100 } }], 1).size;
    expect(linear).toBe(74);
    expect(eased).toBeCloseTo(48 + 52 * 0.25, 5);
  });

  it('串联的两个 \\t 各自从"它开始时的状态"接上', () => {
    const tf = [
      { startSec: 0, endSec: 1, accel: 1, to: { size: 100 } },
      { startSec: 1, endSec: 2, accel: 1, to: { size: 200 } },
    ];
    expect(resolveSpanStyle(base(), tf, 1.5).size).toBe(150);
    expect(resolveSpanStyle(base(), tf, 3).size).toBe(200);
  });

  it('粗体这类离散量在补间结束那一刻才切', () => {
    const tf = [{ startSec: 0, endSec: 2, accel: 1, to: { bold: true } }];
    expect(resolveSpanStyle(base(), tf, 1).bold).toBe(false);
    expect(resolveSpanStyle(base(), tf, 2).bold).toBe(true);
  });

  it('颜色补间逐通道线性，且不改动传入的基线对象', () => {
    const b = base();
    const from = b.color;
    const tf = [{ startSec: 0, endSec: 1, accel: 1, to: { color: { r: 0, g: 0, b: 0, a: 0 } } }];
    expect(resolveSpanStyle(b, tf, 0.5).color).toEqual({ r: 128, g: 128, b: 128, a: 0 });
    expect(b.color).toEqual(from);
  });
});

describe('多条同屏', () => {
  it('层号越大越靠上，key 用「层号@起播」保证 v-for 稳定', () => {
    const doc = parseAss(
      ass([
        'Dialogue: 1,0:00:01.00,0:00:03.00,Default,,0,0,0,,上层',
        'Dialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,下层',
      ]),
    );
    const rendered = renderActiveAssCues(doc, doc.cues, 2, VIEWPORT, SETTINGS);
    expect(rendered.map((r) => r.spans[0].text)).toEqual(['下层', '上层']);
    expect(rendered.map((r) => r.box.zIndex)).toEqual(['10', '11']);
    expect(new Set(rendered.map((r) => r.key)).size).toBe(2);
  });
});
