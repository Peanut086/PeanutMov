import { describe, expect, it } from 'vitest';

import type { AppErrorShape, PlaybackCapabilityAssessment } from '@/types';
import { AppError } from '@/shared/errors';
import { healthOfError } from '@/sources/base/BaseAdapter';
import {
  classifySourceFailure,
  capabilityBadgeOf,
  guidanceOf,
  isJarLinkageMessage,
  isMagnetUrl,
  isNativeSaturatedMessage,
  isQuotaExhaustedMessage,
  isRateLimitedMessage,
  isRuleScriptMessage,
  isSourceBusyMessage,
  isTransientFailure,
  localFileLossCodeOf,
  JAR_CONFLICT_MESSAGE,
  LOCAL_FILE_LOSS_MESSAGE,
  magnetUrlOf,
  NATIVE_SATURATED_MESSAGE,
  RULE_SCRIPT_MESSAGE,
  sanitizeSourceMessage,
  SOURCE_BUSY_MESSAGE,
  SOURCE_INTERNAL_MESSAGE,
} from '@/shared/sourceFailure';

/** 构造最小 AppErrorShape（分类看 code / message / detail / reason） */
function shape(
  code: AppErrorShape['code'],
  message: string,
  detail: string | null = null,
  reason: AppErrorShape['reason'] = null,
): AppErrorShape {
  return { code, message, detail, retryable: true, httpStatus: null, reason };
}

describe('isRuleScriptMessage / sanitizeSourceMessage（P1-5）', () => {
  it('识别真机出现过的脚本内部异常形态', () => {
    expect(isRuleScriptMessage("expecting ';'")).toBe(true);
    expect(isRuleScriptMessage("'data' is not defined")).toBe(true);
    expect(isRuleScriptMessage("cannot read property '1' of null")).toBe(true);
    expect(isRuleScriptMessage('TypeError: undefined is not a function')).toBe(true);
    expect(isRuleScriptMessage('at rule_fetch_params.js:12')).toBe(true);
  });

  it('人话不误伤', () => {
    expect(isRuleScriptMessage('该源暂不可用，可切换其他源')).toBe(false);
    expect(isRuleScriptMessage('爬虫类缺失，源配置与 jar 不匹配')).toBe(false);
    expect(isRuleScriptMessage('')).toBe(false);
    expect(isRuleScriptMessage(null)).toBe(false);
  });

  it('脚本异常收敛成统一文案，其它原样返回', () => {
    expect(sanitizeSourceMessage("规则调用失败: 搜索执行失败: expecting ';'")).toBe(RULE_SCRIPT_MESSAGE);
    expect(sanitizeSourceMessage('源地址拒绝访问（HTTP 401/403），源可能已失效')).toBe(
      '源地址拒绝访问（HTTP 401/403），源可能已失效',
    );
    expect(sanitizeSourceMessage(null)).toBe('');
  });

  it('爬虫/插件 Java 异常同样收敛（真机 detail 明细实测形态）', () => {
    expect(
      sanitizeSourceMessage(
        "爬虫调用失败: NullPointerException: Attempt to invoke virtual method 'java.lang.String com.github.catvod.crawler.Spider.detailContent(java.util.List)' on a null object reference",
      ),
    ).toBe(SOURCE_INTERNAL_MESSAGE);
    expect(
      sanitizeSourceMessage(
        '爬虫调用失败: JsonSyntaxException: java.lang.IllegalStateException: Expected BEGIN_OBJECT but was STRING at line 1 column 1 path $',
      ),
    ).toBe(SOURCE_INTERNAL_MESSAGE);
    expect(sanitizeSourceMessage('爬虫调用失败: ArrayIndexOutOfBoundsException: length=1; index=1')).toBe(
      SOURCE_INTERNAL_MESSAGE,
    );
    // 真机导出日志 26962 行里 38 次的 jar 宿主库噪音：jar 按 TVBox 约定去开宿主的
    // databases/tv，本 App 不建这个库。收敛成人话，并且只算瞬时故障，不据此判源死。
    expect(
      sanitizeSourceMessage(
        "爬虫调用失败: SQLiteCantOpenDatabaseException: Cannot open database '/data/user/0/com.qoder.cinema/databases/tv' with flags 0x1: File /data/user/0/com.qoder.cinema/databases/tv doesn't exist",
      ),
    ).toBe(SOURCE_INTERNAL_MESSAGE);
    expect(
      classifySourceFailure(
        shape('E_UNKNOWN', "SQLiteCantOpenDatabaseException: Cannot open database '.../databases/tv' doesn't exist"),
      ),
    ).toBe('source_internal');
    expect(isTransientFailure('source_internal')).toBe(true);
    // 人话文案不误伤
    expect(sanitizeSourceMessage('源可加载但没有内容（源站可能已失效）')).toBe(
      '源可加载但没有内容（源站可能已失效）',
    );
  });
});

