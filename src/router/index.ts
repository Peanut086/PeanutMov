import { createRouter, createWebHashHistory, type RouteRecordRaw } from 'vue-router';

import { AppError, toAppError } from '@/shared/errors';
import { COMPLIANCE_VERSION } from '@/shared/constants';
import { logger } from '@/shared/logger';

/**
 * 合规门禁依赖注入点。
 *
 * router 只依赖 `get()` 与 `isComplianceAccepted()` 两个方法（API-10 的子集）。
 * 实现由 `main.ts` 注入真实 `settingsService`；router 本身不直接引用任何实现。
 */
export interface ComplianceGateLike {
  get(): Promise<{ complianceVersion: number; complianceAcceptedAt: number | null }>;
  isComplianceAccepted(version: number): Promise<boolean>;
}

let complianceGate: ComplianceGateLike | null = null;

/** 注册/替换合规门禁实现（main.ts 调用） */
export function setComplianceGate(gate: ComplianceGateLike): void {
  complianceGate = gate;
}

/**
 * 判定当前是否已接受最新合规声明。
 * 门禁未注册时视为"未同意"，把用户导向 `/welcome`（首启最安全的行为）；
 * 读取失败时不阻塞导航（避免设置读库异常导致 App 不可用，FR-45 的正常路径优先）。
 */
async function isComplianceSatisfied(): Promise<boolean> {
  if (!complianceGate) {
    logger.warn('合规门禁未注册，按未同意处理');
    return false;
  }
  try {
    const settings = await complianceGate.get();
    if (settings.complianceAcceptedAt === null) return false;
    if (settings.complianceVersion < COMPLIANCE_VERSION) return false;
    return await complianceGate.isComplianceAccepted(COMPLIANCE_VERSION);
  } catch (e) {
    const err = toAppError(e, 'E_DB');
    logger.error('读取合规状态失败，放行导航', err);
    return true;
  }
}

/** 首启合规可自由访问的路由（避免重定向循环） */
const COMPLIANCE_FREE_ROUTES = new Set<string>(['welcome', 'compliance']);

