# PeanutMov 前端样式体系

## 1. 采用的系统与工具链

- **构建**: Vite (`vite.config.ts`) + `@vitejs/plugin-vue`
- **框架**: Vue 3 SFC，通过 `<style scoped>` 实现组件内样式隔离
- **样式语言**: 纯 **CSS**（无 SCSS / Sass）。`package.json` 虽有 `sass` 依赖，但 `src/styles/` 下全部为 `.css`；SCSS 未启用。
- **UI 框架**: **零外部 UI 组件库**，自研 `src/components/` + 全局原子类
- **主题方案**: 基于 CSS Custom Properties 的三色板 + 语义层设计令牌，由 `data-theme` 属性驱动（dark/light）
- **浏览器/WebView 目标**: 以 Capacitor Android WebView 为主（Vitest 使用 `happy-dom`）

## 2. 关键文件与职责边界

| 路径 | 职责 |
|---|---|
| `index.html` | 应用根节点，挂载 App.vue |
| `src/styles/tokens.css` | **核心设计令牌表**：原始色板 → 语义值 → 组件别名（三层结构），含 dark / light 两套 `:root` / `[data-theme]` |
| `src/styles/reset.css` | 仅做盒模型、字体、列表等最小 reset，不注入风格决策 |
| `src/styles/global.css` | 骨架样式、原子级布局类（`.page`, `.row`, `.stack`, `.truncate-1`, `.clamp-2`）、骨架屏 shimmer、路由进入动画、响应式内容宽度上限 |
| `src/styles/transitions.css` | 路由过渡 & 状态切换动画，注释中要求与 `scoped` 规则共存时的优先级策略 |
| `src/styles/player.css` | 播放器全屏画布、字幕叠加层、HUD、原生 underlay/fullscreen 兼容层，非 scoped 全局注入 |
| `src/main.ts` | 入口按顺序 import `global.css` / `player.css`，从而一次性注册所有全局 CSS |
| `src/composables/useTheme.ts` | 运行时切换 `document.documentElement.setAttribute('data-theme', ...)` |
| `src/composables/useScopedPalette.ts` | 从 tokens 派生受作用域约束的调色盘，供组件内部生成颜色 |
| `src/App.vue` | 初始化主题并挂载全局 `font-family`、安全区变量等基础环境 |
| `src/services/paletteService.ts` | 运行时抽取画面主色，动态覆盖部分 token 完成“动态主色” |
| `docs/03-设计规范/设计规范.md` | 设计规范文档（与 `tokens.css` 头部 v2 变更同步） |

## 3. 架构与约定

### 3.1 令牌三层结构（强制层级）

`tokens.css` 顶部注释明确声明：

> 三层结构：palette（原始值）→ semantic（语义）→ component（组件别名），**只允许组件使用 semantic / component 层，禁止直接引用 palette。**

- **第一层（Primitive）**：`--p-neutral-*`、`--p-amber-*`、`--p-green-*`、`--p-red-*`、`--p-blue-*`、`--p-violet-*`。这些变量仅在 theme 定义层使用。 
- **第二层（Semantic）**：`--color-bg-base/surface/elevated/pressed/overlay/sunken/skeleton`、`--color-text-primary/secondary/tertiary/disabled`、`--color-brand/*`、`--color-success/warning/danger/info(-soft/-border)`、`--color-border/divider`、`--color-tier-fast` 等命名空间前缀。
- **第三层（Component / alias）**：例如 `--color-accent`、`--color-text` 作为历史兼容别名（`tokens.css` 中 `--color-accent: var(--color-brand); --color-text: var(--color-text-primary);`），保证 86 个旧组件无需改名。

所有色彩都提供 WCAG AA 对比度注释（如 `/* 7.9:1 */`、`/* 4.7:1（AA 正文可用） */`），亮色主题行首注释标注具体对比度值。

### 3.2 主题机制

- 默认 `:root` = dark；`[data-theme="light"]` 覆盖同名语义变量实现浅色模式。
- `color-scheme: dark` 在暗色主题下声明，让滚动条等 UA 控件跟随主题。
- `useTheme.ts` 负责切换 `data-theme`；`App.vue` 在启动时根据系统偏好或设置加载对应主题。

### 3.3 响应式策略

- **不使用媒体查询断点**。统一以 CSS `max()` / `min()` + CSS 自定义安全区变量（`var(--safe-left)`, `var(--safe-right)`, `var(--safe-bottom)` 等）适配刘海与安全区。
- 内容最大宽度用选择器排除特定页面：`.route-view:not([data-route='detail']):not([data-route='player']):not([data-route='welcome'])`，`max-width: var(--layout-content-max-width)`，规范中限定平板才生效。
- `reset.css` 内置 `prefers-reduced-motion: reduce`，强制关闭一切动画（用于辅助功能）。

