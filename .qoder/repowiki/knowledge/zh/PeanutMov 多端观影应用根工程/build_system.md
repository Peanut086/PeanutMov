# PeanutMov 构建系统

## 1. 整体方案

项目采用 **Vite 6 + Vue 3** 作为前端构建工具，通过 **Capacitor 7** 将 Web 产物注入 Android 原生容器，最终由 **Gradle** 在 CI 中签名并产出 APK。版本、更新描述和签名材料全部通过 Git Tag（`vX.Y.Z`）驱动。

关键分层：
- Web 构建：`package.json#scripts.build` → `vue-tsc --noEmit` 类型检查 → `vite build` 输出到 `dist/`
- 原生桥接：`cap sync android` 把 `dist/` 复制到 `android/app/src/main/assets/public/`
- 原生打包：`gradlew :app:assembleRelease` 在 `android/` 下用签名 keystore 产出 APK
- CI 自动化：`.github/workflows/release.yml` 触发于 push `v*` tag，校验 tag、版本号、签名证书后创建 draft release

## 2. 关键文件

- `package.json`：定义 version `0.1.7`，提供 `dev/build/build:only/typecheck/test/test:cov/cap:*` scripts；`postinstall` 执行 `patch-package`，使 `patches/@capacitor__android.patch` 生效
- `vite.config.ts`：解析 `pkg.version` 注入为全局常量 `__APP_VERSION__`（避免 npm 包名 `peanutmov` 导致 `process.env.npm_package_version` 为 `0.0.0`），同时注入 `__BUILD_TIME__` 构建时间；手动 chunk 拆分 `hls.js` / `vue` / `vue-router` / `pinia` / `idb`；输出 `es2020`，关闭 sourcemap，chunkSizeWarningLimit=800
- `vitest.config.ts`：覆盖测试配置，共享 Vite alias `@`，在 test 环境覆写 `__APP_VERSION__='test'`、`__BUILD_TIME__='2026-01-01T00:00:00.000Z'`；使用 `happy-dom` 环境，`hookTimeout=60s` / `testTimeout=20s` 解决 IndexedDB/RPC 并发竞争导致的超时，`passWithNoTests=true` 允许脚手架阶段通过
- `capacitor.config.ts`：`appId=com.qoder.cinema`，`webDir=dist`；Android 开启 `adjustMarginsForEdgeToEdge:'auto'`、`StatusBar.overlaysWebView=false` 以适配 Android 15 edge-to-edge；`server.cleartext=true`、`androidScheme=https` 供 Capacitor dev server 使用
- `android/variables.gradle`：集中声明 `minSdkVersion=29`、`compileSdkVersion=35`、`targetSdkVersion=35`；注释解释了为何从 23 提升到 29（SRS §1.4/NFR-C01 对齐，下载/drpy/jar/日志全落在私有目录）
- `.github/workflows/release.yml`：CI 主流水线（见下文第 3 节）
- `patches/@capacitor__android.patch`：`patch-package` 应用后的 Capacitor Android 包临时修补

## 3. CI Release 流程 (GitHub Actions)

Pipeline 步骤与约束如下（按执行顺序）：

| 步骤 | 动作 | 硬性约束 |
|---|---|---|
| Checkout | `actions/checkout@v4` | — |
| Setup Node | `setup-node@v4`，Node 22 + npm cache | — |
| Setup Java | `setup-java@v4`，Temurin JDK 21 | — |
| Setup SDK | `sdkmanager 'platforms;android-35' 'build-tools;35.0.0'` | 强制指定 API level 35 |
| Verify signing secrets | 从 `secrets.ANDROID_KEYSTORE_*` 解码 JKS 到 runner temp | 若任一 secret 缺失则直接报错 (`:?...`) |
| Install | `npm ci` | 生产安装，不走 `devDependencies` 的交互式提示 |
| Test | `npm run test:run` | 类型检查已在 build 前完成；未包含 build 类型检查，独立步骤运行 vitest |
| Build | `npm run build` | 先 vue-tsc 再 vite build |
| Sync | `npx cap sync android` | 同步 dist 到 Android assets |
| Verify tag version | shell 脚本校验 tag 格式 `^\d+\.\d+\.\d+$` 且 `< package.json.version` | 同时要求 major≤199、minor/patch≤99 |
| Assemble | `bash ./gradlew :app:assembleRelease` | 传入 keystore 路径、别名、密码 env |
| Verify & package | 调用 `apksigner verify` 比对 SHA-256 证书指纹、`aapt dump badging` 校验 APK 的 `versionName`/`versionCode = major*10000+minor*100+patch` | 三者任一不匹配即失败 |
| Upload artifacts | `PeanutMov-{tag}-release.apk` + `update.json` + `SHA256SUMS` | `if-no-files-found: error` |
| Create draft release | `softprops/action-gh-release@v2` | generate_release_notes 自动生成，files 列表与上传产物一致 |

其中 `verify-pipeline.ts`、`review-*.cjs`、`smoke-ui.cjs`、`source-health-probe.cjs`、`mumu-driver.cjs` 等位于 `scripts/` 目录的是评审辅助与冒烟脚本，不是构建目标；但它们依赖 `npm run build` 产生的 `dist/`。

## 4. 约定与规则

- **版本号单一来源**：`package.json#version` 是唯一发行版本号；CI 会将 Git tag `vX.Y.Z` 去掉首字母 `v` 与它严格比对，不一致即退出。Tag 也必须符合正则 `^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$` 且各段不超过 199/99/99。
- **APK versionCode 映射公式**：`versionCode = major * 10000 + minor * 100 + patch`，由 CI 在验证 APK badging 时反向计算断言；这也对应 Android 侧的 `defaultConfig.versionCode` 生成逻辑。
- **签名证书白名单**：构建产物的 SHA-256 必须等于 `secrets.ANDROID_KEY_CERT_SHA256`（去除 `:` 空格、统一大写后比较），否则拒绝发布——用于防止 keystore 被替换。
- **构建产物固定**：CI 只产出 APK，不会上传源码；`node_modules` 走 npm cache；`sourcemap: false` 意味着正式 APK 不包含 source map。
- **平台目标**：Web 侧 `vite build.target='es2020'`，Android targetSdk=35，Java 21。
- **TypeScript 类型检查与构建分离**：npm script `build` 先 `vue-tsc --noEmit` 做类型推断，再 `vite build`；`typecheck` 额外跑一遍 `tsc --noEmit -p tsconfig.node.json` 以检查 `.config.ts` 等 Node-side TS。
- **补丁机制**：通过 `patch-package` 在 `postinstall` 阶段自动应用 `patches/` 下的 diff；CAPACITOR_ANDROID_PATCH 路径引用表明这是面向 Capacitor Android 包的特定修补。