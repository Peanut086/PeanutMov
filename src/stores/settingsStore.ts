/**
 * 设置 Store（API-14）
 */
import { defineStore } from 'pinia';
import { computed, ref } from 'vue';

import { settingsService, AI_DEFAULTS, METADATA_SCRAPE_DEFAULTS, SUBTITLE_PROVIDER_DEFAULTS } from '@/services/settingsService';
import { appEvents } from '@/services/events';
import { COMPLIANCE_VERSION } from '@/shared/constants';
import { toErrorShape } from '@/shared/errors';
import { logger } from '@/shared/logger';
import type {
  AiSettings,
  AppErrorShape,
  AppSettings,
  BackupSettings,
  DeepPartial,
  NetdiskSettings,
  MetadataScrapeSettings,
  SubtitleProviderSettings,
} from '@/types';

export const useSettingsStore = defineStore('settings', () => {
  const settings = ref<AppSettings | null>(null);
  const ready = ref(false);
  const error = ref<AppErrorShape | null>(null);

  const theme = computed(() => settings.value?.theme ?? 'system');
  const player = computed(() => settings.value?.player ?? null);
  const gesture = computed(() => settings.value?.gesture ?? null);
  const download = computed(() => settings.value?.download ?? null);
  const netdisk = computed((): NetdiskSettings => settings.value?.netdisk ?? { quality: 'auto', threadCount: 4 });
  /** EXT-05：备份增强设置（缺省时给关闭态兜底，避免页面读到 undefined） */
  const backup = computed(
    (): BackupSettings =>
      settings.value?.backup ?? {
        scheduleMode: 'off',
        scheduleHour: 3,
        scheduleWeekday: 1,
        retentionCount: 5,
        encryptionEnabled: false,
        encryptionSalt: null,
        encryptionVerifier: null,
        lastScheduledAt: null,
        lastBackupAt: null,
        lastError: null,
        // 与 `BACKUP_DEFAULTS` / `defaultBackupSettings()` 同口径：默认不带全量本地索引（BK-02 U2）
        localFullIndexEnabled: false,
        // BK-03 D3：默认不排目录；这一格是本机偏好，不进备份
        excludedRootIds: [],
      },
  );

  let unsubscribe: (() => void) | null = null;
  let backupSchedulerBootstrapped = false;

  /** 彩蛋池总开关（缺省开）：NG 场记板 / 爆米花桶里程碑都受它 gate */
  const easterEggsEnabled = computed(() => settings.value?.easterEggsEnabled ?? true);

  /**
   * F02：AI 助手端点设置（缺省即「未配置」，读它不需要先开页）。
   * 兜底值直接取 `AI_DEFAULTS`，免得设置页和助手页各写一份「什么叫没配」。
   */
  const ai = computed<AiSettings>(() => settings.value?.ai ?? { ...AI_DEFAULTS });

  /**
   * F03：在线字幕 provider（同样默认即「未配置」，未配置时搜索面一个请求都不发）。
   * 与 `ai` 同一条理由：兜底值只从 `SUBTITLE_PROVIDER_DEFAULTS` 取，界面不再各自定义"什么叫没配"。
   */
  const subtitleProvider = computed<SubtitleProviderSettings>(() => settings.value?.subtitleProvider ?? { ...SUBTITLE_PROVIDER_DEFAULTS });

  /**
   * F09：媒体库自动刮削设置（默认关 = 一个外部请求都不发）。
   * 令牌不在这一组，走 KV 单键，见 `tmdbClientService.readTokenStatus`。
   */
  const metadataScrape = computed<MetadataScrapeSettings>(() => settings.value?.metadataScrape ?? { ...METADATA_SCRAPE_DEFAULTS });

  /**
   * EXT-05：借 App 启动（`App.vue` 在 onMounted 调 `load()`）拉起备份调度器。
   *
   * 之所以放在这里：`main.ts` / `stores/bootstrap.ts` 不在本任务允许修改的文件范围内，
   * 而调度器必须"App 一启动就生效"才能补执行漏跑的定时备份。
   * 用动态 import + 捕获异常，调度器不可用不影响设置加载。
   */
  function bootstrapBackupScheduler(): void {
    if (backupSchedulerBootstrapped) return;
    backupSchedulerBootstrapped = true;
    void import('@/services/backupScheduler')
      .then((mod) => mod.startBackupScheduler())
      .catch((e: unknown) => {
        logger.warn('备份调度器启动失败（不影响设置与手动备份）', e);
      });
  }

  async function load(): Promise<void> {
    if (ready.value && settings.value) return;
    try {
      settings.value = await settingsService.get();
      ready.value = true;
      error.value = null;
      if (!unsubscribe) {
        unsubscribe = appEvents.on('settings:changed', () => {
          void reload();
        });
      }
      bootstrapBackupScheduler();
    } catch (e) {
      error.value = toErrorShape(e, 'E_DB');
      ready.value = false;
    }
  }

  async function reload(): Promise<void> {
    try {
      settings.value = await settingsService.get();
      ready.value = true;
    } catch (e) {
      error.value = toErrorShape(e, 'E_DB');
    }
  }

  async function update(patch: DeepPartial<AppSettings>): Promise<void> {
    settings.value = await settingsService.update(patch);
    ready.value = true;
    error.value = null;
  }

  /** EXT-05：局部更新备份设置（定时模式 / 保留数量等） */
  async function updateBackup(patch: Partial<BackupSettings>): Promise<void> {
    // `AppSettings.backup` 不参与 DeepPartial 展开，这里显式合并后整体写回
    await update({ backup: { ...backup.value, ...patch } });
  }

  /**
   * F02：整组写回 AI 端点设置。与 `updateBackup` 同一个理由——`ai` 不参与 `DeepPartial`
   * 展开，逐格 patch 会写出 `{ ai: { baseUrl } }` 这种缺开关的半份设置。
   * Key 不在这里：它单独走 KV，见 `aiClientService.setApiKey`。
   */
  async function updateAi(patch: Partial<AiSettings>): Promise<void> {
    await update({ ai: { ...ai.value, ...patch } });
  }

  /**
   * F03：整组写回字幕 provider 设置，理由与 `updateAi` 同一条——`subtitleProvider` 不参与
   * `DeepPartial` 展开，逐格 patch 会写出缺开关的半份设置。
   */
  async function updateSubtitleProvider(patch: Partial<SubtitleProviderSettings>): Promise<void> {
    await update({ subtitleProvider: { ...subtitleProvider.value, ...patch } });
  }

  /** F09：整组写回刮削设置，理由与 `updateSubtitleProvider` 同一条 */
  async function updateMetadataScrape(patch: Partial<MetadataScrapeSettings>): Promise<void> {
    await update({ metadataScrape: { ...metadataScrape.value, ...patch } });
  }

  async function acceptCompliance(): Promise<void> {
    await settingsService.acceptCompliance(COMPLIANCE_VERSION);
    await reload();
  }

  /**
   * 不阻塞交互的设置写入：调用方不等落盘，但失败必须出声。
   *
   * 页面上大量 `void settings.update(...)` 把拒绝吞掉了——滑块/开关看起来已经改好，
   * 实际什么都没存。这里统一走数据层 → Toast 的既有桥接通道（`bindAppToasts`）。
   */
  function updateNonBlocking(patch: DeepPartial<AppSettings>): void {
    void update(patch).catch((e: unknown) => {
      const shape = toErrorShape(e, 'E_DB');
      error.value = shape;
      appEvents.emit('toast', { text: shape.message, type: 'error' });
    });
  }

  async function resetAllData(keepDemo: boolean): Promise<void> {
    await settingsService.resetAllData({ keepDemo });
    await reload();
  }

  function $dispose(): void {
    unsubscribe?.();
    unsubscribe = null;
  }

  return {
    settings,
    ready,
    error,
    theme,
    player,
    gesture,
    download,
    netdisk,
    backup,
    ai,
    subtitleProvider,
    metadataScrape,
    easterEggsEnabled,
    load,
    update,
    updateBackup,
    updateAi,
    updateSubtitleProvider,
    updateMetadataScrape,
    updateNonBlocking,
    acceptCompliance,
    resetAllData,
    $dispose,
  };
});

export type SettingsStore = ReturnType<typeof useSettingsStore>;