const routes: RouteRecordRaw[] = [
  {
    path: '/welcome',
    name: 'welcome',
    component: () => import('@/views/WelcomeView.vue'),
    meta: { requiresLayout: false, depth: 0, title: '欢迎' },
  },
  {
    path: '/',
    name: 'home',
    component: () => import('@/views/HomeView.vue'),
    meta: { requiresLayout: true, tab: 'home', depth: 0, title: '首页' },
  },
  {
    path: '/library',
    name: 'library',
    component: () => import('@/views/LibraryView.vue'),
    meta: { requiresLayout: true, tab: 'library', depth: 0, title: '媒体库' },
  },
  {
    path: '/search',
    name: 'search',
    component: () => import('@/views/SearchView.vue'),
    meta: { requiresLayout: false, depth: 1, title: '搜索' },
  },
  {
    path: '/live',
    name: 'live',
    component: () => import('@/views/LiveView.vue'),
    meta: { requiresLayout: true, tab: 'live', depth: 0, title: '直播' },
  },
  {
    path: '/live/epg',
    name: 'epg',
    component: () => import('@/views/EpgView.vue'),
    meta: { requiresLayout: false, depth: 1, title: '节目单' },
  },
  {
    // EXT-06/FR-68：回看播放（sourceId = 直播源 id，programId = 节目键 `${startAt}:${title}`）
    // REV-31：参数名与实义对齐（原 channelId 实际承载「直播源 id」）
    path: '/replay/:sourceId/:programId',
    name: 'replay',
    component: () => import('@/views/ReplayPlayerView.vue'),
    meta: { requiresLayout: false, depth: 1, title: '回看' },
  },
  {
    path: '/detail/:mediaId',
    name: 'detail',
    component: () => import('@/views/DetailView.vue'),
    meta: { requiresLayout: false, depth: 1, title: '详情' },
  },
  {
    path: '/player/:mediaId/:episodeId?',
    name: 'player',
    component: () => import('@/views/PlayerView.vue'),
    meta: { requiresLayout: false, immersive: true, depth: 2, title: '播放' },
  },
  {
    path: '/downloads',
    name: 'downloads',
    component: () => import('@/views/DownloadsView.vue'),
    meta: { requiresLayout: true, tab: 'downloads', depth: 0, title: '下载' },
  },
  {
    path: '/history',
    name: 'history',
    component: () => import('@/views/HistoryView.vue'),
    meta: { requiresLayout: false, depth: 1, title: '观看历史' },
  },
  {
    // D2：本地观影报告（历史表聚合，不联网）
    path: '/report',
    name: 'report',
    component: () => import('@/views/WatchReportView.vue'),
    meta: { requiresLayout: false, depth: 1, title: '观影报告' },
  },
  {
    path: '/favorites',
    name: 'favorites',
    component: () => import('@/views/FavoritesView.vue'),
    meta: { requiresLayout: false, depth: 1, title: '收藏' },
  },
  {
    // F06：观影片段接力包。只搬「坐标」不搬数据库，导出与导入都在这一页闭环
    path: '/relay',
    name: 'relay',
    component: () => import('@/views/RelayPackView.vue'),
    meta: { requiresLayout: false, depth: 1, title: '观影片段接力包' },
  },
  {
    // HI-02：片单（与收藏、历史各自记账，不做双向同步 —— 决策 D4）
    path: '/collections',
    name: 'collections',
    component: () => import('@/views/CollectionsView.vue'),
    meta: { requiresLayout: false, depth: 1, title: '片单' },
  },
  {
    path: '/collections/:id',
    name: 'collection-detail',
    component: () => import('@/views/CollectionDetailView.vue'),
    meta: { requiresLayout: false, depth: 2, title: '片单' },
  },
  {
    // F01：更新雷达（一卡一部在追的剧；主语是「我在追」而不是「搜得到」，所以不并进媒体库）
    path: '/radar',
    name: 'radar',
    component: () => import('@/views/UpdateRadarView.vue'),
    meta: { requiresLayout: false, depth: 1, title: '更新雷达' },
  },
  {
    // F02：AI 观影助手。自然语言 → 结构化意图 → 本机搜索；没有端点也能用（退规则解析）
    path: '/ai-assistant',
    name: 'ai-assistant',
    component: () => import('@/views/AiAssistantView.vue'),
    meta: { requiresLayout: false, depth: 1, title: 'AI 观影助手' },
  },
  {
    // F03：字幕工作台。载入 → 修时间轴 → AI 翻译 → 存本机 / 导出（可带 ?rootId=&fileId= 从片库进来）
    path: '/subtitle-workbench',
    name: 'subtitle-workbench',
    component: () => import('@/views/SubtitleWorkbenchView.vue'),
    meta: { requiresLayout: false, depth: 1, title: '字幕工作台' },
  },
  {
    // F09：媒体库自动刮削。挑候选 → 生成 NFO 草稿 → 复制或导出（写回片库目录本批未接，见服务注释）
    path: '/metadata-scrape',
    name: 'metadata-scrape',
    component: () => import('@/views/MetadataScrapeView.vue'),
    meta: { requiresLayout: false, depth: 1, title: '元数据刮削' },
  },
  {
    // F10：版本侦探。同一集的片库文件 / 下载产物 / 在线候选并排比较，评分逐维摊开依据
    path: '/version-detective',
    name: 'version-detective',
    component: () => import('@/views/VersionDetectiveView.vue'),
    meta: { requiresLayout: false, depth: 1, title: '版本侦探' },
  },
  {
    path: '/settings',
    name: 'settings',
    component: () => import('@/views/SettingsView.vue'),
    meta: { requiresLayout: true, tab: 'me', depth: 0, title: '我的' },
  },
  {
    path: '/settings/sources/import',
    name: 'source-import',
    component: () => import('@/views/ImportSubscriptionView.vue'),
    meta: { requiresLayout: false, depth: 1, title: '导入订阅' },
  },
  {
    // P0-1：CHG-12 订阅管理页恢复可达。页面与刷新台账（`describeRefreshOutcome`）早已就位，
    // 缺的只是入口——没有它，"导入 → 体检 → 刷新 → 清理"闭环在 UI 上断在导入这一步。
    path: '/settings/subscriptions',
    name: 'subscriptions',
    component: () => import('@/views/SubscriptionListView.vue'),
    meta: { requiresLayout: false, depth: 1, title: '订阅管理' },
  },
  {
    path: '/settings/subscriptions/eval',
    name: 'subscription-eval',
    component: () => import('@/views/EvalSubscriptionView.vue'),
    meta: { requiresLayout: false, depth: 1, title: '批量订阅评测' },
  },
  {
    path: '/settings/netdisk',
    name: 'netdisk-settings',
    component: () => import('@/views/NetdiskSettingsView.vue'),
    meta: { requiresLayout: false, depth: 1, title: '网盘账号' },
  },
  {
    path: '/douban',
    name: 'douban',
    component: () => import('@/views/DoubanView.vue'),
    meta: { requiresLayout: false, depth: 1, title: '豆瓣榜单' },
  },
  {
    path: '/settings/backup',
    name: 'backup',
    component: () => import('@/views/BackupView.vue'),
    meta: { requiresLayout: false, depth: 1, title: '数据备份' },
  },
  {
    path: '/settings/logs',
    name: 'logs',
    component: () => import('@/views/LogsView.vue'),
    meta: { requiresLayout: false, depth: 1, title: '运行日志' },
  },
  {
    // P2/P3：片头片尾标记的「账本」页。播放页的面板只能改当前这一集，重复劳动究竟省没省、
    // 机器学的偏置对不对、外部标记进没进来，都只有在这里才看得见——没有它，投影是黑盒。
    path: '/settings/skip-marks',
    name: 'skip-marks',
    component: () => import('@/views/SkipMarksView.vue'),
    meta: { requiresLayout: false, depth: 1, title: '片头 / 片尾标记' },
  },
  {
    // IM-02 / 决策 V7：扫描的控制面集中在一页（游标、统计、台账三件事必须在同一处对齐），
    // 首页卡与目录面板只放入口，不各自摆一套进度。
    path: '/settings/local-scan',
    name: 'local-scan',
    component: () => import('@/views/ScanView.vue'),
    meta: { requiresLayout: false, depth: 1, title: '本地扫描' },
  },
  {
    // BK-02 批次 E：导入只写暂存表，接回本机文件这一段需要独立的一页走完（授权 → 绑定 → 匹配 → 写回）。
    // 入口同时放设置页与备份页——修复 X 的入口不能被 X 本身挡住。
    path: '/settings/migration',
    name: 'migration',
    component: () => import('@/views/MigrationWizard.vue'),
    meta: { requiresLayout: false, depth: 1, title: '迁移与重关联' },
  },
  {
    // IM-04 批次 D：扫描报告与修复队列的落地页。扫描页管「扫到哪了」，这一页管
    // 「扫完之后有几条要动手、分别怎么动手」——两件事的读者动作不同，不挤在同一页。
    path: '/settings/local-scan/report',
    name: 'scan-report',
    component: () => import('@/views/ScanReportView.vue'),
    meta: { requiresLayout: false, depth: 1, title: '扫描报告' },
  },
  {
    // EXT-01：源健康治理中心（设置页进入，二级页）
    path: '/health-center',
    name: 'health-center',
    component: () => import('@/views/HealthCenterView.vue'),
    meta: { requiresLayout: false, depth: 1, title: '源健康中心' },
  },
  {
    // EXT-08：导入诊断（jar 预取 + 失败分类 + 报告导出，二级页）
    path: '/import-diagnostic',
    name: 'import-diagnostic',
    component: () => import('@/views/ImportDiagnosticView.vue'),
    meta: { requiresLayout: false, depth: 1, title: '导入诊断' },
  },
  {
    path: '/settings/about',
    name: 'about',
    component: () => import('@/views/AboutView.vue'),
    meta: { requiresLayout: false, depth: 1, title: '关于' },
  },
  {
    path: '/legal/compliance',
    name: 'compliance',
    component: () => import('@/views/ComplianceView.vue'),
    meta: { requiresLayout: false, depth: 1, title: '合规声明' },
  },
  {
    path: '/:pathMatch(.*)*',
    name: 'not-found',
    component: () => import('@/views/NotFoundView.vue'),
    meta: { requiresLayout: false, depth: 0, title: '页面不存在' },
  },
];