describe('classifySourceFailure（P0-1）', () => {
  it('四类可行动原因', () => {
    expect(classifySourceFailure(shape('E_TIMEOUT', '请求超时，请稍后重试'))).toBe('timeout');
    expect(classifySourceFailure(shape('E_SOURCE_UNAVAILABLE', '源站已下线'))).toBe('source_dead');
    expect(classifySourceFailure(shape('E_UNSUPPORTED_FORMAT', '暂不支持该格式'))).toBe('protocol_unsupported');
    expect(classifySourceFailure(shape('E_SOURCE_UNAVAILABLE', "expecting ';'"))).toBe('rule_script');
  });

  it('鉴权类单列（要去源管理改凭据，不是换源）', () => {
    expect(classifySourceFailure(shape('E_HTTP_401', '认证失败'))).toBe('auth');
    expect(classifySourceFailure(shape('E_AUTH', '认证失败'))).toBe('auth');
  });

  it('磁力优先归为种子档（即使 code 是别的）', () => {
    expect(classifySourceFailure(shape('E_PARSE', '解析失败', 'magnet:?xt=urn:btih:abc'))).toBe(
      'magnet_link',
    );
  });

  /*
   * OPT-26（P0-②-1）：`E_UNSUPPORTED_FORMAT` 此前只有一个档位，四类成因共用「本 App 不做
   * 种子下载」这句文案与「用外部应用打开」这个出口。真机那条明细里根本没有 magnet:，
   * 界面却照样念种子——所以这一档必须按 `reason` 拆开，并且没有子原因时不许再提种子。
   */
  it('同一码按 reason 拆成四档，动作各不相同', () => {
    expect(classifySourceFailure(shape('E_UNSUPPORTED_FORMAT', '磁力链接需用外部下载器/播放器打开', null, 'magnet_link'))).toBe('magnet_link');
    expect(classifySourceFailure(shape('E_UNSUPPORTED_FORMAT', '暂不支持 DASH(.mpd) 格式', null, 'dash_manifest'))).toBe('dash_manifest');
    expect(classifySourceFailure(shape('E_UNSUPPORTED_FORMAT', '格式不支持：MEDIA_SRC_NOT_SUPPORTED', null, 'player_capability'))).toBe('player_capability');
    expect(classifySourceFailure(shape('E_UNSUPPORTED_FORMAT', '播放地址协议不受支持', null, 'protocol_unsupported'))).toBe('protocol_unsupported');

    // 只有种子那一档有外部出口；其余三档「用外部应用打开」都是无用动作
    expect(guidanceOf(shape('E_UNSUPPORTED_FORMAT', 'x', null, 'magnet_link')).actions).toContain('external');
    for (const kind of ['dash_manifest', 'player_capability', 'protocol_unsupported'] as const) {
      const reason = kind as NonNullable<AppErrorShape['reason']>;
      expect(guidanceOf(shape('E_UNSUPPORTED_FORMAT', 'x', null, reason)).actions).not.toContain('external');
    }
  });

  /*
   * OPT-26（P1-②-3）：「用原生引擎重试」是解码档独有的出口。
   * 种子要外部应用、DASH 明确不绕过、协议不是 http(s) 换内核也没用——只有"本机内核接不住"
   * 才值得再用 ExoPlayer 试一次。面板与 View 的闸门都读这一份口径（不各判一套）。
   */
  it('只有「本机能力」这一档声明 retry-native 出口', () => {
    expect(guidanceOf(shape('E_UNSUPPORTED_FORMAT', 'x', null, 'player_capability')).actions).toContain('retry-native');
    for (const reason of ['magnet_link', 'dash_manifest', 'protocol_unsupported'] as const) {
      expect(guidanceOf(shape('E_UNSUPPORTED_FORMAT', 'x', null, reason)).actions).not.toContain('retry-native');
    }
    expect(guidanceOf(shape('E_TIMEOUT', '源响应超时')).actions).not.toContain('retry-native');
  });

  /*
   * A8②：`E_FAKE_SOURCE_CONTENT` 此前不在任何档位里 ⇒ `unknown`，面板只会念一句「播放失败」，
   * 而它其实是"线路给的东西不对"——处置动作与解码能力无关。播放侧（原生清单畸形）与
   * 下载侧（分片高度重复）共用这一码，所以归同一档。
   */
  it('线路假内容自成一档：只给换线 / 换源，不给重试出口', () => {
    expect(classifySourceFailure(shape('E_FAKE_SOURCE_CONTENT', '该线路返回的正文不是有效播放清单，请更换线路或源'))).toBe(
      'fake_content',
    );
    const g = guidanceOf(shape('E_FAKE_SOURCE_CONTENT', '该线路返回的正文不是有效播放清单，请更换线路或源'));
    expect(g.actions).toEqual(['switch-line', 'switch-source']);
    expect(g.actions).not.toContain('retry-native');
    expect(g.actions).not.toContain('external');
    // 同一条线路再投一次还是那份假内容，不算瞬态可自动重试
    expect(isTransientFailure('fake_content')).toBe(false);
  });

  it('没有 reason 的格式错误不许提种子（真机「格式不支持 + 不做种子下载」的根因）', () => {
    const g = guidanceOf(shape('E_UNSUPPORTED_FORMAT', '格式不支持：MEDIA_ERR_SRC_NOT_SUPPORTED'));
    expect(g.kind).toBe('protocol_unsupported');
    expect(g.hint).not.toContain('种子');
    expect(g.hint).not.toContain('magnet');
  });

  it('四档都不属于「自动重投一次」的瞬态档', () => {
    for (const kind of ['magnet_link', 'dash_manifest', 'player_capability', 'protocol_unsupported'] as const) {
      expect(isTransientFailure(kind)).toBe(false);
    }
  });

  /*
   * PL-03 批次 C：能力档拆成「封装解不开」与「编码没有解码器」两档。
   *
   * 分成两档的理由是动作相反：前者换个内核也不一定有（AVI/WMV 两个内核都没有解封装器），
   * 后者恰恰是「换个内核可能就有」（内置不认 HEVC，ExoPlayer 多数机型认）。
   * 合成一档就会同时说错其中一半。
   */
  it('容器与编码各自成档，都不进瞬态档也不给外部出口', () => {
    expect(classifySourceFailure(shape('E_UNSUPPORTED_FORMAT', '本机播放器解不开这一层封装', null, 'container_unsupported'))).toBe('container_unsupported');
    expect(classifySourceFailure(shape('E_UNSUPPORTED_FORMAT', '本机不支持这路视频编码（HEVC）', null, 'codec_unsupported'))).toBe('codec_unsupported');
    for (const kind of ['container_unsupported', 'codec_unsupported'] as const) {
      expect(isTransientFailure(kind)).toBe(false);
      const reason = kind as NonNullable<AppErrorShape['reason']>;
      const g = guidanceOf(shape('E_UNSUPPORTED_FORMAT', 'x', null, reason));
      expect(g.kind).toBe(kind);
      expect(g.actions).not.toContain('external');
      // 在线档的第一出路是换线路（同源另一条线常常是 H.264 直链）
      expect(g.actions).toContain('switch-line');
      expect(g.hint).toContain('线路');
    }
    // 「换个内核再试」只对编码档有意义：容器解不开时换内核是同一句废话
    expect(guidanceOf(shape('E_UNSUPPORTED_FORMAT', 'x', null, 'codec_unsupported')).actions).not.toContain('retry-native');
    expect(guidanceOf(shape('E_UNSUPPORTED_FORMAT', 'x', null, 'container_unsupported')).actions).not.toContain('retry-native');
  });

  /*
   * MuMu 验收 D3：能力探测判出「根本不是视频」（HTML 错误页）时，此前一律套
   * `container_unsupported` 的文案——对一个网页文件说「转封装成 MP4」是答非所问。
   */
  it('内容判定独立成档：不说封装、不给转封装与外部出口', () => {
    const err = shape('E_UNSUPPORTED_FORMAT', '这个文件不是视频内容（读到的是一段网页），请换一个版本或重新下载', null, 'not_video_content');
    expect(classifySourceFailure(err)).toBe('not_video_content');
    const g = guidanceOf(err);
    expect(g.kind).toBe('not_video_content');
    expect(g.hint).toContain('不是视频');
    expect(g.hint).not.toContain('转封装');
    expect(g.actions).not.toContain('external');
    expect(g.actions).not.toContain('retry-native');
    // 也不进瞬态自动重试档
    expect(isTransientFailure('not_video_content')).toBe(false);
  });

  it('本地文件的内容判定覆写：劝「重新下载」而不是「换线路」，仍不提转封装', () => {
    const local = guidanceOf(shape('E_UNSUPPORTED_FORMAT', 'x', null, 'not_video_content'), { local: true });
    expect(local.kind).toBe('not_video_content');
    expect(local.hint).toContain('重新下载');
    expect(local.hint).not.toContain('转封装');
    expect(local.hint).not.toContain('切换其他线路');
    expect(local.actions).not.toContain('retry-native');
    expect(local.actions).not.toContain('switch-line');
  });

  it('本地文件按本地口径覆写：劝「换版本」而不是「换线路」，且不承诺 App 内有转封装入口', () => {
    for (const kind of ['container_unsupported', 'codec_unsupported', 'player_capability'] as const) {
      const err = shape('E_UNSUPPORTED_FORMAT', 'x', null, kind as NonNullable<AppErrorShape['reason']>);
      const online = guidanceOf(err);
      const local = guidanceOf(err, { local: true });
      expect(local.kind).toBe(kind);
      expect(local.hint).not.toBe(online.hint);
      expect(local.hint).toContain('版本');
      expect(local.hint).not.toContain('切换其他线路');
      expect(local.actions).not.toContain('retry-native');
      expect(local.actions).not.toContain('switch-line');
    }
    // 覆写不外溢到在线：不传 local 时结论还是「换线路最直接」
    expect(guidanceOf(shape('E_UNSUPPORTED_FORMAT', 'x', null, 'codec_unsupported')).hint).toContain('换线路');
  });

  it('local 上下文只改文案，不动没有覆写的档位', () => {
    const magnet = shape('E_UNSUPPORTED_FORMAT', '磁力链接需用外部下载器/播放器打开', null, 'magnet_link');
    expect(guidanceOf(magnet, { local: true })).toEqual(guidanceOf(magnet));
    const dead = shape('E_SOURCE_UNAVAILABLE', '源站已下线');
    expect(guidanceOf(dead, { local: true })).toEqual(guidanceOf(dead));
  });

  it('空错误 → unknown', () => {
    expect(classifySourceFailure(null)).toBe('unknown');
  });

  it('爬虫 Java 异常归为「源侧执行异常」', () => {
    expect(
      classifySourceFailure(
        shape('E_SOURCE_UNAVAILABLE', '爬虫调用失败: NullPointerException: Attempt to invoke virtual method'),
      ),
    ).toBe('source_internal');
  });
});

