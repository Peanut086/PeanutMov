/**
 * 统一脱敏口径（A7③）
 *
 * 两半：结构级（备份导出按键名剔除）与文本级（日志/提示只打值）。
 * 文本级刻意与 `android/app/src/test/java/com/qoder/cinema/LogRedactorTest.java` 的
 * 断言一一对照——同一行字在原生文件里和从日志页复制出来，必须是同一个样子。
 *
 * 名单本体自 12-21 起住在 `@/shared/credentialKeys`，本文件验的是它的消费方行为。
 */
import { describe, expect, it } from 'vitest';

import { SENSITIVE_META_KEY } from '@/shared/credentialKeys';
import { formatEntry, parseLogText } from '@/shared/logLine';
import { redactExt, redactHeaders, redactLogText, stripSensitiveQuery } from '@/shared/redact';

describe('结构级：按键名剔除整项（备份导出用）', () => {
  it('SENSITIVE_META_KEY 覆盖 A4 立名单时的六类键名', () => {
    for (const key of ['Authorization', 'Cookie', 'token', 'api_key', 'X-API-KEY', 'secret', 'password', 'passwd']) {
      expect(SENSITIVE_META_KEY.test(key), key).toBe(true);
    }
    expect(SENSITIVE_META_KEY.test('User-Agent')).toBe(false);
    expect(SENSITIVE_META_KEY.test('Accept')).toBe(false);
  });

  /**
   * 签名类键名（BK-03 收口扩名单）：备份侧此前只认凭据本身、不认凭据的签名，
   * 日志侧的 `CREDENTIAL_KEY` 却早就把它们当凭据打码了——同一份内容两边口径不能相反。
   */
  it('SENSITIVE_META_KEY 覆盖 CDN 防盗链与站点签名的常见键名', () => {
    for (const key of [
      'sign',
      'Sign',
      'signature',
      'X-Signature',
      'q-signature',
      'q-sign-algorithm',
      'sig',
      'msign',
      'qsign',
      'auth_key',
      'AuthKey',
      'access_key',
      'accesskey',
    ]) {
      expect(SENSITIVE_META_KEY.test(key), key).toBe(true);
    }
  });

  /**
   * 带分隔符边界是为了不误杀：签名类键名都是短词，无边界会把含 `sign` 的正常配置键一起剔掉。
   * 反向也要钉住——驼峰连写的凭据不能因为「加了边界」而漏出去，所以前半始终无边界。
   */
  it('扩名单带分隔符边界：含 sign 的正常键名不误伤，连写的凭据仍命中', () => {
    for (const key of ['design', 'assigned', 'signal', 'designation', 'designer', 'unsigned', 'resign', 'markup']) {
      expect(SENSITIVE_META_KEY.test(key), key).toBe(false);
    }
    for (const key of ['accessToken', 'XCookie', 'X-Amz-Security-Token', 'apikey', 'SECRET_KEY']) {
      expect(SENSITIVE_META_KEY.test(key), key).toBe(true);
    }
    // 组合词按段命中：`signature-count` / `X-Signature-Algorithm` 说的都是同一枚签名
    expect(SENSITIVE_META_KEY.test('X-Signature-Algorithm')).toBe(true);
    expect(SENSITIVE_META_KEY.test('signature-count')).toBe(true);
  });

  it('redactHeaders 丢弃凭据条目整条，且不写空值占位', () => {
    const out = redactHeaders({
      Authorization: 'Bearer abc',
      Cookie: 'a=1',
      'X-Signature': 'abcdef123456',
      'User-Agent': 'PeanutMov/0.1.9',
      Accept: '*/*',
    });
    expect(out).toEqual({ 'User-Agent': 'PeanutMov/0.1.9', Accept: '*/*' });
    expect(out).not.toHaveProperty('Authorization');
  });

  it('redactExt 同口径剔顶层键，非敏感配置留着', () => {
    expect(
      redactExt({ cookie: 'x', token: 'y', sign: 'z', auth_key: 'w', name: '夸克', proxy: true, initExt: '{"a":1}' }),
    ).toEqual({ name: '夸克', proxy: true, initExt: '{"a":1}' });
    expect(redactExt(null)).toBeNull();
  });

  it('stripSensitiveQuery 删参数而不是打星号（备份要能被重新导入使用）', () => {
    const out = stripSensitiveQuery('https://a.com/d.m3u8?token=SECRET&id=7&expires=1764000000');
    expect(out).toBe('https://a.com/d.m3u8?id=7&expires=1764000000');
    expect(out).not.toContain('***');
    expect(stripSensitiveQuery('vod/1.m3u8?token=x')).toBe('vod/1.m3u8?token=x');
    expect(stripSensitiveQuery('https://a.com/d.m3u8?id=7')).toBe('https://a.com/d.m3u8?id=7');
  });

  /** 扩名单在 URL 侧的实际效果：防盗链签名与站点签名一起掉，时间戳留着才好排障 */
  it('stripSensitiveQuery 剔掉签名类参数（`sign=` / `auth_key=` / `q-signature=`）', () => {
    expect(stripSensitiveQuery('https://a.com/1.m3u8?sign=SECRET-SIGN&t=1764000000')).toBe(
      'https://a.com/1.m3u8?t=1764000000',
    );
    expect(stripSensitiveQuery('https://a.com/p.jpg?auth_key=1764-0-0-abc&x=1')).toBe(
      'https://a.com/p.jpg?x=1',
    );
    expect(stripSensitiveQuery('https://a.com/p.jpg?sig=SECRET&q-signature=SECRET&q-sign-algorithm=sha1&ak=keep')).toBe(
      'https://a.com/p.jpg?ak=keep',
    );
    // 已知残余边界：`key=` / 单字母键刻意不收，剔了只会让恢复出来的源取不到图
    expect(stripSensitiveQuery('https://a.com/d.mp4?key=ABC&path=/a/b')).toBe('https://a.com/d.mp4?key=ABC&path=/a/b');
  });
});

