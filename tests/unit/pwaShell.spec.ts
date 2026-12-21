/**
 * Web 应用壳离线缓存的注册判定与壳清单计算（E1/C4）
 *
 * 两边各钉一族：
 * - `pwaShell`：四道闸门的**顺序与收敛方向**。这里最贵的一次失误是「原生也注册了 SW」——
 *   APK 与 Web 共用同一份 `dist`，一旦注册，发新版后 WebView 可能继续跑旧壳，而那副面孔
 *   和用户眼里的「更新没生效」完全一样；所以原生判定必须排在最前，且任何一项读不到
 *   都往「不注册」收敛。
 * - `swPrecache`：清单来源与标签。清单来自 `index.html` 的真实引用加上本次产物的全部自有
 *   js/css（写死就等着发版漏改，只收入口那几块则离线冷开起不来），标签必须随清单内容变
 *   （它就是缓存淘汰的扳机），且不许把外链和媒体收进来。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { firstPartyChunkUrls, htmlShellUrls, manifestIconUrls, renderSw, shellTagOf } from '../../build/swPrecache';
import { readShellEnv, registerAppShell, shellDecision, SW_URL } from '@/shared/pwaShell';

const WEB_OK = { native: false, dev: false, supported: true, secure: true };

describe('注册判定：四道闸门，顺序即优先级', () => {
  it('四项都允许才注册', () => {
    expect(shellDecision(WEB_OK)).toBe('register');
  });

  it('原生容器永不注册（APK 与 Web 共用同一份产物，这条排在最前）', () => {
    expect(shellDecision({ ...WEB_OK, native: true })).toBe('skip:native');
    // 优先级：即便其余四项全是最利于注册的样子，native 仍然先挡下来
    expect(shellDecision({ native: true, dev: false, supported: true, secure: true })).toBe('skip:native');
    expect(shellDecision({ native: true, dev: true, supported: false, secure: false })).toBe('skip:native');
  });

  it('开发服务器不注册：否则改完代码拿到幽灵壳，看起来像代码没生效', () => {
    expect(shellDecision({ ...WEB_OK, dev: true })).toBe('skip:dev');
  });

  it('无 SW 能力 / 非安全上下文都不注册，且缺信息一律往「不注册」收敛', () => {
    expect(shellDecision({ ...WEB_OK, supported: false })).toBe('skip:unsupported');
    expect(shellDecision({ ...WEB_OK, secure: false })).toBe('skip:insecure');
    // 当前测试环境就是 dev：现读环境必须报出 skip，而不是凭猜测放行
    expect(shellDecision(readShellEnv())).toBe('skip:dev');
  });
});

describe('registerAppShell：只在判定放行时才碰浏览器 API，且永不抛', () => {
  function stubWorker(register: () => Promise<unknown>) {
    Object.defineProperty(globalThis.navigator, 'serviceWorker', { value: { register }, configurable: true });
  }

  it('放行时按固定地址注册一次', async () => {
    const register = vi.fn(async () => undefined);
    stubWorker(register);
    expect(await registerAppShell(WEB_OK)).toBe('registered');
    expect(register).toHaveBeenCalledTimes(1);
    expect(register).toHaveBeenCalledWith(SW_URL);
  });

  it('原生容器下根本不问浏览器要 SW', async () => {
    const register = vi.fn(async () => undefined);
    stubWorker(register);
    expect(await registerAppShell({ ...WEB_OK, native: true })).toBe('skip:native');
    expect(register).not.toHaveBeenCalled();
  });

  it('注册被拒（无 sw.js / 用户禁用 SW）时退成 failed，不抛给启动链路', async () => {
    stubWorker(async () => {
      throw new Error('Registration failed');
    });
    await expect(registerAppShell(WEB_OK)).resolves.toBe('failed');
  });
});

describe('壳清单：只收本次构建真实引用的同源资源', () => {
  const HTML = [
    '<link rel="stylesheet" href="/assets/index-CcHQysIu.css">',
    '<script src="/boot-theme.js"></script>',
    '<script type="module" src="/assets/index-DufvFZCG.js"></script>',
    '<link rel="modulepreload" href="/assets/vue-B1oC5H-o.js">',
    '<link rel="manifest" href="/manifest.webmanifest">',
    '<link rel="apple-touch-icon" href="/icons/icon-192.png">',
    '<link rel="preload" href="https://cdn.other/x.js">',
    '<img src="/uploads/poster.png">',
  ].join('\n');

  it('入口 + 预加载 chunk + 样式 + 引导脚本 + manifest + 图标进清单，外链与图片不进', () => {
    expect(htmlShellUrls(HTML).sort()).toEqual(
      [
        '/assets/index-CcHQysIu.css',
        '/assets/index-DufvFZCG.js',
        '/assets/vue-B1oC5H-o.js',
        '/boot-theme.js',
        '/icons/icon-192.png',
        '/manifest.webmanifest',
      ].sort(),
    );
  });

  it('带查询串的同源资源按去参路径收（清单里不许出现会随时效变的地址）', () => {
    expect(htmlShellUrls('<script src="/boot-theme.js?v=3"></script>')).toEqual(['/boot-theme.js']);
  });

  // 实测过的坑：只预缓存 index.html 引用的那几块，离线冷开的第一个动态 import() 就取不到，
  // bootstrap() 停在 router.isReady()，界面是永远转动的启动骨架——所以清单要盖住全部自有代码。
  it('自有代码块全量入清单：懒加载路由离线冷开也要能起来', () => {
    const dir = mkdtempSync(join(tmpdir(), 'peanut-shell-'));
    try {
      for (const name of [
        'index-DufvFZCG.js',
        'DetailView-CcHQysIu.js',
        'index-CcHQysIu.css',
        'poster-D4Rq_A1b.js',
        'segment-0001.ts',
        'subtitles.srt',
        'cover.webp',
      ]) {
        writeFileSync(join(dir, name), '');
      }
      expect(firstPartyChunkUrls(dir).sort()).toEqual(
        [
          '/assets/DetailView-CcHQysIu.js',
          '/assets/index-CcHQysIu.css',
          '/assets/index-DufvFZCG.js',
          '/assets/poster-D4Rq_A1b.js',
        ].sort(),
      );
      // 正控制：漏收任何一个 js/css 都意味着离线冷开可能拿到 404 的块
      expect(firstPartyChunkUrls(dir)).not.toContain('/assets/cover.webp');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('assets 目录不存在时收成空表，而不是抛（构建产物结构变了要能看出来）', () => {
    expect(firstPartyChunkUrls(join(tmpdir(), 'peanut-shell-not-here'))).toEqual([]);
  });

  it('manifest 图标单独收（它们不在 HTML 引用链上），非法 JSON 收成空表', () => {
    expect(
      manifestIconUrls(
        JSON.stringify({ icons: [{ src: '/icons/icon-512.png' }, { src: '/icons/maskable-512.png' }] }),
      ),
    ).toEqual(['/icons/icon-512.png', '/icons/maskable-512.png']);
    expect(manifestIconUrls('{ not json')).toEqual([]);
  });

  it('标签只看清单内容：同一份产物恒等，多一个文件就换一组缓存名', () => {
    expect(shellTagOf(['/a.js', '/b.js'])).toBe(shellTagOf(['/b.js', '/a.js']));
    expect(shellTagOf(['/a.js'])).not.toBe(shellTagOf(['/a.js', '/b.js']));
    expect(shellTagOf(['/a.js'])).toMatch(/^[0-9a-f]{12}$/);
  });

  it('渲染把两个占位都替掉，且不留下未替换的模板痕迹', () => {
    const out = renderSw("const CACHE_TAG = '__CACHE_TAG__';\nconst PRECACHE = '__PRECACHE__';\n", [
      '/index.html',
      '/assets/a.js',
    ]);
    expect(out).not.toContain('__CACHE_TAG__');
    expect(out).not.toContain('__PRECACHE__');
    expect(out).toContain('const PRECACHE = ["/assets/a.js","/index.html"];');
    expect(out.match(/const CACHE_TAG = '[0-9a-f]{12}';/)).not.toBeNull();
  });
});