describe('jar 依赖冲突（F9）', () => {
  /** 真机光影源原文：进程内每次调用必现，此前被归成 unknown 反复重试 */
  const LINKAGE =
    '爬虫加载失败: java.lang.IncompatibleClassChangeError: org.slf4j.impl.AndroidLoggerFactory does not implement com.github.catvod.spider.merge.Pu';

  it('依赖冲突原文收敛成人话', () => {
    expect(sanitizeSourceMessage(LINKAGE)).toBe(JAR_CONFLICT_MESSAGE);
  });

  it('归为 jar_conflict，且收敛后的文案同样能归类', () => {
    expect(classifySourceFailure(shape('E_SOURCE_UNAVAILABLE', LINKAGE))).toBe('jar_conflict');
    expect(classifySourceFailure(shape('E_UNKNOWN', JAR_CONFLICT_MESSAGE))).toBe('jar_conflict');
  });

  it('确定性故障不进自动重试，瞬态类仍然重试', () => {
    expect(isTransientFailure('jar_conflict')).toBe(false);
    expect(isTransientFailure('source_internal')).toBe(true);
  });

  it('脚本异常、Java 空指针与瞬时初始化异常都不误判为依赖冲突', () => {
    expect(isJarLinkageMessage("expecting ';'")).toBe(false);
    expect(isJarLinkageMessage('NullPointerException: Attempt to invoke virtual method')).toBe(false);
    expect(isJarLinkageMessage('ExceptionInInitializerError')).toBe(false);
    expect(isJarLinkageMessage('NoClassDefFoundError: Could not initialize class com.github.catvod.spider.Init')).toBe(
      true,
    );
  });
});

