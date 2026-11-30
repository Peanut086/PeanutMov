## 总体方案

仓库同时管理两种独立的依赖体系：
- Web/Node 前端（Vue 3 + Vite）使用 npm，以 `package.json` + `package-lock.json` 锁定全部版本；构建产物通过 Capacitor 桥接进 Android 原生工程。
- Android 原生层独立使用 Gradle（JVM），依赖声明位于 `android/build.gradle`、`android/app/build.gradle`、`android/variables.gradle`，远程仓库为 `google()` + `mavenCentral()`。

两个层次之间只有一个显式的“耦合点”——Android 应用版本号由根 `package.json#version` 单一来源派生。除此之外，两套依赖不存在互相引用关系，因此不存在统一升级窗口的约束，只能各自按语义版本更新。

## 关键文件

- `package.json`：唯一的前端依赖清单，包含运行期依赖 (`dependencies`) 与开发期依赖 (`devDependencies`)。所有能力包都挂在 `@capacitor/*` 命名空间下（core、filesystem、screen-orientation、share、status-bar、keep-awake、network、local-notifications、android）。
- `package-lock.json`：npm 的确定性锁定文件（存在根目录，CI 用 `npm ci` 安装）。
- `patches/@capacitor__android.patch`：通过 `patch-package` 对已安装的 `@capacitor/android` 进行源级补丁，修正其 HTTP 拦截逻辑（允许 `http://127.0.0.1` 和 `http://localhost` 绕过代理拦截，避免本地调试代理无限超时）。
- `android/build.gradle`、`android/app/build.gradle`、`android/variables.gradle`：Gradle 顶层及 app 模块依赖声明，集中声明 Google Services、Crashlytics、ExoPlayer/Media3、OkHttp、Gson、slf4j-android、QuickJS (drpy)、jsoup、xcrash 等。
- `android/gradle/wrapper/gradle-wrapper.properties`：固定 Gradle 发行版 `8.11.1-all.zip`，开启 `validateDistributionUrl=true`，不允许自定义 Maven 镜像下载。
- `.github/workflows/release.yml`：唯一的 CI 发布流水线，负责 Node/Java 环境安装、依赖安装、测试、Vite 构建、Capacitor sync、签名 APK 生成与 release 发布。

## 架构与约定

### npm / Node 层

1. **依赖范围严格区分**：业务运行时库进入 `dependencies`，仅工具链与测试框架进入 `devDependencies`。Capacitor 各平台插件被拆分到 `dependencies`（因为会被打包入 PWA/APK）而非作为开发依赖。
2. **确定性安装**：`scripts.build` 会先跑 `vue-tsc --noEmit` 类型检查再构建；CI 强制 `npm ci`，确保安装行为完全等同于 `package-lock.json`。
3. **Postinstall 补丁**：`postinstall` 钩子运行 `npx patch-package`，消费 `patches/` 下的差异。补丁以已安装包内相对路径为目标，不引入新的可执行脚本依赖，便于在裸 Node 环境中复用 Patch。该方式用于修补非项目自身源码的第三方依赖，而不将其 fork 到本仓库。
4. **无私有 registry**：根目录没有 `.npmrc`、`pnpm-workspace.yaml` 或自定义 `repository` 字段，依赖全部来自公共 npm registry。
5. **Node 版本要求**：CI `actions/setup-node@v4` 固定 Node 22；本机当前环境 v24，但发布流程只认 22。

### Gradle / Android 层

1. **Gradle Wrapper 固定**：`gradlew` 不再直接调用系统 Gradle，而是下载并缓存 `8.11.1` 发行版（`distributionBase=GRADLE_USER_HOME`）。`validateDistributionUrl=true` 校验下载完整性，禁止覆盖 URL 绕过 CDN。
2. **中央仓库声明**：顶层 `buildscript` 与 `allprojects` 仅启用 `google()` + `mavenCentral()`；没有添加任何私有仓库、阿里云镜像或 `GRADLE_OPTS` 参数，因此私有镜像必须配置在上游 Gradle 用户层面。
3. **App 依赖集中在 `android/app/build.gradle`**：原生三方库通过 `implementation` 声明。Jar 文件类依赖（如 TVBox drpy jar）放在 `android/app/libs/`，通过 `fileTree` + `flatDir` 引入，属于小型二进制 vendoring。
4. **版本变量外提至 `variables.gradle`**：Google Play Services、appcompat、test 等相关版本以 `ext.*Version` 形式定义并被 `android/build.gradle` 与 `app/build.gradle` 共享；Media3 系列、OkHttp、Gson、jsoup、xcrash 等则以完整坐标写在各依赖处（Media3 子模块保持 1.3.1 一致性）。
5. **Capacitor plugin 依赖用 project 引用**：`implementation project(':capacitor-android')` 与 `project(':capacitor-cordova-android-plugins')`，表示这些是 Git submodule 形式的本地 Android Library。
6. **可选的 Google Services**：`app/build.gradle` 末尾 try/catch 包裹的 `com.google.gms.google-services` 仅在存在 `google-services.json` 时注入，使离线/开源副本仍能构建。

