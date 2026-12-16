<script setup lang="ts">
/**
 * B6 · Web Ctrl+K 命令面板宿主
 *
 * App.vue 里像 ConfirmDialog 一样全局挂一份；仅 `canHover()`（桌面 Web）时真正生效，
 * 触屏/安卓这里一个原语都不挂（沿用 UiTooltip 的「触屏零开销」红线）。
 *
 * 三个命令源全部复用现成能力、不新建索引：
 * - 导航 / 设置：直接吃路由表 `{ routes }`（每条都有 `meta.title`），过滤掉带参数的详情/播放
 *   路由与欢迎/日志/节目单这类不适合直达的；`/settings/*` 归到「设置」组，其余归「导航」。
 * - 本地片库：走 `libraryService.queryLocalLibrary`（纯 IndexedDB、不联网不回源，SE-03 预算内），
 *   输入防抖 200ms（对齐 SearchView），请求代次 + AbortController 双保险，>64 字直接跳过——
 *   超长会被归一成 null 变成「没有关键词的整库浏览」，那是假结论。
 * - 最近使用：localStorage，开面板时载入，执行命令后置顶去重。
 *
 * 快捷键在 window **捕获**阶段拦 Ctrl/Cmd+K：播放页 `keyboardActions` 把不带修饰的 "k" 当锁屏，
 * 而它绑在 window 冒泡阶段——捕获里 preventDefault + stopPropagation 抢在前面，播放页原样不动。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';

import type { LocalWorkListItem } from '@/types/libraryQuery';
import { normalizeLibraryQuery } from '@/types/libraryQuery';

import UiCommand, { type UiCommandGroup } from '@/components/ui/UiCommand.vue';
import { routes } from '@/router';
import { buildLibraryQuery } from '@/services/libraryRouteQuery';
import { libraryService } from '@/services/libraryService';
import { loadCommandRecents, pushCommandRecent, type CommandRecent } from '@/services/commandRecents';
import { useUiStore } from '@/stores/uiStore';
import { useDebounce } from '@/composables/useDebounce';
import { canHover } from '@/composables/useHoverUi';
import { logger } from '@/shared/logger';

const LOCAL_LIMIT = 8;
/** 超长关键词归一会变 null（=无关键词浏览），面板宁可不查也不给一屏无关结果 */
const MAX_KEYWORD_LEN = 64;

interface StaticCommand {
  name: string;
  path: string;
  title: string;
  isSettings: boolean;
  primary: boolean;
}

/** 不适合「直达」的路由：首屏门禁、通配兜底、以及要靠查询参数才有意义的节目单 */
const ROUTE_DENY = new Set(['welcome', 'not-found', 'epg']);

const STATIC_COMMANDS: StaticCommand[] = (() => {
  const out: StaticCommand[] = [];
  for (const record of routes) {
    const name = typeof record.name === 'string' ? record.name : null;
    if (!name || ROUTE_DENY.has(name)) continue;
    const path = record.path;
    if (typeof path !== 'string' || path.includes(':')) continue;
    const meta = (record.meta ?? {}) as { title?: unknown; requiresLayout?: unknown };
    const title = typeof meta.title === 'string' && meta.title ? meta.title : name;
    out.push({
      name,
      path,
      title,
      isSettings: path.startsWith('/settings/'),
      primary: meta.requiresLayout === true,
    });
  }
  return out;
})();

const NAV_COMMANDS = STATIC_COMMANDS.filter((c) => !c.isSettings);
const SETTINGS_COMMANDS = STATIC_COMMANDS.filter((c) => c.isSettings);
const PRIMARY_COMMANDS = STATIC_COMMANDS.filter((c) => c.primary);

const router = useRouter();
const ui = useUiStore();
const web = canHover();

const query = ref('');
const recents = ref<CommandRecent[]>([]);
const libraryWorks = ref<LocalWorkListItem[]>([]);

function matches(cmd: StaticCommand, needle: string): boolean {
  return (
    cmd.title.toLowerCase().includes(needle) ||
    cmd.path.toLowerCase().includes(needle) ||
    cmd.name.toLowerCase().includes(needle)
  );
}