describe('源正忙独立成档（P1-3）', () => {
  /** 原生 F1 串行闸门那句拒绝（SpiderPlugin.java）：真机每次撞闸门都是这段原文 */
  const NATIVE_LOCK = '源正忙（上一次调用仍在原生线程执行），请稍后重试';

  it('结构化错误码优先归类', () => {
    expect(classifySourceFailure(shape('E_SOURCE_BUSY', SOURCE_BUSY_MESSAGE))).toBe('source_busy');
    expect(classifySourceFailure(shape('E_SOURCE_BUSY', '自定义文案', '绝命毒师'))).toBe('source_busy');
  });

  it('只有原生原文时同样归到 source_busy，而不是被 source_internal 接走', () => {
    // 这段判定必须排在 jar_conflict / rule_script / source_internal 之前，
    // 否则 IllegalStateException 形态的原文会落进「可重试」档，忙的时候再投一次
    expect(classifySourceFailure(shape('E_SOURCE_UNAVAILABLE', NATIVE_LOCK))).toBe('source_busy');
    expect(classifySourceFailure(shape('E_UNKNOWN', '', NATIVE_LOCK))).toBe('source_busy');
    expect(classifySourceFailure(shape('E_UNKNOWN', '爬虫调用失败', NATIVE_LOCK))).toBe('source_busy');
  });

  it('不再被当成死源：下游据此不即时重投、不换同源线路、不记线路连败', () => {
    expect(classifySourceFailure(shape('E_SOURCE_UNAVAILABLE', NATIVE_LOCK))).not.toBe('source_dead');
    expect(isTransientFailure('source_busy')).toBe(false);
    expect(isTransientFailure('timeout')).toBe(true);
  });

  it('适配器自己的排队文案（带真实剩余秒数）也归同一档', () => {
    expect(classifySourceFailure(shape('E_SOURCE_BUSY', '该源正忙（上一次调用约 14 秒后结束），请稍后重试'))).toBe(
      'source_busy',
    );
  });

  it('口径收紧：jar 侧「请继续使用」的宽泛措辞不认，限流文案也不被抢走', () => {
    // 「当前源是繁忙状态，请继续使用，或手动解除」是 jar 内部提示，语义模糊（可能是它自己的
    // 计数没落），不据此改判；这类文案维持原有档位。
    expect(isSourceBusyMessage('当前源是繁忙状态，请继续使用，或手动解除')).toBe(false);
    expect(isSourceBusyMessage('请求超时，请稍后重试')).toBe(false);
    expect(isSourceBusyMessage('服务器繁忙 Retry-After: 30')).toBe(false);
    expect(classifySourceFailure(shape('E_UNKNOWN', '服务器繁忙 Retry-After: 30'))).toBe('rate_limited');
  });

  it('指导文案说清"同一个爬虫实例"，动作给出换源与稍后重试', () => {
    const guidance = guidanceOf(shape('E_SOURCE_BUSY', SOURCE_BUSY_MESSAGE));
    expect(guidance.kind).toBe('source_busy');
    expect(guidance.title).toBe(SOURCE_BUSY_MESSAGE);
    expect(guidance.hint).toContain('同一个爬虫进程');
    expect(guidance.hint).toContain('线路共用同一个爬虫实例');
    expect(guidance.actions).toEqual(['switch-source', 'retry']);
  });
});