/**
 * `[data-scroll="page"]` 是不是真正的滚动者：列表页没给它的高度设上限，内容把整页撑高，
 * 容器自身不溢出（scrollTop 恒为 0），此时滚动发生在文档上。
 */
function isInnerScroller(el: HTMLElement | null): el is HTMLElement {
  return el !== null && el.scrollHeight > el.clientHeight + 1;
}

const router = createRouter({
  // Capacitor 下 file:///本地服务用 hash 模式更稳（技术方案 2 章）
  history: createWebHashHistory(),
  routes,
  scrollBehavior(to, _from, savedPosition) {
    // 内层容器只记录自身溢出的位置（由 beforeEach leave 钩子保存）
    const savedScrollTop = (to.meta as { scrollTop?: number })?.scrollTop
      ?? (history.state as { scrollTop?: number } | null)?.scrollTop;
    const innerTop = typeof savedScrollTop === 'number' && savedScrollTop > 0 ? savedScrollTop : 0;
    // 整页滚动位置优先用离开前自己存的，savedPosition 只作兜底
    const savedScrollY = (history.state as { scrollY?: number } | null)?.scrollY;
    const pageTop = Math.max(
      typeof savedScrollY === 'number' && savedScrollY > 0 ? savedScrollY : 0,
      typeof savedPosition?.top === 'number' && savedPosition.top > 0 ? savedPosition.top : 0,
    );

    // 前进到新页：此刻旧页还没被替换，同步回顶，新页不会先停在上页的滚动位置上
    if (innerTop === 0 && pageTop === 0) {
      document.querySelector<HTMLElement>('[data-scroll="page"]')?.scrollTo(0, 0);
      window.scrollTo(0, 0);
      return false;
    }

    // 返回：等目标页（含 KeepAlive 回插）挂进文档、内容高度恢复后再定位
    return new Promise((resolve) => {
      setTimeout(() => {
        const container = document.querySelector<HTMLElement>('[data-scroll="page"]');
        if (isInnerScroller(container) && innerTop > 0) {
          container.scrollTop = innerTop;
          container.dispatchEvent(new Event('scroll'));
        } else if (pageTop > 0) {
          window.scrollTo(0, pageTop);
        }
        // 虚拟网格不能等浏览器异步派发滚动事件，返程首帧需要立刻按新位置重算窗口。
        document.dispatchEvent(new Event('scroll'));
        resolve(false);
      }, 100);
    });
  },
});