### 跨语言版本协议（package.json → APK）

`android/app/build.gradle` 中的 `resolveVersion` 闭包会在 Gradle 构建阶段读 `../package.json`，做如下变换：
- 剥离 `-prerelease` 与 `+buildMeta`，前缀 `v/V` 自动去除；
- `versionName = x.y.z`；`versionCode = x * 10000 + y * 100 + z`；
- 主版本上限 199，次/补丁上限 99；超过上限日志告警但不中断构建；
- `package.json` 缺失、损坏或非语义数字时回退到 `FALLBACK_VERSION_NAME='0.1.7'` / `FALLBACK_VERSION_CODE=107`，确保离线构建稳定；回退值需与维护者同步，否则覆盖安装失败。

`.github/workflows/release.yml` 在 CI 中二次校验这个契约：
- 标签必须是 `vX.Y.Z`，且 `GITHUB_REF_NAME` 与 `package.json#version` 必须严格一致；
- 再次校验 `major ≤ 199, minor ≤ 99, patch ≤ 99`；
- 解析 APK 的 `versionName` / `versionCode`，确认与 tag 数学对应；
- 验证签名证书 SHA-256 等于 `ANDROID_KEY_CERT_SHA256` Secret；
- 基于 `update.json` 生成 OTA 更新描述并发布 draft Release。

### 运行时额外依赖（动态加载）

应用本身不在编译期硬编码 drpy spider jar、CMS probe jar 等爬虫运行时——它们通过 `scripts/scan-drpy-sources.cjs`、`scripts/cms-probe.cjs`、`src/services/jarProbe.ts` 在运行期探测 `/api/drpy/...jar` 远端地址并触发下载，随后由 `NativeEngine`/`spiderPlugin` 热加载。这类“部署时依赖”不属于 npm/Gradle 依赖树，而由服务层动态发现与缓存。

## 已观察到的规范（非主观断言）

- `package.json` 是所有前端依赖的唯一声明入口，开发者应把新增第三方包加入 `dependencies` 或 `devDependencies`，不应手动编辑 `node_modules`。
- 变更需重新生成 `package-lock.json`（`npm install` 而非直接改 lock）。
- 针对已安装包（尤其是 Capacitor）的二进制/源文件修改应放入 `patches/@capacitor__android.patch`，由 `postinstall` 的 `patch-package` 在每次依赖安装后重放。
- 版本号变更应同步完成：① `package.json#version`；② `android/app/build.gradle` 中的 `FALLBACK_VERSION_NAME` / `FALLBACK_VERSION_CODE`（若语义版本超出 range 需要调整）；③ 创建带 `vX.Y.Z` 语义化的 git tag —— 否则 GitHub Actions release 会拒绝合并分支。
- Android 侧依赖升级应优先保证 Media3 系列（`exoplayer` / `exoplayer-hls` / `ui` / `datasource-okhttp` / `session` / `transformer`）同处于同一主版本（当前 1.3.1），Gradle 注释明确强调 `版本必须与其余 Media3 模块一致`。
- Gradle wrapper 不可被绕过，新机器必须先运行 `./gradlew` 获取 8.11.1，不能在 `gradlew` 上挂本地 Maven 镜像。
- CI 构建时使用 Java 21 (Temurin)；Node 为 22。任意上游环境与此不一致都会导致工作区重建（cache key 含 runner OS）。

## 证据强度

| 主题 | 证据来源 | 强度 |
|---|---|---|
| npm 依赖与锁定 | `package.json`, `package-lock.json` | 高 |
| postinstall patch 机制 | `package.json#scripts`, `patches/@capacitor__android.patch` | 高 |
| Gradle 仓库与依赖 | `android/{build.gradle,app/build.gradle}` | 高 |
| Gradle Wrapper 固定 | `android/gradle/wrapper/gradle-wrapper.properties` | 高 |
| 版本号契约 (semver → versionCode) | `android/app/build.gradle#resolveVersion` | 高 |
| CI 版本/签名校验 | `.github/workflows/release.yml` | 高 |
| 运行时外部 jar 探测 | `src/services/jarProbe.ts`, `scripts/scan-drpy-sources.cjs` | 中（运行时发现，非声明式依赖） |