describe('本机并发饱和独立成档（12-07 P1-3）', () => {
  /** 原生 `runSpider` 的三种拒绝原文（SpiderPlugin.java 254/255/271/308 行实测口径） */
  const REJECT_AT_SUBMIT = '调用繁忙（线程池满），请稍后重试';
  const REJECT_QUEUE_FULL = '加载排队已满（本机并发上限），跳过本轮';
  const REJECT_QUEUE_TIMEOUT = '代理排队超时，请重试';

  it('三种本机拒绝都归 native_saturated，而不是 source_busy / timeout', () => {
    // 「排队超时」晚一步就会被 `超时` 字样接走 → timeout 档 → 记源健康一笔坏 + 建议换源，
    // 而真机上这 135 次是本机 8 条线程被占满，源站什么都没做错。
    expect(classifySourceFailure(shape('E_SOURCE_BUSY', NATIVE_SATURATED_MESSAGE))).toBe('native_saturated');
    expect(classifySourceFailure(shape('E_SOURCE_UNAVAILABLE', REJECT_AT_SUBMIT))).toBe('native_saturated');
    expect(classifySourceFailure(shape('E_UNKNOWN', REJECT_QUEUE_FULL))).toBe('native_saturated');
    expect(classifySourceFailure(shape('E_SOURCE_BUSY', REJECT_QUEUE_TIMEOUT))).toBe('native_saturated');
    expect(isNativeSaturatedMessage(REJECT_QUEUE_TIMEOUT)).toBe(true);
  });

  it('不认裸「超时」：真慢源仍留在 timeout 档', () => {
    // 混进来会让慢源躲过健康记录，也就永远排不到「换源」的建议
    expect(isNativeSaturatedMessage('爬虫加载超时（75 秒）')).toBe(false);
    expect(classifySourceFailure(shape('E_TIMEOUT', '爬虫加载超时（75 秒）'))).toBe('timeout');
    expect(classifySourceFailure(shape('E_UNKNOWN', '源响应超时（30 秒）'))).not.toBe('native_saturated');
  });

  it('同源的串行闸门拒绝仍归 source_busy：两句说法不能互相顶掉', () => {
    expect(classifySourceFailure(shape('E_SOURCE_BUSY', '源正忙（上一次调用仍在原生线程执行），请稍后重试'))).toBe(
      'source_busy',
    );
  });

  it('饱和不进自动重投，健康结论也不扣源分', () => {
    // 立刻重投只会把同一个已满的队列再塞一条；`E_SOURCE_BUSY` 载体的默认档是 unknown
    expect(isTransientFailure('native_saturated')).toBe(false);
    expect(healthOfError(new AppError('E_SOURCE_BUSY', NATIVE_SATURATED_MESSAGE))).toBe('unknown');
  });

  it('指导文案说的是本机而不是源站，动作先给重试', () => {
    const guidance = guidanceOf(shape('E_SOURCE_BUSY', NATIVE_SATURATED_MESSAGE));
    expect(guidance.kind).toBe('native_saturated');
    expect(guidance.title).toBe(NATIVE_SATURATED_MESSAGE);
    expect(guidance.hint).toContain('这台机器');
    expect(guidance.hint).toContain('源站没有故障');
    expect(guidance.actions).toEqual(['retry', 'switch-source']);
  });
});