/**
 * 保存滚动位置守卫：在路由离开前，把当前页的滚动位置存进 history.state，
 * 返回时恢复。这里必须存两个值：
 * - `scrollTop`：`data-scroll="page"` 内层容器自己的溢出（真的可滚时才有）；
 * - `scrollY`：整页滚动的位置。vue-router 自带的 savedPosition 是在 DOM 换页之后
 *   才取的，那会儿离场页已经压进文档流把位置钳掉了，所以不信它，自己存一份。
 */
router.beforeEach((_to) => {
  const container = document.querySelector<HTMLElement>('[data-scroll="page"]');
  if (container) {
    const state = {
      ...(history.state as Record<string, unknown>),
      scrollTop: container.scrollTop,
      scrollY: window.scrollY,
    };
    try {
      history.replaceState(state, '');
    } catch {
      // 静默失败
    }
  }
  // 不阻塞后续守卫（合规守卫）
  return true;
});

/**
 * 首启合规守卫（技术方案 8.1）：
 * 1. 未同意或声明版本落后，且目标不是 welcome/compliance → `/welcome`
 * 2. 已同意当前版本却访问 `/welcome` → `/`
 */
router.beforeEach(async (to) => {
  const routeName = typeof to.name === 'string' ? to.name : '';
  const satisfied = await isComplianceSatisfied();

  if (!satisfied && !COMPLIANCE_FREE_ROUTES.has(routeName)) {
    return { name: 'welcome', replace: true };
  }
  if (satisfied && routeName === 'welcome') {
    return { name: 'home', replace: true };
  }
  return true;
});

router.afterEach((to) => {
  const title = typeof to.meta.title === 'string' ? to.meta.title : '';
  const appName = import.meta.env.VITE_APP_NAME ?? 'PeanutMov';
  if (typeof document !== 'undefined') {
    document.title = title ? `${title} · ${appName}` : appName;
  }
});

router.onError((error) => {
  const err = new AppError('E_UNKNOWN', '页面加载失败，请返回重试', { cause: error });
  logger.error('路由加载失败', err);
});

export { routes };
export default router;