/** 埋进样本的真凭据值：断言它们逐个不可恢复 */
const SECRETS = [
  '1a2b3c4d5e6f7g8h', // __pus
  'ABCDEFGHIJ1234', // __kp
  'abcdefgh12345678', // pwd_id（分享口令即凭据）
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9', // JWT 头段
  'demo_sid=abc123def456aaa',
  '976a898f1122334455667788aabbccdd', // 未命中键名的会话值
  'TOKEVALUE123', // 直链 ?token=
  'abc123def456aa', // 直链 ?sign=
];

/** 一次真实链路会写进日志的四种形态：请求行、请求头 JSON、响应头 map、下载侧诊断行 */
const LOG_SAMPLE = [
  '2026-12-01 10:00:01.123 I [spider] PanQuark: 请求--> https://drive.quark.cn/1/clouddrive/file/sort?pr=ucpro&fr=pc&pwd_id=abcdefgh12345678&st=short&t=1764000000',
  '2026-12-01 10:00:01.400 D [spider] PanQuark: headers={"Cookie":"__pus=1a2b3c4d5e6f7g8h; __kp=ABCDEFGHIJ1234","Authorization":"Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload"}',
  '2026-12-01 10:00:02.010 W [spider] Site:xx: 响应--> {server=[TencentEdgeOne], set-cookie=[demo_sid=abc123def456aaa; path=/, server_session_4e4bb913=976a898f1122334455667788aabbccdd]}',
  '2026-12-01 10:00:03.500 I [download] HLS: 清单 md5=1a2b3c4d5e6f708192a3b4c5d6e7f809 size=1048576 status=200 直链 https://cdn.example.com/v/d.m3u8?token=TOKEVALUE123&sign=abc123def456aa&expires=1764000000',
].join('\n');