describe('guidanceOf', () => {
  it('每类都给文案与动作，磁力给「外部打开」', () => {
    const magnet = guidanceOf(shape('E_UNSUPPORTED_FORMAT', '暂不支持该格式', 'magnet:?xt=urn:btih:abc'));
    expect(magnet.kind).toBe('magnet_link');
    expect(magnet.actions).toContain('external');
    expect(magnet.title).toContain('磁力');

    const timeout = guidanceOf(shape('E_TIMEOUT', '超时'));
    expect(timeout.actions[0]).toBe('retry');

    const dead = guidanceOf(shape('E_SOURCE_UNAVAILABLE', '源站已下线'));
    expect(dead.actions).toContain('switch-source');
  });
});

describe('isMagnetUrl / magnetUrlOf（P1-4）', () => {
  it('只认 magnet: 前缀', () => {
    expect(isMagnetUrl('magnet:?xt=urn:btih:abc')).toBe(true);
    expect(isMagnetUrl(' MAGNET:?xt=1')).toBe(true);
    expect(isMagnetUrl('https://a.com/magnet:1')).toBe(false);
    expect(isMagnetUrl(null)).toBe(false);
  });

  it('优先从 detail 取原始地址', () => {
    const err = shape('E_UNSUPPORTED_FORMAT', '磁力链接需用外部下载器/播放器打开', 'magnet:?xt=urn:btih:abc');
    expect(magnetUrlOf(err)).toBe('magnet:?xt=urn:btih:abc');
    expect(magnetUrlOf(shape('E_UNSUPPORTED_FORMAT', '暂不支持该格式'))).toBeNull();
    expect(magnetUrlOf(null)).toBeNull();
  });
});

describe('限流 / 额度 / 无播放地址分档（P1-2）', () => {
  it('429 与 Retry-After 独立成档，且不进自动重试', () => {
    expect(classifySourceFailure(shape('E_HTTP_429', '请求过于频繁，请稍后再试'))).toBe('rate_limited');
    expect(classifySourceFailure(shape('E_UNKNOWN', '服务器繁忙 Retry-After: 30'))).toBe('rate_limited');
    // HTTP 状态比错误码硬：同一个 E_SOURCE_UNAVAILABLE，429 不再算源失效
    const withStatus = { ...shape('E_SOURCE_UNAVAILABLE', '上游拒绝'), httpStatus: 429 };
    expect(classifySourceFailure(withStatus)).toBe('rate_limited');
    expect(isTransientFailure('rate_limited')).toBe(false);
  });

  it('401/403 仍归鉴权档（要改凭据，不是换源）', () => {
    expect(classifySourceFailure(shape('E_HTTP_403', '无权限访问(403)'))).toBe('auth');
    const withStatus = { ...shape('E_SOURCE_UNAVAILABLE', '源地址拒绝访问'), httpStatus: 403 };
    expect(classifySourceFailure(withStatus)).toBe('auth');
  });

  it('额度类文案没有独立错误码也分得出来', () => {
    expect(classifySourceFailure(shape('E_NO_PLAY_URL', '本接口免费使用次数已达上限'))).toBe('quota_exhausted');
    expect(classifySourceFailure(shape('E_PARSE', '{"code":42900,"msg":"超出当日限额"}'))).toBe('quota_exhausted');
    expect(isTransientFailure('quota_exhausted')).toBe(false);
  });

  it('订阅名里的「免费」不误判成额度耗尽', () => {
    expect(isQuotaExhaustedMessage('XX免费资源 最新采集')).toBe(false);
    expect(classifySourceFailure(shape('E_SOURCE_UNAVAILABLE', '源「XX免费资源」无响应'))).toBe('source_dead');
  });

  it('限流判定只认频率语义，不误伤「解析超时」与磁力', () => {
    expect(isRateLimitedMessage('请求超时，请稍后重试')).toBe(false);
    expect(classifySourceFailure(shape('E_TIMEOUT', '请求超时，请稍后重试'))).toBe('timeout');
  });

  it('无播放地址独立成档，但保留原有的一次重试语义', () => {
    expect(classifySourceFailure(shape('E_NO_PLAY_URL', '该集暂无可播放地址'))).toBe('no_play_url');
    expect(isTransientFailure('no_play_url')).toBe(true);
  });

  it('网盘登录档独立成档（真机原文实测：夸克未登录）', () => {
    // 真机日志里这条原文出现过 3 次，此前落 unknown ⇒ 播放页只给一句通用提示
    const real = shape('E_NETDISK_LOGIN_REQUIRED', '还未登录夸克账号,请前往【配置中心】登录');
    expect(classifySourceFailure(real)).toBe('netdisk_login');
    const guidance = guidanceOf(real);
    expect(guidance.title).toContain('网盘未登录');
    // 上游说的「配置中心」是 TVBox 生态的说法，本 App 的入口必须给对
    expect(guidance.hint).toContain('设置 → 网盘登录');
    // 登录之前重试和换源都没用，不进自动重试
    expect(isTransientFailure('netdisk_login')).toBe(false);
  });

  it('网盘登录文案没有独立错误码时不误伤分享类文案', () => {
    // 死链/封禁文案不含「登录」，仍按原档位走（detectNetdiskError 不会给出登录码）
    expect(classifySourceFailure(shape('E_NO_PLAY_URL', '分享者账号已被封禁'))).toBe('no_play_url');
  });
});

