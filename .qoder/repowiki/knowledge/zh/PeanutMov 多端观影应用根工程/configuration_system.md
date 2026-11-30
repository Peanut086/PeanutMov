## 概述

PeanutMov 的“配置”分两个层次，没有统一的配置文件：
1) **构建期 / 部署期**由 Vite、Capacitor、Gradle 注入；2) **运行期**用户偏好存储在 IndexedDB 中，通过 `services/settingsService.ts` + `stores/settingsStore.ts` 暴露为可响应式读取的 `AppSettings`。项目无服务端，因此不存在远程 feature-flag 服务。

## 一、构建期与部署期配置

### Vite 构建变量
- 声明入口：`.env.example`，注释明确要求复制为 `.env.local` 使用，且仅 `VITE_` 前缀会被注入浏览器。
- TypeScript 类型声明在 `src/env.d.ts` 的 `ImportMetaEnv` 接口中集中列出：`VITE_APP_NAME`、`VITE_DEMO_BASE`、`VITE_USE_MOCK`、`VITE_DEBUG_LOG`、`VITE_API_BASE`，以及 Vite 自带的 `DEV`/`PROD`/`MODE`/`BASE_URL`。
- `vite.config.ts` 用 `define` 额外注入全局常量 `__APP_VERSION__`（来自 `package.json`）和 `__BUILD_TIME__`（构建时的 ISO 时间）。
- 消费方示例：`src/router/index.ts` 在标题兜底处读 `import.meta.env.VITE_APP_NAME ?? 'PeanutMov'`。

约束（代码强制实现）：
- `type: "module"`（`package.json`），所有 JS/TS 以 ESM 加载。
- `build.target = 'es2020'`，`sourcemap: false`，生产构建禁用 sourcemap。
- 依赖被拆分为 `hls.js`、`vue/*`、`vue-router`、`pinia`、`idb` 五个 manualChunks，作为包体级默认配置。

### Capacitor 原生侧配置
- `capacitor.config.ts`：定义 appId=`com.qoder.cinema`、appName=`PeanutMov`、webDir=`dist`；Android WebView 允许混合内容、开启 cleartext；StatusBar overlaysWebView=false，edge-to-edge 边距交给 `adjustMarginsForEdgeToEdge: 'auto'`。
- Android 端版本由 `android/app/build.gradle` 从根目录 `package.json` 解析 semver，派生 `versionName=x.y.z` 与 `versionCode=x*10000+y*100+z`；回退值 `FALLBACK_VERSION_NAME='0.1.7'`/`FALLBACK_VERSION_CODE=107`，当 `package.json` 不可读时走该分支。
- release keystore 通过 Gradle 外部环境变量 `ANDROID_KEYSTORE_PATH`/`ANDROID_KEYSTORE_PASSWORD`/`ANDROID_KEY_ALIAS`/`ANDROID_KEY_PASSWORD` 注入（签名仅在四者皆非空时启用）。
- `android/variables.gradle` 集中声明 `minSdkVersion=29`、`compileSdkVersion=35`、`targetSdkVersion=35` 等统一版本号，供多模块引用。
- Google Play Services 插件条件加载：只有当 `android/app/google-services.json` 存在时才 apply。

### 平台差异桥
`src/shared/platform.ts`（推断）+ 命名约定 `.web.ts`（如 `src/native/netdiskPlugin.web.ts`）区分 Web/Native 实现，前端按运行时环境自动选择。