describe('redactLogText：验收指标「导出文本 grep 不到 cookie=/token= 的值」', () => {
  it('样本里每个凭据值都不可恢复', () => {
    const out = redactLogText(LOG_SAMPLE);
    for (const secret of SECRETS) expect(out, secret).not.toContain(secret);
  });

  it('没有任何 cookie=/token= 后面还挂着凭据值', () => {
    const out = redactLogText(LOG_SAMPLE);
    expect(out).not.toMatch(/\b(cookie|token)\s*[=:]\s*["']?[A-Za-z0-9._+/=-]{8,}/i);
    expect(out).not.toMatch(/token=(?!\*\*\*)[^\s,;}&]/i);
    expect(out).toContain('__pus=***');
    expect(out).toContain('?token=***');
  });

  it('键名、结构、诊断字段与主机路径全部保留（否则日志失去用处）', () => {
    const out = redactLogText(LOG_SAMPLE);
    expect(out).toContain('headers={"Cookie":"__pus=***');
    expect(out).toContain('"Authorization":"Bearer ***');
    expect(out).toContain('path=/');
    expect(out).toContain('server=[TencentEdgeOne]');
    expect(out).toContain('md5=1a2b3c4d5e6f708192a3b4c5d6e7f809');
    expect(out).toContain('size=1048576');
    expect(out).toContain('status=200');
    expect(out).toContain('https://drive.quark.cn/1/clouddrive/file/sort?pr=ucpro&fr=pc');
    expect(out).toContain('expires=1764000000');
    expect(out).toContain('&st=short');
  });
});

describe('redactLogText：与原生 LogRedactor 的逐条对照', () => {
  it('cookie 值区逐对打码：属性名与后续响应头仍可读', () => {
    const out = redactLogText(
      'Cookie: __pus=1a2b3c4d5e6f7g8h; __puus=abcdef9876543210; path=/, Accept=text/html',
    );
    expect(out).toContain('__pus=***');
    expect(out).toContain('__puus=***');
    expect(out).toContain('path=/');
    expect(out).toContain('Accept=text/html');
    expect(out).not.toContain('1a2b3c4d5e6f7g8h');
    expect(out).not.toContain('abcdef9876543210');
  });

  it('没有 名=值 结构的裸 cookie 串整段打掉', () => {
    expect(redactLogText('Cookie: AxVRT0aaaaRRRR8888bbbbCCCC')).toBe('Cookie: ***');
  });

  it('响应头 map 里的 set-cookie=[…] 也能逐个打码（原生 OPAQUE_VALUE 同口径）', () => {
    const out = redactLogText(
      '响应--> {server=[TencentEdgeOne], set-cookie=[demo_sid=abc123def456aaa; path=/, server_session_4e4bb913=976a898f1122334455667788aabbccdd]}',
    );
    expect(out).toContain('demo_sid=***');
    expect(out).toContain('server_session_4e4bb913=***');
    expect(out).toContain('path=/');
    expect(out).toContain('server=[TencentEdgeOne]');
    expect(out).not.toContain('abc123def456aaa');
    expect(out).not.toContain('976a898f1122334455667788aabbccdd');
  });

  it('Authorization 留方案名、打真令牌', () => {
    const out = redactLogText('请求头 Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9');
    expect(out).toContain('Bearer ***');
    expect(out).not.toContain('eyJhbGci');
  });

  it('没有键名但方案名与长令牌同时出现（curl 回显）', () => {
    const out = redactLogText('curl -H "bearer abcdef1234567890abcdef" https://a.com');
    expect(out).toContain('bearer ***');
    expect(out).not.toContain('abcdef1234567890abcdef');
  });

  it('未命中键名的会话材料按形状打码，诊断字段豁免', () => {
    expect(redactLogText('x server_session_4e4bb913=976a898f1122334455667788aabbccdd y')).toContain(
      'server_session_4e4bb913=***',
    );
    // md5 / size / status 是定位假清单的主要材料，32 位 hex 也不动
    expect(redactLogText('md5=976a898f1122334455667788aabbccdd size=1048576')).toBe(
      'md5=976a898f1122334455667788aabbccdd size=1048576',
    );
  });

  it('上游 msg 里拼的签名直链盖掉值区，主机与过期时间留着', () => {
    const out = redactLogText(
      '播放失败 https://pan.example.com/d/l.php?sign=WRONGTOK123&uk=1234567890&expires=1764000000',
    );
    expect(out).toContain('sign=***');
    expect(out).not.toContain('WRONGTOK123');
    expect(out).toContain('pan.example.com/d/l.php');
    expect(out).toContain('expires=1764000000');
  });

  it('形状门控：采集站搜索词不被当签名打掉，真签名才盖', () => {
    expect(redactLogText('GET https://a.com/api.php/provide/vod/?ac=detail&s=剑来')).toContain('&s=剑来');
    expect(
      redactLogText('GET https://a.com/d.m3u8?s=ZEOp28Xq1i79ab34%2F&t=1763000000'),
    ).toContain('s=***');
  });

  it('崩溃栈：URL 参数打码、帧与行号原样保留', () => {
    const out = redactLogText(
      'java.lang.RuntimeException: load failed: https://x.example.com/api?token=SECRET_ABC_123\n'
        + '    at com.qoder.cinema.SpiderPlugin.fetch(SpiderPlugin.java:534)\n'
        + '    at java.lang.Thread.run(Thread.java:1012)',
    );
    expect(out).toContain('?token=***');
    expect(out).not.toContain('SECRET_ABC_123');
    expect(out).toContain('at com.qoder.cinema.SpiderPlugin.fetch(SpiderPlugin.java:534)');
  });

  it('多行只影响命中行：换行数与后续行原样保留', () => {
    // 回归护栏：redactUrl 的具名参数值区是 `[^&#]*`，整段喂多行会把首条 URL 之后的
    // 全部内容吃成一个 ***（崩溃栈、日志页复制的续行都会中）
    const text =
      'a https://x.example.com/api?token=SECRET_ABC_123\n    at keep.one(Frame.java:1)\n    at keep.two(Frame.java:2)';
    const out = redactLogText(text);
    expect(out.split('\n')).toHaveLength(3);
    expect(out).toContain('?token=***');
    expect(out).toContain('    at keep.one(Frame.java:1)');
    expect(out).toContain('    at keep.two(Frame.java:2)');
  });

  it('人话文案与不含键值形态的行一字不改', () => {
    for (const text of [
      '该线路没有返回播放地址，请换线路',
      'HLS 下载进度 37%（1280 分片）',
      '',
    ]) {
      expect(redactLogText(text)).toBe(text);
    }
    expect(redactLogText(null)).toBe('');
    expect(redactLogText(undefined)).toBe('');
  });

  it('幂等：脱敏第二次跑结果不变', () => {
    const once = redactLogText(LOG_SAMPLE);
    expect(redactLogText(once)).toBe(once);
  });
});

describe('接到日志复制面（formatEntry）', () => {
  it('从落盘原文解析出的条目，复制出来已脱敏', () => {
    const [entry] = parseLogText(
      '2026-12-01 10:00:01.400 D [main] PanQuark: headers={"Cookie":"__pus=1a2b3c4d5e6f7g8h"} 直链 https://cdn.example.com/d.m3u8?token=TOKEVALUE123',
    );
    expect(entry).toBeDefined();
    const out = formatEntry(entry!);
    expect(out).toContain('2026-12-01 10:00:01.400 D [main] PanQuark:');
    expect(out).toContain('__pus=***');
    expect(out).toContain('?token=***');
    expect(out).not.toContain('1a2b3c4d5e6f7g8h');
    expect(out).not.toContain('TOKEVALUE123');
  });
});