/**
 * PL-03 批次 D：版本面板的判死角标（决策 V1）。
 *
 * 角标是唯一会**在用户点之前**就把结论写在界面上的地方，所以它的门槛比报错文案更严：
 * `unknown` 与「没判定」必须留空，否则矩阵的保守性在界面上又被败光了。
 */
describe('capabilityBadgeOf（判死角标只在 unplayable 时出现）', () => {
  function assessment(
    over: Partial<PlaybackCapabilityAssessment> = {},
  ): PlaybackCapabilityAssessment {
    return {
      verdict: 'unplayable',
      reason: 'container_unsupported',
      action: 'remux',
      container: 'avi',
      evidence: 'head',
      platform: 'web',
      ...over,
    };
  }

  it('未判定与「不知道」一律没有角标', () => {
    expect(capabilityBadgeOf(null)).toBeNull();
    expect(capabilityBadgeOf(undefined)).toBeNull();
    expect(capabilityBadgeOf(assessment({ verdict: 'unknown', reason: 'container_unrecognized' }))).toBeNull();
    expect(capabilityBadgeOf(assessment({ verdict: 'playable', reason: 'container_supported' }))).toBeNull();
    // mkv 在网页端是「不知道」：这是本批最容易误标成一枚红徽章的组合
    expect(capabilityBadgeOf(assessment({ verdict: 'unknown', reason: 'device_capability_unknown', container: 'mkv' })))
      .toBeNull();
  });

  it('角标按位置分档，且只说结论不说出路', () => {
    expect(capabilityBadgeOf(assessment({ platform: 'web' }))).toBe('网页端播不了');
    expect(capabilityBadgeOf(assessment({ platform: 'android_native' }))).toBe('本机解不开');
    expect(capabilityBadgeOf(assessment({ platform: 'android_webview' }))).toBe('本机解不开');
    expect(capabilityBadgeOf(assessment({ reason: 'not_video_content', container: 'html' }))).toBe('不是视频');
    expect(capabilityBadgeOf(assessment({ reason: 'drm_protected', action: 'switch_version' }))).toBe('DRM 保护');
    expect(capabilityBadgeOf(assessment({ reason: 'video_codec_unsupported' }))).toBe('缺解码器');
    expect(capabilityBadgeOf(assessment({ reason: 'audio_codec_unsupported' }))).toBe('缺解码器');
    // 判死但成因不在表里（矩阵以后加档）⇒ 宁可不标，不要瞎说
    expect(capabilityBadgeOf(assessment({ reason: 'name_hint_only' }))).toBeNull();
  });
});

/*
 * PL-03 批次 C 真机补档（2026-12-08，HONOR NTH-AN00）：
 * 把一个已索引的 SAF 文档改名再点播放，原生给的是 `IllegalArgumentException` + `FileNotFoundException`
 * 混在一句里。旧口径下 `isSourceInternalMessage` 先命中，本地片库的一条报错被说成
 * 「爬虫在源站侧执行出错，本 App 无法修复。建议换源或换线路」——源站没有参与这一次播放。
 * 两条修正：① 调用方给了显式 `reason` 就先按成因走；② 本地可用性错误码独立成档。
 */