const visibleGroups = computed<UiCommandGroup[]>(() => {
  const needle = query.value.trim().toLowerCase();
  const groups: UiCommandGroup[] = [];

  if (!needle) {
    if (recents.value.length) {
      groups.push({
        label: '最近',
        items: recents.value.map((r) => ({
          id: r.kind === 'route' ? `route:${r.name}` : `work:${r.workId}`,
          label: r.label,
          hint: r.kind === 'route' ? '最近使用' : '片库',
        })),
      });
    }
    groups.push({
      label: '页面',
      items: PRIMARY_COMMANDS.map((c) => ({ id: `route:${c.name}`, label: c.title, hint: c.path })),
    });
    return groups;
  }

  const navHits = NAV_COMMANDS.filter((c) => matches(c, needle)).slice(0, 8);
  if (navHits.length) {
    groups.push({
      label: '导航',
      items: navHits.map((c) => ({ id: `route:${c.name}`, label: c.title, hint: c.path })),
    });
  }
  const setHits = SETTINGS_COMMANDS.filter((c) => matches(c, needle)).slice(0, 6);
  if (setHits.length) {
    groups.push({
      label: '设置',
      items: setHits.map((c) => ({ id: `route:${c.name}`, label: c.title, hint: c.path })),
    });
  }
  if (libraryWorks.value.length) {
    groups.push({
      label: '本地片库',
      items: libraryWorks.value.map((w) => ({
        id: `work:${w.workId}`,
        label: w.title,
        hint: w.year ? String(w.year) : '',
      })),
    });
  }
  return groups;
});

/* ---------- 本地片库：防抖 + 请求代次 + AbortController ---------- */
let lookupSeq = 0;
let lookupController: AbortController | null = null;

async function runLibraryLookup(raw: string): Promise<void> {
  const keyword = raw.trim();
  const seq = ++lookupSeq;
  lookupController?.abort();
  lookupController = null;
  if (keyword.length === 0 || keyword.length > MAX_KEYWORD_LEN) {
    libraryWorks.value = [];
    return;
  }
  const controller = new AbortController();
  lookupController = controller;
  try {
    const result = await libraryService.queryLocalLibrary({
      keyword,
      pageSize: LOCAL_LIMIT,
      signal: controller.signal,
    });
    if (seq !== lookupSeq || controller.signal.aborted) return;
    libraryWorks.value = result.items.slice(0, LOCAL_LIMIT);
  } catch (e) {
    if (seq !== lookupSeq) return;
    libraryWorks.value = [];
    logger.debug('命令面板本地片库查询失败（不影响其它命令源）', { error: (e as Error)?.message });
  } finally {
    if (lookupController === controller) lookupController = null;
  }
}

const debouncedLookup = useDebounce((value: string) => void runLibraryLookup(value), 200);

watch(query, (value) => {
  const keyword = value.trim();
  if (!keyword || keyword.length > MAX_KEYWORD_LEN) {
    debouncedLookup.cancel();
    libraryWorks.value = [];
    return;
  }
  debouncedLookup(value);
});

/* ---------- 打开/关闭：进面板载历史，出面板清状态与挂起请求 ---------- */
function resetTransient(): void {
  debouncedLookup.cancel();
  lookupController?.abort();
  lookupController = null;
  libraryWorks.value = [];
  query.value = '';
}

watch(
  () => ui.paletteOpen,
  (open) => {
    if (open) recents.value = loadCommandRecents();
    else resetTransient();
  },
  { immediate: true },
);

/* ---------- 执行命令 ---------- */
function goLocalWork(workId: string): void {
  void router.push({
    name: 'library',
    query: buildLibraryQuery({
      mode: 'local',
      sourceId: null,
      categoryId: null,
      filters: { type: null, yearFrom: null, yearTo: null, area: null, ext: null },
      localQuery: normalizeLibraryQuery({ workIds: [workId] }),
    }),
  });
}

function onSelect(id: string): void {
  if (id.startsWith('route:')) {
    const name = id.slice('route:'.length);
    const cmd = STATIC_COMMANDS.find((c) => c.name === name);
    void router.push({ name });
    if (cmd) recents.value = pushCommandRecent({ kind: 'route', name: cmd.name, label: cmd.title });
  } else if (id.startsWith('work:')) {
    const workId = id.slice('work:'.length);
    const label = libraryWorks.value.find((w) => w.workId === workId)?.title ?? workId;
    goLocalWork(workId);
    recents.value = pushCommandRecent({ kind: 'work', workId, label });
  }
  ui.closePalette();
  resetTransient();
}

/* ---------- 全局 Ctrl/Cmd+K（捕获阶段抢在播放页冒泡监听之前） ---------- */
function onKeydown(event: KeyboardEvent): void {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    event.stopPropagation();
    ui.togglePalette();
  }
}

onMounted(() => {
  if (!web) return;
  window.addEventListener('keydown', onKeydown, true);
});

onBeforeUnmount(() => {
  if (web) window.removeEventListener('keydown', onKeydown, true);
  debouncedLookup.cancel();
  lookupController?.abort();
});
</script>

<template>
  <UiCommand
    v-if="web"
    :open="ui.paletteOpen"
    :groups="visibleGroups"
    :query="query"
    @update:open="(next: boolean) => (next ? ui.openPalette() : ui.closePalette())"
    @update:query="(next: string) => (query = next)"
    @select="onSelect"
  />
</template>