### 3.4 组件样式写法约定

- 业务组件统一采用 Vue `<style scoped>`；样式被编译为带 `[data-v-xxxxx]` 属性的宿主作用域。
- 仅三类样式走全局 CSS：`tokens.css`（全局变量）、`reset.css`（通用 reset）、`player.css` 及 `player-chrome.css`（播放器全屏 overlay，必须全局而非 scoped）。Player chrome 注释说明“扁平选择器比 scoped 的 [data-v-xxx] 更可核对”，因此刻意绕开 scoped。
- 公共原子类集中在 `global.css`，以单名 BEM 风格（`page`, `page-body`, `page-title`, `section-title`, `text-secondary`, `row`, `stack`, `truncate-1`, `clamp-2`, `film-perf*`, `tap-target`, `skeleton`, `state-enter`, `sheet-list__item`, `route-view`）暴露，避免组件重复书写 flex 等布局。
- 播放器和 HUD 大量使用 CSS 变量控制透明度与模糊：`--blur-player-hud`, `--gradient-top-fade`, `--gradient-bottom-fade`, `--space-*`, `--radius-*`。

### 3.5 动效与可访问性

- 所有过渡统一走 CSS transition/animation（无 JS animation 库），并使用设计令牌中的 `--duration-*` 与 `--ease-*`。
- `route-view` 只做位移动画，**不使用 opacity**；注释解释：headless / 低端 WebView 中动画冻结时 opacity 会停在起点导致整块内容不可见——这是“可读性优先”的取舍。
- `focus-visible` 以品牌色描边呈现焦点环；`prefers-reduced-motion` 全局归零动画。

### 3.6 品牌与图形资源

- 品牌主色琥珀金（`--p-amber-*`、`--color-brand`）贯穿按钮、CTA、渐变（`--gradient-brand`、`--gradient-brand-cta`）、阴影（`--shadow-brand`）。
- 豆瓣业务线使用独立绿色系语义变量（`--color-douban*`）。
- SVG 图标集中放在 `src/components/icons/`；Android 原生资源在 `design/brand/android-res/`，由 `scripts/generate-brand-assets.mjs` 生成。

## 4. 已观察到的约束（有源码依据）

1. **禁止直接使用 primitive token**：`tokens.css` 头注明文“只允许组件使用 semantic / component 层，禁止直接引用 palette”，且 500+ 行语义变量的命名规范即为此契约的实际载体。
2. **主题切换通过 `data-theme` 属性**，而非 class；所有 CSS 主题覆盖均挂到 `[data-theme="light"]`。
3. **业务样式应写在 `<style scoped>`**；仅有 `player.css` / `player-chrome.css` 两类全局样式在代码中被故意打破该惯例。
4. **全局样式必须导入到 `global.css`**：该文件通过 `@import './reset.css'; @import './tokens.css'; @import './transitions.css';` 统一聚合，`main.ts` 仅 import `global.css`。
5. **不提供任何第三方 CSS 组件库或原子库**：`package.json` 依赖中没有 tailwind/unocss/bulma 等，项目从零写 CSS。
6. **不使用 SCSS/Sass**：尽管 devDependencies 中存在 `sass`，`src/styles/` 内无 `.scss`/`.sass` 文件，无 `@use` / `@import scss` 语法。
7. **WCAG 可访问性基线为 AA**：token 注释逐项标注对比度，`prefers-reduced-motion` 被硬编码进 reset。
8. **播放期间原生 underlay 要求整绘制链透明**：`html.native-underlay` / `html.native-underlay body` / `html.native-underlay .app-root` 上以 `!important` 将背景色置 `transparent`（`player.css` 第 100+ 行），以保证 ExoPlayer surface 可见。

## 5. 缺失与注意点

- 没有构建期样式 lint（不存在 stylelint/postcss-preset-env 配置）。
- 没有 Design Token 自动化生成（CSS vars 手写维护，与 `docs/03-设计规范/设计规范.md` 保持人工同步）。
- 只有 CSS Custom Properties 的简单 theme 切换，无动态主题引擎；“动态主色”通过 `paletteService` 计算后覆盖少量 token 变量实现。
- CSS `@layer` / Cascade Layers 未使用，所有层叠关系靠文件名顺序 + 选择器特异性 + 少数 `!important`（播放器原生兼容场景）控制。