describe('本地文件读不到的归因（PL-03 批次 C 真机补档）', () => {
  /** 真机 logcat 原文（NativeEngine.error 的 detail，仅省略了重复的 cause 前缀） */
  const DEVICE_LOSS_DETAIL =
    'Source error\ncode=ERROR_CODE_IO_UNSPECIFIED | cause=UnexpectedLoaderException: Unexpected IllegalArgumentException: Failed to determine if primary:Movies/PeanutIM/PL03/PL03.S01E08.1080p.h264.aac.mp4 is child of primary:Movies/PeanutIM/PL03: java.io.FileNotFoundException: Missing file for primary:Movies/PeanutIM/PL03/PL03.S01E08.1080p.h264.aac.mp4';

  it('显式 reason 优先于文案猜测：带 player_capability 的原生失败不再被说成源侧异常', () => {
    const err = shape('E_UNSUPPORTED_FORMAT', '原生播放器没能打开这个文件，网页内核也读不到它', DEVICE_LOSS_DETAIL, 'player_capability');
    expect(classifySourceFailure(err)).toBe('player_capability');
    expect(guidanceOf(err, { local: true }).hint).not.toContain('换源');
  });

  it('没有 reason 时仍按文案猜测走（不改既有口径）', () => {
    expect(
      classifySourceFailure(shape('E_UNSUPPORTED_FORMAT', '暂不支持该格式', '爬虫调用失败: NullPointerException: Attempt to invoke virtual method')),
    ).toBe('source_internal');
  });

  it('三个本地可用性码都归成本地档位，即使 detail 里满是 Java 异常原文', () => {
    for (const code of ['E_PERMISSION_REQUIRED', 'E_ROOT_UNAVAILABLE', 'E_FILE_MOVED'] as const) {
      const err = shape(code, '文件读不到', DEVICE_LOSS_DETAIL);
      expect(classifySourceFailure(err)).toBe('local_unavailable');
      // 这一档本来就是本机的事，本地/在线两套口径必须给同一句，别在覆写表里再抄一份
      expect(guidanceOf(err, { local: true })).toEqual(guidanceOf(err));
    }
  });

  it('本地档的说法是「重扫/重新授权」，不是换源换线路，也不进自动重投', () => {
    const g = guidanceOf(shape('E_FILE_MOVED', '文件已移动或改名，请重新扫描该目录', DEVICE_LOSS_DETAIL));
    expect(g.title).toBe('这个文件现在读不到了');
    expect(g.hint).toContain('重新扫描');
    expect(g.hint).toContain('重新授权');
    expect(g.hint).not.toContain('换源');
    expect(g.hint).not.toContain('线路');
    expect(g.actions).not.toContain('switch-source');
    expect(g.actions).not.toContain('switch-line');
    expect(g.actions).not.toContain('retry-native');
    expect(isTransientFailure('local_unavailable')).toBe(false);
  });

  it('localFileLossCodeOf 按证据分三档，认不出就留空', () => {
    expect(localFileLossCodeOf(DEVICE_LOSS_DETAIL)).toBe('E_FILE_MOVED');
    expect(localFileLossCodeOf('E_PERMISSION_REQUIRED:native_bridge_missing')).toBe('E_PERMISSION_REQUIRED');
    expect(localFileLossCodeOf('open failed: EACCES (Permission denied)')).toBe('E_PERMISSION_REQUIRED');
    expect(localFileLossCodeOf('E_ROOT_UNAVAILABLE:empty_playable_uri')).toBe('E_ROOT_UNAVAILABLE');
    expect(localFileLossCodeOf('java.nio.file.NoSuchFileException: No such file or directory')).toBe('E_FILE_MOVED');
    // NativeEngine 把明细截到 200 字符：真机那条 E08 恰好砍在 `FileNotFoundException` 之前
    expect(localFileLossCodeOf(DEVICE_LOSS_DETAIL.slice(0, DEVICE_LOSS_DETAIL.indexOf('is child of') + ' is child of'.length)))
      .toBe('E_FILE_MOVED');
    // 授权失效优先于「文件没了」：ENOTSUP 那类含糊文本不许被成本地档
    expect(localFileLossCodeOf('UnrecognizedInputFormatException: content://')).toBeNull();
    expect(localFileLossCodeOf('')).toBeNull();
    expect(localFileLossCodeOf(null)).toBeNull();
  });

  it('技术线也不再念「源侧执行异常」：文件/目录两档收敛成本机口径', () => {
    expect(sanitizeSourceMessage(DEVICE_LOSS_DETAIL)).toBe(LOCAL_FILE_LOSS_MESSAGE);
    expect(sanitizeSourceMessage('E_PERMISSION_REQUIRED:native_bridge_missing')).toBe(LOCAL_FILE_LOSS_MESSAGE);
    expect(sanitizeSourceMessage('E_ROOT_UNAVAILABLE:empty_playable_uri')).toBe(LOCAL_FILE_LOSS_MESSAGE);
    // 源侧的 Java 异常照旧归源侧：这一档不越界去认领别人的失败
    expect(sanitizeSourceMessage('爬虫调用失败: IllegalArgumentException: 缺少字段')).toBe(SOURCE_INTERNAL_MESSAGE);
  });
});
