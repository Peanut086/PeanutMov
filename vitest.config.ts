import { fileURLToPath, URL } from 'node:url';
import { defineConfig } from 'vitest/config';
import vue from '@vitejs/plugin-vue';

export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  define: {
    __APP_VERSION__: JSON.stringify('test'),
    __BUILD_TIME__: JSON.stringify('2026-01-01T00:00:00.000Z'),
  },
  test: {
    globals: true,
    environment: 'happy-dom',
    setupFiles: ['./tests/setup.ts'],
    include: ['tests/**/*.spec.ts'],
    exclude: ['node_modules', 'dist', 'android'],
    clearMocks: true,
    // A1（2026-12-01）：固化串行基线。并发跑多个 spec 会出现与改动无关的假红
    // （0.1.8 发布实测：默认并发 3 例超时红，串行 342 文件 3630 例全绿），
    // 此前靠人工加 `--maxWorkers=1` 复跑判定，容易把时序问题当成回归。
    // 代价是全量约 194s → 666s：本地改动用 `npm run test:related -- <文件>`，全量交给 CI。
    fileParallelism: false,
    // 数据层用例的 beforeEach 会 closeDb/deleteDatabase（fake-indexeddb）；
    // 并发文件数从 26 涨到 200 后，钩子排队等资源的时间远超断言本身
    // （downloadCreateInFlight 单跑 4.3s，全量时 beforeEach 顶到 30s 超时）。
    // 仅放宽钩子超时，不改任何断言语义。
    hookTimeout: 60000,
    // 路由导航用例（17 条懒加载路由逐个 push）在 31 个文件并发时实测 >5s，
    // 单跑 2.2s 通过 → 属并发资源竞争，非逻辑缺陷。仅放宽单测超时。
    testTimeout: 20000,
    // 脚手架阶段两包尚未提交测试用例，允许 0 用例通过；PKG-A/B 补齐后该配置可移除
    passWithNoTests: true,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html'],
      include: ['src/**/*.ts', 'src/**/*.vue'],
      exclude: ['src/**/*.d.ts', 'src/main.ts', 'src/mocks/**'],
      // B6：默认 false 时「任一用例红 → 整张覆盖率表不打」。2026-12-21 两次全量实测都踩中：
      // 用例本身只是 `resetAll()` 在仪器化下挂死（单跑同一文件全绿），却因为表缺失而
      // 看不出覆盖率有没有回归。红的时候更要拿到表。
      reportOnFailure: true,
      // B6：覆盖率地板。数值不是愿望值，是 2026-12-21 全量实测（627 文件 / 7462 例全绿，
      // `npx vitest run --coverage --hookTimeout=120000`，1225s）：
      //   语句 82.01 / 分支 82.87 / 函数 76.74 / 行 82.01
      // 各取「实测减 1 点」当底线——只留够一轮增删文件的抖动余量，掉真档才拦得住。
      // 与体量棘轮反着咬：那边是「实况降了要压记录值」，这边是「实况升了要抬地板」，
      // 否则地板形同虚设（低的是函数档 76.74，`src/components/download` 25%、
      // `src/components/source` 19.71% 这些整目录无人调用的展示组件在拖）。
      // 注意：B7 起 CI 的 Test 步骤就是 `npm run test:cov`（`.github/workflows/ci.yml`），
      // 地板每次推送都真的拦红；判据与实测计时写在那处注释里。
      // 重新量一次就改这里，别改成想要-but-没达到的数。
      // 只在全量运行上有意义：跑单个文件时 `all` 会把其余文件算成 0%，地板必红——那是口径，不是回归。
      thresholds: {
        statements: 81,
        branches: 81,
        functions: 75,
        lines: 81,
      },
    },
  },
});
