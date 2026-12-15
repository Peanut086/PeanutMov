<script setup lang="ts">
/**
 * 数据备份与恢复（页面蓝图 §14）
 *
 * 导出：是否包含凭据（勾选需二次确认）；Web 触发下载，Android 走 `exportToFile` + 系统分享。
 * 导入：选择 JSON → `backupService.parseBackup` 校验（含 v5 内容摘要）→ 预览计数 + 与当前库的差异
 * （新增/覆盖/删除按集合）→ 合并/覆盖（覆盖需二次确认）。每次导入前服务侧自动留一份
 * 导入前快照（不含明文凭据，7 天内有效），本页提供「回退到导入前」入口。
 *
 * A4 已知边界的显式提示：按键名脱敏剔不掉源 `ext.initExt` 这类字符串**内部**的 cookie，
 * 导出与导入两处都把处数算出来摆在界面上（`scanExportCredentials` / `scanBackupCredentials`）。
 *
 * 功能扩展-4：WebDAV 云备份
 * - 配置 WebDAV 服务器（坚果云/Nextcloud 等）
 * - 上传备份到云端
 * - 从云端下载并导入备份
 *
 * EXT-05 phase1：定时备份 + 版本保留 + 加密备份
 * - 定时：off/daily/weekly + 整点小时，静默执行；App 未运行时由原生提醒 + 下次启动补执行
 * - 保留：最近 N 份（1-20），`backup_YYYYMMDD_HHmmss.json|.enc`，超出自动清理（本机/云端分别保留）
 * - 加密：AES-256-GCM + PBKDF2，密码不落盘；恢复 `.enc` 备份需重新输入密码
 * - 既有的手动导出 / 导入 / WebDAV 上传逻辑保持原样，新功能只新增区块
 */
import { computed, onMounted, onUnmounted, ref, shallowRef } from 'vue';
import { useRouter } from 'vue-router';

import type {
  BackupDiff,
  BackupFile,
  BackupImportReport,
  BackupMode,
  BackupRecord,
  BackupSettings,
  BackupSnapshotInfo,
} from '@/types';
import type { WebDAVConfig, WebDAVFileEntry } from '@/services/webdavService';
import { formatDateStamp, formatRelativeTime } from '@/shared/time';

import AppHeader from '@/components/layout/AppHeader.vue';
import ToggleSwitch from '@/components/common/ToggleSwitch.vue';
import SegmentedControl from '@/components/common/SegmentedControl.vue';
import LoadingSpinner from '@/components/common/LoadingSpinner.vue';
import BackupScheduleSettings from '@/components/backup/BackupScheduleSettings.vue';
import BackupEncryptionSettings from '@/components/backup/BackupEncryptionSettings.vue';
import { normalizeBackupFile, verifyBackupDigest } from '@/services/backupParse';
import {
  backupService,
  describeEmbeddedCredentials,
  disableBackupEncryption,
  ensureBackupEncryptionKey,
  scanBackupCredentials,
  scanExportCredentials,
  setupBackupEncryption,
  type EmbeddedCredentialReport,
} from '@/services/backupService';
import { describeNextRun, startBackupScheduler } from '@/services/backupScheduler';
import { listBindableRoots } from '@/services/backupRelinkService';
import { WebDAVClient, validateWebDAVConfig } from '@/services/webdavService';
import { appEvents } from '@/services/events';
import { useFavoriteStore } from '@/stores/favoriteStore';
import { useHistoryStore } from '@/stores/historyStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { useSourceStore } from '@/stores/sourceStore';
import { useToast } from '@/composables/useToast';
import { useUiStore } from '@/stores/uiStore';
import { isNative } from '@/shared/platform';
import { AppError, toErrorShape } from '@/shared/errors';
import { settingsService } from '@/services/settingsService';

const sources = useSourceStore();
const favorites = useFavoriteStore();
const history = useHistoryStore();
const settings = useSettingsStore();
const toast = useToast();
const ui = useUiStore();
const router = useRouter();

/**
 * BK-02 批次 E：导入只把本地片库写进暂存表，正式表一条没动。
 * 这个数落在界面上，用户才知道「导入了」不等于「本地数据回来了」，还差授权目录 + 匹配。
 */
const relinkPending = ref(0);

const includeCredentials = ref(false);
const exporting = ref(false);
const importing = ref(false);
const importMode = ref<BackupMode>('merge');
const fileInputRef = ref<HTMLInputElement | null>(null);
const selectedFile = ref<File | null>(null);
/** 只整体替换不深改：深 `ref` 会把待写库的备份包成 reactive 代理，IndexedDB `put` 随即抛 DataCloneError */
const parsed = shallowRef<BackupFile | null>(null);
const parseError = ref<string | null>(null);
const parsing = ref(false);
const lastExportName = ref<string | null>(null);

/** A6③：待导入备份与当前库的差异（随导入方式切换重算） */
const importDiff = ref<BackupDiff | null>(null);
const diffLoading = ref(false);
/** A6④：服务侧自动留的导入前快照 */
const snapshot = ref<BackupSnapshotInfo[]>([]);
const snapshotBusy = ref(false);
/** BK-03 需求 ③：最近一次导入/回退的完整报告，与展开状态 */
const lastReport = ref<{ title: string; report: BackupImportReport } | null>(null);
const reportOpen = ref(true);
/** HI-03 批次 B：合并预览里是否有「本机更新因而不会被覆盖」的进度行，没有就不开这列 */
const diffHasKept = computed(() => (importDiff.value?.rows ?? []).some((row) => (row.kept ?? 0) > 0));

/**
 * A4：本机源里「按键名剔不掉」的凭据形态处数。
 *
 * 按不含凭据的导出口径算，与勾不勾「包含密码与 Token」无关——这条提示讲的是没勾选时**仍然**
 * 会带出去的那部分。算不出来（源表读失败）保持 `null`，界面就不出这句话：宁可不提示，
 * 也不给一个没核对过的数。
 */
const exportCredScan = ref<EmbeddedCredentialReport | null>(null);

/** 待导入备份里的同样处数（纯函数，跟着已解析的备份走） */
const importCredScan = computed((): EmbeddedCredentialReport | null => {
  const backup = parsed.value;
  if (!backup) return null;
  return scanBackupCredentials({ sources: backup.sources, subscriptions: backup.subscriptions ?? [] });
});

async function refreshCredentialScan(): Promise<void> {
  try {
    exportCredScan.value = await scanExportCredentials();
  } catch {
    exportCredScan.value = null;
  }
}

/**
 * 导出侧的提示文案（句子在服务侧 `describeEmbeddedCredentials`，那里才可测）。
 * 勾选「包含密码与 Token」时不出：那行的 `勾选后凭据将以明文写入备份文件` 已经说明整份是明文。
 */
const exportNotice = computed((): string | null => {
  if (includeCredentials.value) return null;
  return describeEmbeddedCredentials(exportCredScan.value);
});

// WebDAV 状态
const webdavConfig = ref<WebDAVConfig>({
  serverUrl: '',
  username: '',
  password: '',
  backupPath: '/PeanutMov/backups',
});
const webdavConnected = ref(false);
const webdavTesting = ref(false);
const webdavSaving = ref(false);
const webdavUploading = ref(false);
const webdavDownloading = ref(false);
const webdavFiles = ref<WebDAVFileEntry[]>([]);
const webdavLoadingFiles = ref(false);
const webdavClient = ref<WebDAVClient | null>(null);
const showWebdavConfig = ref(false);

const modeOptions = [
  { value: 'merge', label: '合并' },
  { value: 'overwrite', label: '覆盖' },
];

// ========== EXT-05：定时 / 版本保留 / 加密 ==========
const backupSettings = computed((): BackupSettings => settings.backup);

/** 每分钟推进一次"下次定时备份"的相对时间（interval 在 onUnmounted 清理） */
const nowTick = ref(Date.now());
const nextRunText = computed(() => describeNextRun(backupSettings.value, nowTick.value));

/** 本机是否缓存了派生密钥（决定定时加密备份能否无人值守） */
const keyReady = ref(false);
/** 受管理备份列表（本机 + 云端） */
const records = ref<BackupRecord[]>([]);
const listLoading = ref(false);
const listError = ref<string | null>(null);
const scheduleBusy = ref(false);
const encryptionBusy = ref(false);
/** 正在执行的备份目标（null = 空闲） */
const backingUp = ref<'local' | 'webdav' | null>(null);
const deletingId = ref<string | null>(null);
const restoringId = ref<string | null>(null);
/** 正在恢复的记录（非空时展示恢复面板） */
const restoreTarget = ref<BackupRecord | null>(null);
const restorePassword = ref('');
const restoreError = ref<string | null>(null);

let tickTimer: ReturnType<typeof setInterval> | null = null;
let unsubscribeSettings: (() => void) | null = null;
let unsubscribeSources: (() => void) | null = null;

const lastBackupText = computed(() => {
  const at = backupSettings.value.lastBackupAt;
  if (typeof at !== 'number' || at <= 0) return '从未备份';
  return `${formatRelativeTime(at, nowTick.value)}（${formatBackupTime(at)}）`;
});

const previewCounts = computed(() => {
  const b = parsed.value;
  if (!b) return null;
  return {
    sources: b.sources.length,
    favorites: b.favorites.length,
    history: b.history.length,
    downloads: b.downloads.length,
    lives: b.lives.length,
    epgSources: b.epgSources.length,
    channelPrefs: b.channelPrefs.length,
    reminders: b.reminders.length,
    subscriptions: b.subscriptions.length,
    settings: b.settings !== null,
    /** v5 起才有内容摘要；旧备份显示"无摘要"，用户至少知道它自检不了完整性 */
    digested: typeof b.digest === 'string' && b.digest.length > 0,
    schemaVersion: b.schemaVersion,
    exportedAt: b.exportedAt,
  };
});

/** 导入/恢复结果文案（BK-03 需求 ③）：顺带把完整报告留在页面上——toast 会自己消失，失败段不能只响一声 */
function showReport(report: BackupImportReport, prefix: string): string {
  lastReport.value = { title: prefix, report };
  const live = [
    report.lives > 0 ? `直播源${report.lives}` : '',
    report.epgSources > 0 ? `EPG源${report.epgSources}` : '',
    report.channelPrefs > 0 ? `频道分组${report.channelPrefs}` : '',
    report.reminders > 0 ? `提醒${report.reminders}` : '',
    report.kvEntries > 0 ? `导入记录与点赞${report.kvEntries}` : '',
    report.skipMarks > 0 ? `片头片尾标记${report.skipMarks}` : '',
    report.subscriptions > 0 ? `订阅${report.subscriptions}` : '',
  ].filter(Boolean);
  return (
    `${prefix} 源${report.sources}/收藏${report.favorites}/历史${report.history}` +
    (live.length > 0 ? `/${live.join('/')}` : '') +
    (report.settingsRestored ? '（含设置）' : '') +
    // HI-03 批次 B：合并模式是「新者胜」，不说清被保留的行，用户无法区分
    // 「只进来 3 条」与「本机 200 条进度被旧备份盖掉了」
    (report.keptNewerRows > 0 ? `（本机更新的${report.keptNewerRows}条进度未覆盖）` : '') +
    (report.snapshotTaken ? '（已留导入前快照）' : '')
  );
}

async function onToggleCredentials(next: boolean): Promise<void> {
  if (!next) {
    includeCredentials.value = false;
    return;
  }
  const ok = await ui.confirm({
    title: '包含密码与 Token？',
    message: '勾选后凭据会以明文写入备份文件，请妥善保管，不要上传到公共位置。',
    confirmText: '仍然包含',
    danger: true,
  });
  includeCredentials.value = ok;
}

async function exportBackup(): Promise<void> {
  if (exporting.value) return;
  exporting.value = true;
  const fileName = `peanutmov-backup-${formatDateStamp()}.json`;
  try {
    if (isNative()) {
      // Android：写入 App 数据目录后调起系统分享（API-13 exportToFile）
      const result = await backupService.exportToFile({
        includeCredentials: includeCredentials.value,
        fileName,
      });
      lastExportName.value = result.fileName;
      toast.success(`已导出 ${result.fileName}`);
    } else {
      const blob = await backupService.exportData({ includeCredentials: includeCredentials.value });
      if (blob.size === 0) throw new AppError('E_INVALID_STATE', '备份内容为空，未生成文件');
      const ok = triggerDownload(blob, fileName);
      lastExportName.value = ok ? fileName : lastExportName.value;
      if (ok) toast.success(`已导出 ${fileName}（${formatBytes(blob.size)}）`);
      else toast.error('浏览器阻止了文件下载，请允许本站下载后重试');
    }
  } catch (e) {
    // 导出失败（DB 读取 / 序列化 / 下载被拒）必须可见，不能静默吞掉
    toast.error(`导出失败：${toErrorShape(e, 'E_DB').message}`);
  } finally {
    exporting.value = false;
  }
}

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * 触发真实文件下载（Web）。
 *
 * 要点（`/settings/backup` E2E 曾报「下载目录无 JSON」的排查结论）：
 * - Blob MIME 必须是 `application/json`（导出服务已保证），此处再兜底一次；
 * - `<a download>` 必须挂到文档里才会被浏览器接管，`display:none` 只是让它不可见；
 * - **不能立刻 `revokeObjectURL`**：下载是异步读取 Blob 的，过早回收可能得到空文件/中断，
 *   这里延后到 60s，且期间不移除节点；
 * - 返回是否真的触发了点击，失败时由调用方明确提示（不伪造成功）。
 *
 * 注：headless Chrome 落盘还取决于 CDP `Browser.setDownloadBehavior` 的 `browserContextId`
 * 作用域，与本函数无关（详见自测记录 BUG-05）。
 */
function triggerDownload(blob: Blob, fileName: string): boolean {
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return false;
  const payload =
    blob.type === 'application/json' ? blob : new Blob([blob], { type: 'application/json;charset=utf-8' });
  const href = URL.createObjectURL(payload);

  const a = document.createElement('a');
  a.href = href;
  a.download = fileName;
  a.rel = 'noopener';
  a.style.display = 'none';
  try {
    document.body.appendChild(a);
    a.click();
  } catch {
    if (a.parentNode) a.parentNode.removeChild(a);
    URL.revokeObjectURL(href);
    return false;
  }
  // 留在 DOM 中直到下载被浏览器接管（headless/慢磁盘下立刻移除会丢下载）
  setTimeout(() => {
    if (a.parentNode) a.parentNode.removeChild(a);
    URL.revokeObjectURL(href);
  }, 60_000);
  return true;
}

function openFilePicker(): void {
  fileInputRef.value?.click();
}

async function onFileChange(ev: Event): Promise<void> {
  const input = ev.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;

  parseError.value = null;
  parsed.value = null;
  importDiff.value = null;
  selectedFile.value = file;
  parsing.value = true;
  try {
    if (!/\.json$/i.test(file.name)) {
      parseError.value = '备份文件格式不支持（仅支持 .json）';
      return;
    }
    // backupService.parseBackup 负责空文件/非 JSON/不支持的 schemaVersion/内容摘要不符
    parsed.value = await backupService.parseBackup(file);
    await refreshDiff();
  } catch (e) {
    parseError.value = toErrorShape(e, 'E_PARSE').message;
  } finally {
    parsing.value = false;
  }
}

/** 算一次「这份备份落到当前库上会变成什么」；失败只影响预览，不挡导入按钮 */
async function refreshDiff(): Promise<void> {
  if (!parsed.value) {
    importDiff.value = null;
    return;
  }
  diffLoading.value = true;
  try {
    importDiff.value = await backupService.previewImport(parsed.value, importMode.value);
  } catch {
    // 差异预览是附加信息：算不出来（旧库缺表等）不该挡在导入前面
    importDiff.value = null;
  } finally {
    diffLoading.value = false;
  }
}

async function onImportModeChange(next: unknown): Promise<void> {
  importMode.value = next === 'overwrite' ? 'overwrite' : 'merge';
  await refreshDiff();
}

async function startImport(): Promise<void> {
  if (!parsed.value) return;
  if (importMode.value === 'overwrite') {
    const diff = importDiff.value;
    const message = diff
      ? `将删除现有的 ${diff.removed} 条不在备份里的数据（源、收藏、历史、订阅、直播域、标记），再写入新增 ${diff.added} / 覆盖 ${diff.overwritten} 条。导入前会自动留一份快照，7 天内可回退。`
      : `将删除现有的 ${sources.sources.length} 个源、${favorites.items.length} 条收藏、${history.items.length} 条历史，然后导入备份内容。`;
    const ok = await ui.confirm({
      title: '覆盖现有数据？',
      message,
      confirmText: '覆盖导入',
      danger: true,
    });
    if (!ok) return;
  }
  importing.value = true;
  try {
    const report = await backupService.importData(parsed.value, importMode.value, {
      snapshotReason: '手动导入备份',
    });
    // 导入后刷新相关 Store（sourceStore/historyStore/favoriteStore 也订阅了事件，这里显式刷新保证 UI 立刻反映）
    await Promise.all([sources.load(), favorites.load(), history.load()]);
    toast.success(showReport(report, '已导入'));
    noteRelinkPending(report);
    parsed.value = null;
    selectedFile.value = null;
    importDiff.value = null;
    await loadSnapshot();
  } catch (e) {
    toast.error(`导入失败，未导入任何数据：${toErrorShape(e, 'E_DB').message}`);
  } finally {
    importing.value = false;
  }
}

/** 读取导入前快照（BK-03 批次 D：双槽滚动，新→旧最多两份；无快照/已过期为空数组） */
async function loadSnapshot(): Promise<void> {
  try {
    snapshot.value = await backupService.getPreImportSnapshot();
  } catch {
    snapshot.value = [];
  }
}

async function rollbackSnapshot(slot: number): Promise<void> {
  const row = snapshot.value.find((item) => item.slot === slot);
  if (!row || snapshotBusy.value) return;
  const ok = await ui.confirm({
    title: '回退到导入前？',
    message:
      `把库恢复成 ${formatBackupTime(row.createdAt)}（${row.reason}）之前的状态，当前数据会被覆盖。` +
      (row.encrypted
        ? '这份快照已随备份加密一起加密，需要用同一把密钥（即当前备份密码配置）才能解开。'
        : '快照不含密码与 Token，源凭据需重新填写。') +
      // 决策 D7：回退走的是覆盖导入，本地片库域不在备份正式表里，说清它不会跟着回滚
      '回退只还原源/收藏/历史/进度等正式表，本地片库域不受影响——重关联写回的结果要用迁移与重关联向导撤销。',
    confirmText: '回退',
    danger: true,
  });
  if (!ok) return;
  snapshotBusy.value = true;
  try {
    const report = await backupService.restorePreImportSnapshot(slot);
    await Promise.all([sources.load(), favorites.load(), history.load()]);
    toast.success(showReport(report, '已回退到导入前'));
    await loadSnapshot();
  } catch (e) {
    toast.error(`回退失败：${toErrorShape(e, 'E_DB').message}`);
  } finally {
    snapshotBusy.value = false;
  }
}

async function discardSnapshot(): Promise<void> {
  if (snapshotBusy.value) return;
  snapshotBusy.value = true;
  try {
    await backupService.discardPreImportSnapshot();
    snapshot.value = [];
    toast.info('已丢弃导入前快照');
  } finally {
    snapshotBusy.value = false;
  }
}

// ========== WebDAV 云备份 ==========

/** 加载保存的 WebDAV 配置 */
async function loadWebDAVConfig(): Promise<void> {
  try {
    const settings = await settingsService.get();
    const webdav = settings.webdav;
    if (webdav?.serverUrl && webdav?.username) {
      webdavConfig.value = {
        serverUrl: webdav.serverUrl,
        username: webdav.username,
        password: webdav.password || '',
        backupPath: webdav.backupPath || '/PeanutMov/backups',
      };
      // 自动测试连接
      await testWebDAVConnection();
    }
  } catch {
    // 配置读取失败不影响本地备份功能
  }
}

/** 保存 WebDAV 配置 */
async function saveWebDAVConfig(): Promise<void> {
  if (webdavSaving.value) return;
  webdavSaving.value = true;
  try {
    await settingsService.update({
      webdav: {
        serverUrl: webdavConfig.value.serverUrl,
        username: webdavConfig.value.username,
        password: webdavConfig.value.password,
        backupPath: webdavConfig.value.backupPath,
      },
    });
    toast.success('WebDAV 配置已保存');
  } catch (e) {
    toast.error(`保存失败：${toErrorShape(e).message}`);
  } finally {
    webdavSaving.value = false;
  }
}

/** 测试 WebDAV 连接 */
async function testWebDAVConnection(): Promise<void> {
  if (webdavTesting.value) return;
  webdavTesting.value = true;
  try {
    const result = await validateWebDAVConfig(webdavConfig.value);
    if (result.valid) {
      webdavConnected.value = true;
      webdavClient.value = new WebDAVClient(webdavConfig.value);
      toast.success('WebDAV 连接成功');
    } else {
      webdavConnected.value = false;
      webdavClient.value = null;
      toast.error(result.error || '连接失败');
    }
  } catch (e) {
    webdavConnected.value = false;
    toast.error(`连接失败：${toErrorShape(e).message}`);
  } finally {
    webdavTesting.value = false;
  }
}

/** 上传备份到 WebDAV */
async function uploadToWebDAV(): Promise<void> {
  if (webdavUploading.value || !webdavClient.value) return;
  webdavUploading.value = true;
  try {
    // 确保远程目录存在
    await webdavClient.value.ensureDirectory(webdavConfig.value.backupPath);

    // 生成备份内容
    const blob = await backupService.exportData({ includeCredentials: includeCredentials.value });
    const fileName = `peanutmov-backup-${formatDateStamp()}.json`;
    const remotePath = `${webdavConfig.value.backupPath}/${fileName}`;

    // 上传
    await webdavClient.value.uploadFile(remotePath, blob, 'application/json');
    toast.success(`已上传到云端：${fileName}`);

    // 刷新文件列表
    await loadWebDAVFiles();
  } catch (e) {
    toast.error(`上传失败：${toErrorShape(e).message}`);
  } finally {
    webdavUploading.value = false;
  }
}

/** 加载 WebDAV 备份文件列表 */
async function loadWebDAVFiles(): Promise<void> {
  if (webdavLoadingFiles.value || !webdavClient.value) return;
  webdavLoadingFiles.value = true;
  try {
    const files = await webdavClient.value.listDirectory();
    webdavFiles.value = files
      .filter((f) => !f.isDirectory && f.name.endsWith('.json'))
      .sort((a, b) => b.lastModified - a.lastModified);
  } catch (e) {
    toast.error(`加载文件列表失败：${toErrorShape(e).message}`);
  } finally {
    webdavLoadingFiles.value = false;
  }
}

/** 从 WebDAV 下载并导入备份 */
async function downloadFromWebDAV(file: WebDAVFileEntry): Promise<void> {
  if (webdavDownloading.value || !webdavClient.value) return;

  const ok = await ui.confirm({
    title: '从云端导入？',
    message: `将下载 "${file.name}" 并按当前导入方式（${importMode.value === 'overwrite' ? '覆盖' : '合并'}）导入数据。`,
    confirmText: '下载并导入',
  });
  if (!ok) return;

  webdavDownloading.value = true;
  try {
    const blob = await webdavClient.value.downloadFile(`${webdavConfig.value.backupPath}/${file.name}`);
    const text = await blob.text();
    const raw = JSON.parse(text);
    // 云端文件是"最可能被改动/传坏"的一条路径，落库前先按摘要校验（A6②）
    await verifyBackupDigest(raw, 'webdav-file');
    const backupFile = normalizeBackupFile(raw);

    // 复用导入逻辑
    const report = await backupService.importData(backupFile, importMode.value, {
      snapshotReason: '云端导入备份',
    });
    await Promise.all([sources.load(), favorites.load(), history.load()]);
    toast.success(showReport(report, '已导入'));
    noteRelinkPending(report);
    await loadSnapshot();
  } catch (e) {
    toast.error(`下载失败：${toErrorShape(e).message}`);
  } finally {
    webdavDownloading.value = false;
  }
}

/** 删除云端备份文件 */
async function deleteWebDAVFile(file: WebDAVFileEntry): Promise<void> {
  if (!webdavClient.value) return;

  const ok = await ui.confirm({
    title: '删除云端备份？',
    message: `将永久删除 "${file.name}"，此操作不可恢复。`,
    confirmText: '删除',
    danger: true,
  });
  if (!ok) return;

  try {
    await webdavClient.value.deleteFile(`${webdavConfig.value.backupPath}/${file.name}`);
    toast.success('已删除');
    await loadWebDAVFiles();
  } catch (e) {
    toast.error(`删除失败：${toErrorShape(e).message}`);
  }
}

function formatWebDAVFileSize(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function formatWebDAVFileDate(timestamp: number): string {
  if (!timestamp) return '未知';
  return new Date(timestamp).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

// ========== EXT-05：定时备份 / 版本保留 / 加密 ==========

function formatBackupTime(timestamp: number): string {
  if (!timestamp) return '未知时间';
  return new Date(timestamp).toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/** 加载受管理备份列表（空列表属正常态，由模板展示空状态） */
async function loadManagedBackups(): Promise<void> {
  listLoading.value = true;
  listError.value = null;
  try {
    records.value = await backupService.listBackups();
  } catch (e) {
    listError.value = toErrorShape(e, 'E_DB').message;
  } finally {
    listLoading.value = false;
  }
}

/** 探测本机派生密钥是否存在（读失败按"未就绪"处理，不阻断页面） */
async function refreshKeyReady(): Promise<void> {
  try {
    keyReady.value = (await ensureBackupEncryptionKey()) !== null;
  } catch {
    keyReady.value = false;
  }
}

/** BK-02 批次 E：全量本地索引是显式开关（决策 U2），默认只带「被用户数据引用到的文件」 */
const localFullIndex = computed(() => settings.backup.localFullIndexEnabled);

async function onToggleLocalFullIndex(next: boolean): Promise<void> {
  if (!settings.ready) await settings.load();
  await settings.updateBackup({ localFullIndexEnabled: next });
  toast.success(next ? '下次备份会带上全量本地文件索引' : '下次备份只带被引用的本地文件');
}

/**
 * BK-03 批次 B（决策 D3）：备份时整根排除本地目录。
 *
 * 清单来自 `listBindableRoots()`（本机已授权的根 + 条目数）。选择只存本机——`excludedRootIds`
 * 装的是根 uri 的哈希，导出侧一律清空，所以换机后这里会是空的，需要重新勾选（界面上写清楚）。
 */
const localRoots = ref<Array<{ id: string; displayName: string; entryCount: number }>>([]);
const excludeBusy = ref(false);

async function loadLocalRoots(): Promise<void> {
  try {
    localRoots.value = await listBindableRoots();
  } catch {
    // 读不到根清单只意味着这一栏不出现，不该连带影响备份页其余功能
    localRoots.value = [];
  }
}

const excludedRootIds = computed<string[]>(() => settings.backup.excludedRootIds ?? []);
const excludedCount = computed(() => excludedRootIds.value.length);

function isRootExcluded(rootId: string): boolean {
  return excludedRootIds.value.includes(rootId);
}

async function onToggleExcludedRoot(rootId: string): Promise<void> {
  if (excludeBusy.value) return;
  excludeBusy.value = true;
  try {
    if (!settings.ready) await settings.load();
    const root = localRoots.value.find((item) => item.id === rootId);
    const next = isRootExcluded(rootId)
      ? excludedRootIds.value.filter((id) => id !== rootId)
      : [...excludedRootIds.value, rootId];
    await settings.updateBackup({ excludedRootIds: next });
    toast.success(
      root && isRootExcluded(rootId)
        ? `下次备份不再包含「${root.displayName}」及其用户数据`
        : isRootExcluded(rootId)
          ? '下次备份不再包含该目录及其用户数据'
          : '该目录已重新纳入备份',
    );
  } catch (e) {
    toast.error(`保存排除目录失败：${toErrorShape(e).message}`);
  } finally {
    excludeBusy.value = false;
  }
}

/** 导入只写暂存表，正式表要等迁移向导里的授权 + 匹配 + 写回 */
function noteRelinkPending(report: BackupImportReport): void {
  relinkPending.value = report.relinkItems;
}

function openMigration(): void {
  void router.push('/settings/migration');
}

/** 定时设置变更：落盘 → 重排原生提醒 → 刷新"下次备份"文案 */
async function onScheduleChange(patch: Partial<BackupSettings>): Promise<void> {
  if (scheduleBusy.value) return;
  scheduleBusy.value = true;
  try {
    // 局部更新基于"当前完整备份设置"合并，未加载时先补齐，避免把默认值写回去
    if (!settings.ready) await settings.load();
    await settings.updateBackup(patch);
    nowTick.value = Date.now();
    // startBackupScheduler 幂等；设置变化后由调度器重算原生提醒时间
    await startBackupScheduler();
    toast.success('定时备份设置已保存');
  } catch (e) {
    toast.error(`保存定时设置失败：${toErrorShape(e).message}`);
  } finally {
    scheduleBusy.value = false;
  }
}

async function onEncryptionEnable(password: string): Promise<void> {
  if (encryptionBusy.value) return;
  encryptionBusy.value = true;
  try {
    await setupBackupEncryption(password);
    keyReady.value = true;
    toast.success('已启用加密备份，之后生成的备份为 .enc 文件');
  } catch (e) {
    toast.error(`启用加密失败：${toErrorShape(e).message}`);
  } finally {
    encryptionBusy.value = false;
  }
}

async function onEncryptionChange(password: string): Promise<void> {
  if (encryptionBusy.value) return;
  encryptionBusy.value = true;
  try {
    await setupBackupEncryption(password);
    keyReady.value = true;
    toast.success('加密密码已更新，旧 .enc 备份仍需原密码恢复');
  } catch (e) {
    toast.error(`修改密码失败：${toErrorShape(e).message}`);
  } finally {
    encryptionBusy.value = false;
  }
}

async function onEncryptionDisable(): Promise<void> {
  if (encryptionBusy.value) return;
  const ok = await ui.confirm({
    title: '关闭加密备份？',
    message: '关闭后新备份为未加密 JSON；已生成的 .enc 备份仍可用原密码恢复。',
    confirmText: '关闭加密',
    danger: true,
  });
  if (!ok) return;
  encryptionBusy.value = true;
  try {
    await disableBackupEncryption();
    keyReady.value = false;
    toast.success('已关闭加密备份');
  } catch (e) {
    toast.error(`关闭加密失败：${toErrorShape(e).message}`);
  } finally {
    encryptionBusy.value = false;
  }
}

/** 立即执行一次受管理备份（本机 / 云端），失败只提示不阻断页面 */
async function runManagedBackup(target: 'local' | 'webdav'): Promise<void> {
  if (backingUp.value) return;
  if (target === 'webdav' && !webdavConnected.value) {
    toast.error('请先连接 WebDAV 云盘');
    return;
  }
  backingUp.value = target;
  try {
    const result = await backupService.runBackup({
      source: 'manual',
      includeCredentials: includeCredentials.value,
      local: target === 'local',
      webdav: target === 'webdav',
    });
    const prunedText = result.pruned.length > 0 ? `，已清理 ${result.pruned.length} 个旧版本` : '';
    toast.success(`备份完成（${result.encrypted ? '已加密' : '未加密'}）${prunedText}`);
    await loadManagedBackups();
  } catch (e) {
    toast.error(`备份失败：${toErrorShape(e).message}`);
  } finally {
    backingUp.value = null;
  }
}

function startRestore(record: BackupRecord): void {
  restoreError.value = null;
  restorePassword.value = '';
  restoreTarget.value = record;
}

function cancelRestore(): void {
  restoreTarget.value = null;
  restorePassword.value = '';
  restoreError.value = null;
}

async function confirmRestore(): Promise<void> {
  const record = restoreTarget.value;
  if (!record || restoringId.value) return;
  const mode = importMode.value;
  if (mode === 'overwrite') {
    const ok = await ui.confirm({
      title: '覆盖现有数据？',
      message: '覆盖模式会先删除现有源、收藏与历史，再导入该备份内容。',
      confirmText: '覆盖恢复',
      danger: true,
    });
    if (!ok) return;
  }
  restoringId.value = record.id;
  restoreError.value = null;
  try {
    const report = await backupService.restoreBackup(record.id, {
      password: record.encrypted ? restorePassword.value.trim() : undefined,
      mode,
    });
    await Promise.all([sources.load(), favorites.load(), history.load()]);
    toast.success(showReport(report, `已从 ${record.fileName} 恢复`));
    noteRelinkPending(report);
    cancelRestore();
  } catch (e) {
    // 加密备份密码错误等失败原因留在面板内明确提示，不清空上下文
    const message = toErrorShape(e).message;
    restoreError.value = message;
    toast.error(`恢复失败：${message}`);
  } finally {
    restoringId.value = null;
  }
}

async function onDeleteBackup(record: BackupRecord): Promise<void> {
  if (deletingId.value) return;
  const ok = await ui.confirm({
    title: '删除备份？',
    message: `将永久删除 ${record.fileName}（${record.location === 'webdav' ? '云端' : '本机'}），此操作不可恢复。`,
    confirmText: '删除',
    danger: true,
  });
  if (!ok) return;
  deletingId.value = record.id;
  try {
    await backupService.deleteBackup(record.id);
    toast.success('已删除备份');
    await loadManagedBackups();
  } catch (e) {
    toast.error(`删除失败：${toErrorShape(e).message}`);
  } finally {
    deletingId.value = null;
  }
}

onMounted(() => {
  void loadWebDAVConfig();
  // 直接进入备份页（刷新/深链）时设置可能尚未加载，这里补齐
  void settings.load();
  void loadManagedBackups();
  void loadLocalRoots();
  void refreshKeyReady();
  void loadSnapshot();
  // App 未运行期间的漏跑在启动/回到前台时补执行；失败不影响页面
  void startBackupScheduler().catch(() => undefined);
  tickTimer = setInterval(() => {
    nowTick.value = Date.now();
  }, 60_000);
  // 定时备份 / 改设置后同步刷新列表与密钥状态
  unsubscribeSettings = appEvents.on('settings:changed', () => {
    void refreshKeyReady();
    void loadManagedBackups();
  });
  // A4：增删改源（含订阅刷新与备份导入）都会改变内嵌凭据的处数
  unsubscribeSources = appEvents.on('sources:changed', () => {
    void refreshCredentialScan();
  });
  void refreshCredentialScan();
});

onUnmounted(() => {
  // 只清理本页面的定时器与订阅；调度器是 App 级单例（由 settingsStore 启动），
  // 在此停止会漏掉后台定时备份，因此不调用 stopBackupScheduler。
  if (tickTimer !== null) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
  unsubscribeSettings?.();
  unsubscribeSettings = null;
  unsubscribeSources?.();
  unsubscribeSources = null;
});

</script>

<template>
  <main class="backup-page" data-route="backup">
    <AppHeader title="数据备份与恢复" back />

    <div class="backup-body">
      <section class="backup-section">
        <h2 class="backup-section__title">导出</h2>
        <p class="backup-section__desc">
          将源配置、收藏、历史、设置与下载任务元数据导出为 JSON 文件（不含视频文件）。
        </p>

        <div class="backup-toggle">
          <div class="backup-toggle__texts">
            <span class="backup-toggle__label">包含密码与 Token</span>
            <span class="backup-toggle__warn">勾选后凭据将以明文写入备份文件</span>
          </div>
          <ToggleSwitch
            :model-value="includeCredentials"
            label="包含密码与 Token"
            @update:model-value="onToggleCredentials"
          />
        </div>

        <!--
          BK-02 决策 U2：本地片库默认只带「被用户数据引用到的文件」+ 根清单。
          全量索引的唯一用途是让报告能把「没索引到」和「索引到但文件没了」分开念，
          代价是 20 万条过一遍非流式 `JSON.stringify`，所以做成显式开关而不是默认。
        -->
        <div class="backup-toggle">
          <div class="backup-toggle__texts">
            <span class="backup-toggle__label">带全量本地文件索引</span>
            <span class="backup-toggle__warn">只影响报告能不能列出没被引用的文件；有上限，超出会如实标「已截断」</span>
          </div>
          <ToggleSwitch
            :model-value="localFullIndex"
            label="带全量本地文件索引"
            @update:model-value="onToggleLocalFullIndex"
          />
        </div>

        <!--
          BK-03 决策 D3/D4/D5：整根排除。选择只存本机（根 id 是 uri 的哈希，属 BK-02 决策 U1
          禁止出门的身份面），备份文件里只留名称与条数的痕迹，好让用户分清「我排的」和「漏了」。
        -->
        <div v-if="localRoots.length" class="backup-exclude">
          <div class="backup-toggle__texts">
            <span class="backup-toggle__label">
              备份时排除指定目录<template v-if="excludedCount">（已排除 {{ excludedCount }} 个）</template>
            </span>
            <span class="backup-toggle__warn">
              排掉的目录连同其进度、确认、封面、元数据一起不出备份；该选择只留在本机，换机后需重新勾选
            </span>
          </div>
          <label v-for="root in localRoots" :key="root.id" class="backup-exclude__item">
            <input
              type="checkbox"
              :checked="isRootExcluded(root.id)"
              :disabled="excludeBusy"
              @change="onToggleExcludedRoot(root.id)"
            />
            <span class="backup-exclude__name">{{ root.displayName }}</span>
            <span class="backup-exclude__count">{{ root.entryCount }} 条</span>
          </label>
        </div>

        <!--
          A4 已知边界：`redactSource` 按**键名**剔除，够不到 `ext.initExt` 这类 JSON 字符串内部的
          `"cookie":"…"`（真机 12-02 一份备份命中 8 处）。这段串要原样下发给爬虫，清洗风险更大，
          所以把处数说清楚，而不是留一句「不含凭据」让人以为干净了。
        -->
        <p v-if="exportNotice" class="backup-notice" role="note">{{ exportNotice }}</p>

        <button class="btn btn--primary btn--lg" type="button" :disabled="exporting" @click="exportBackup">
          <LoadingSpinner v-if="exporting" :size="16" />
          {{ exporting ? '正在导出…' : '导出备份文件' }}
        </button>
        <p v-if="lastExportName" class="backup-hint">已导出：{{ lastExportName }}</p>
      </section>

      <section class="backup-section">
        <h2 class="backup-section__title">导入</h2>

        <button class="backup-dropzone" type="button" :disabled="parsing" @click="openFilePicker">
          <LoadingSpinner v-if="parsing" :size="20" />
          <template v-else>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M6 3.6h8l4 4v12.8H6z" />
              <path d="M14 3.6v4h4" />
              <path d="M12 16v-5M9.5 13.5 12 11l2.5 2.5" />
            </svg>
            <span>选择备份 JSON 文件</span>
            <span class="backup-dropzone__hint">仅支持本 App 导出的备份文件</span>
          </template>
        </button>
        <input
          ref="fileInputRef"
          class="backup-file-input"
          type="file"
          accept=".json,application/json"
          @change="onFileChange"
        />

        <p v-if="selectedFile" class="backup-hint">已选择：{{ selectedFile.name }}</p>
        <p v-if="parseError" class="backup-error" role="alert">{{ parseError }}</p>

        <div v-if="previewCounts" class="backup-preview">
          <p class="backup-preview__line">
            源 {{ previewCounts.sources }} · 收藏 {{ previewCounts.favorites }} · 历史
            {{ previewCounts.history }} · 下载 {{ previewCounts.downloads }}
          </p>
          <p
            v-if="previewCounts.lives + previewCounts.epgSources + previewCounts.channelPrefs + previewCounts.reminders > 0"
            class="backup-preview__line"
          >
            直播源 {{ previewCounts.lives }} · EPG 源 {{ previewCounts.epgSources }} · 频道分组
            {{ previewCounts.channelPrefs }} · 节目提醒 {{ previewCounts.reminders }}
          </p>
          <p v-else class="backup-preview__sub">该备份不含直播域数据（旧版本导出）</p>
          <p class="backup-preview__line">
            订阅 {{ previewCounts.subscriptions }} · 内容摘要
            {{ previewCounts.digested ? '已附带' : '未附带（旧版本导出）' }}
          </p>
          <p v-if="importCredScan && importCredScan.spans > 0" class="backup-preview__warn">
            内嵌凭据 {{ importCredScan.spans }} 处（{{ importCredScan.names.join('、') }} 的源配置字符串里）：
            这类 cookie 不会被脱敏剔除，导入后原样生效。
          </p>
          <p class="backup-preview__sub">
            schemaVersion {{ previewCounts.schemaVersion }} ·
            导出于 {{ previewCounts.exportedAt ? new Date(previewCounts.exportedAt).toLocaleString('zh-CN') : '未知时间' }}
          </p>
        </div>

        <div v-if="parsed" class="backup-diff">
          <div class="backup-diff__head">
            <span class="backup-diff__title">与当前库的差异</span>
            <LoadingSpinner v-if="diffLoading" :size="14" />
            <span v-else-if="importDiff && !importDiff.empty" class="backup-diff__sum">
              新增 {{ importDiff.added }} · 覆盖 {{ importDiff.overwritten }} · 删除 {{ importDiff.removed }}
            </span>
          </div>
          <p v-if="diffLoading" class="backup-diff__hint">正在比对…</p>
          <p v-else-if="!importDiff" class="backup-diff__hint">暂时算不出差异，不影响导入。</p>
          <p v-else-if="importDiff.empty" class="backup-diff__hint">
            {{ importMode === 'overwrite' ? '当前库与备份内容完全一致。' : '备份里的数据当前库全都有，合并不会改变任何记录。' }}
          </p>
          <table v-else class="backup-diff__table">
            <thead>
              <tr>
                <th scope="col">类别</th>
                <th scope="col">新增</th>
                <th scope="col">覆盖</th>
                <!-- 合并模式的「本机更新未覆盖」只在真有值时占列，否则整列破折号是噪音 -->
                <th v-if="diffHasKept" scope="col">本机保留</th>
                <th v-if="importMode === 'overwrite'" scope="col">删除</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in importDiff.rows" :key="row.label">
                <td>{{ row.label }}</td>
                <td>{{ row.added || '—' }}</td>
                <td>{{ row.overwritten || '—' }}</td>
                <td v-if="diffHasKept">{{ row.kept || '—' }}</td>
                <td v-if="importMode === 'overwrite'">{{ row.removed || '—' }}</td>
              </tr>
            </tbody>
          </table>
          <!-- BK-02：这一行说的是「暂存表里会有多少行」，不是「恢复了一部片库」，措辞要与向导一致 -->
          <p v-if="importDiff?.localLibrary" class="backup-preview__sub">
            本地片库 {{ importDiff.localLibrary.roots }} 个目录 /
            {{ importDiff.localLibrary.files }} 条文件 /
            {{ importDiff.localLibrary.progress }} 条逐版本进度（{{
              importDiff.localLibrary.scope === 'full' ? '全量索引' : '仅被引用的文件'
            }}{{ importDiff.localLibrary.truncated ? ' · 已截断' : '' }}），导入后需授权目录才能接回
          </p>
          <!-- BK-03 决策 D5：留痕要说得出「这几个目录是导出时主动排的」，否则空列表会被读成丢了数据 -->
          <p v-if="importDiff?.localLibrary?.excluded" class="backup-preview__sub">
            其中 {{ importDiff.localLibrary.excluded }} 个目录在导出时被排除，其用户数据不在这份备份里
          </p>
          <!-- BK-03 需求 ③：确认之前就得说清「恢复了也不在这台机器上生效」的量级 -->
          <p v-if="importDiff?.signpost.count" class="backup-preview__sub">
            {{ importDiff.signpost.detail }}
          </p>
        </div>

        <div class="backup-mode">
          <span class="backup-mode__label">导入方式</span>
          <SegmentedControl
            :model-value="importMode"
            :options="modeOptions"
            label="导入方式"
            @update:model-value="onImportModeChange"
          />
        </div>

        <button
          class="btn btn--primary btn--lg"
          type="button"
          :disabled="!parsed || importing"
          @click="startImport"
        >
          <LoadingSpinner v-if="importing" :size="16" />
          {{ importing ? '正在导入…' : '开始导入' }}
        </button>

        <!-- BK-02 批次 E：本地片库到这里只进了暂存表，不给入口就是把「还差一步」藏起来 -->
        <div v-if="relinkPending > 0" class="backup-relink" role="note">
          <span class="backup-relink__text">
            其中 {{ relinkPending }} 条本地片库记录还在等重关联——授权这台设备上的目录并匹配后，
            续播位置与整理结果才会真正落回片库。
          </span>
          <button class="btn btn--primary btn--sm" type="button" @click="openMigration">
            打开迁移与重关联
          </button>
        </div>

        <!-- BK-03 需求 ③：toast 会自己消失，恢复报告要留在这儿，尤其要留失败的那几段 -->
        <div v-if="lastReport" class="backup-report" role="status">
          <div class="backup-report__head">
            <span class="backup-report__title">{{ lastReport.title }}</span>
            <button
              class="btn btn--ghost btn--sm"
              type="button"
              :aria-expanded="reportOpen ? 'true' : 'false'"
              @click="reportOpen = !reportOpen"
            >
              {{ reportOpen ? '收起明细' : '展开明细' }}
            </button>
          </div>
          <p v-if="lastReport.report.signpost.count > 0" class="backup-report__signpost">
            {{ lastReport.report.signpost.detail }}
          </p>
          <p v-if="lastReport.report.droppedRows > 0" class="backup-report__dropped">
            {{ lastReport.report.droppedRows }} 行因结构不符或键不在白名单而未写入
          </p>
          <ul v-if="reportOpen" class="backup-report__steps">
            <li
              v-for="step in lastReport.report.steps"
              :key="step.key"
              class="backup-report__step"
              :class="step.ok ? 'backup-report__step--ok' : 'backup-report__step--fail'"
            >
              <span class="backup-report__step-label">{{ step.label }}</span>
              <span class="backup-report__step-count">{{
                step.count === null ? '—' : step.count
              }}</span>
              <span class="backup-report__step-detail">{{ step.detail ?? '—' }}</span>
            </li>
          </ul>
        </div>

        <!-- BK-03 批次 D（决策 D7）：双槽滚动，最新一份在前；两份都写「回退不回滚本地片库域」 -->
        <div v-if="snapshot.length" class="backup-snapshot">
          <div
            v-for="row in snapshot"
            :key="row.slot"
            class="backup-snapshot__row"
          >
            <div class="backup-snapshot__texts">
              <span class="backup-snapshot__label">
                导入前快照{{ row.slot === 0 ? '' : '（更早一份）' }} · {{ row.reason }}
              </span>
              <span class="backup-snapshot__hint">
                {{ formatBackupTime(row.createdAt) }} · {{ formatBytes(row.size) }}
                {{ row.encrypted ? ' · 已随备份加密' : ' · 不含凭据' }} · 7 天后自动清理
              </span>
            </div>
            <div class="backup-snapshot__actions">
              <button
                class="btn btn--secondary btn--sm"
                type="button"
                :disabled="snapshotBusy"
                @click="rollbackSnapshot(row.slot)"
              >
                <LoadingSpinner v-if="snapshotBusy" :size="13" />
                回退
              </button>
            </div>
          </div>
          <div class="backup-snapshot__row">
            <span class="backup-snapshot__hint">
              回退只还原正式表，本地片库域与重关联写回不受影响
            </span>
            <div class="backup-snapshot__actions">
              <button
                class="btn btn--ghost btn--sm"
                type="button"
                :disabled="snapshotBusy"
                @click="discardSnapshot"
              >
                全部丢弃
              </button>
            </div>
          </div>
        </div>
      </section>

      <section class="backup-notes">
        <h2 class="backup-section__title">说明</h2>
        <ul class="backup-notes__list">
          <li>备份不含视频文件与下载内容，仅含任务元数据。</li>
          <li>覆盖模式会删除现有源、收藏与历史，导入前会自动留一份快照（不含密码与 Token）。</li>
          <li>备份文件保存在本机，不上传服务器。</li>
        </ul>
      </section>

      <!-- EXT-05：定时备份 + 版本保留 -->
      <section class="backup-section backup-auto">
        <h2 class="backup-section__title">自动备份</h2>
        <p class="backup-section__desc">
          到点后静默执行，不弹窗打断操作；App 未运行时会在下次打开时补执行。超出保留数量的旧版本自动清理。
        </p>

        <BackupScheduleSettings
          :settings="backupSettings"
          :next-run-text="nextRunText"
          :last-error="backupSettings.lastError"
          :busy="scheduleBusy"
          @change="onScheduleChange"
        />

        <p class="backup-hint">上次备份：{{ lastBackupText }}</p>

        <div class="backup-auto__actions">
          <button
            class="btn btn--primary btn--md"
            type="button"
            :disabled="backingUp !== null"
            @click="runManagedBackup('local')"
          >
            <LoadingSpinner v-if="backingUp === 'local'" :size="14" />
            {{ backingUp === 'local' ? '备份中…' : '立即备份到本机' }}
          </button>
          <button
            class="btn btn--secondary btn--md"
            type="button"
            :disabled="backingUp !== null || !webdavConnected"
            @click="runManagedBackup('webdav')"
          >
            <LoadingSpinner v-if="backingUp === 'webdav'" :size="14" />
            {{ backingUp === 'webdav' ? '上传中…' : '备份到云端' }}
          </button>
        </div>
        <p class="backup-hint">
          文件名格式 backup_YYYYMMDD_HHmmss.json，开启加密后扩展名为 .enc；本机与云端分别保留最近
          {{ backupSettings.retentionCount }} 份。
        </p>
      </section>

      <!-- EXT-05：加密备份 -->
      <section class="backup-section backup-encrypt">
        <h2 class="backup-section__title">加密备份</h2>
        <p class="backup-section__desc">
          使用 AES-256-GCM 加密备份内容，密钥由密码经 PBKDF2 派生；密码不会保存，忘记密码将无法恢复加密备份。
        </p>
        <BackupEncryptionSettings
          :settings="backupSettings"
          :key-ready="keyReady"
          :busy="encryptionBusy"
          @enable="onEncryptionEnable"
          @change-password="onEncryptionChange"
          @disable="onEncryptionDisable"
        />
      </section>

      <!-- EXT-05：备份版本列表 -->
      <section class="backup-section backup-versions">
        <div class="backup-versions__header">
          <h2 class="backup-section__title">备份版本</h2>
          <button
            class="btn btn--ghost btn--sm"
            type="button"
            :disabled="listLoading"
            @click="loadManagedBackups"
          >
            刷新
          </button>
        </div>
        <p class="backup-section__desc">按时间倒序排列，包含本机与云端备份。</p>

        <div v-if="listLoading" class="backup-versions__hint">
          <LoadingSpinner :size="16" />
          <span>加载备份列表…</span>
        </div>
        <p v-else-if="listError" class="backup-error" role="alert">
          {{ listError }}
          <button class="btn btn--ghost btn--sm" type="button" @click="loadManagedBackups">重试</button>
        </p>
        <div v-else-if="records.length === 0" class="backup-versions__empty">
          暂无备份版本，点击上方「立即备份到本机」生成第一份。
        </div>
        <ul v-else class="backup-versions__list">
          <li v-for="record in records" :key="record.id" class="backup-version">
            <div class="backup-version__main">
              <div class="backup-version__title">
                <span class="backup-version__name">{{ record.fileName }}</span>
                <span
                  v-if="record.encrypted"
                  class="backup-version__lock"
                  role="img"
                  aria-label="已加密"
                  title="已加密（.enc）"
                >
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <rect x="5" y="10.5" width="14" height="9.5" rx="2" />
                    <path d="M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5" />
                  </svg>
                </span>
              </div>
              <span class="backup-version__meta">
                {{ formatBackupTime(record.timestamp) }} · {{ formatBytes(record.size) }} ·
                {{ record.source === 'scheduled' ? '定时' : '手动' }} ·
                {{ record.location === 'webdav' ? '云端' : '本机' }}
              </span>
            </div>
            <div class="backup-version__actions">
              <button
                class="btn btn--secondary btn--sm"
                type="button"
                :disabled="restoringId !== null"
                @click="startRestore(record)"
              >
                恢复
              </button>
              <button
                class="btn btn--ghost btn--sm backup-version__delete"
                type="button"
                :disabled="deletingId !== null"
                @click="onDeleteBackup(record)"
              >
                {{ deletingId === record.id ? '删除中…' : '删除' }}
              </button>
            </div>
          </li>
        </ul>

        <!-- 恢复面板（加密备份需输入密码） -->
        <form v-if="restoreTarget" class="backup-restore" @submit.prevent="confirmRestore">
          <h3 class="backup-restore__title">恢复 {{ restoreTarget.fileName }}</h3>
          <p class="backup-restore__desc">
            将按「{{ importMode === 'overwrite' ? '覆盖' : '合并' }}」方式导入（导入方式在上方「导入」中切换）。
          </p>
          <label v-if="restoreTarget.encrypted" class="backup-restore__field">
            <span class="backup-restore__label">备份密码</span>
            <input
              v-model="restorePassword"
              class="backup-restore__input"
              type="password"
              autocomplete="off"
              placeholder="输入该备份的加密密码"
            />
          </label>
          <p v-if="restoreError" class="backup-error" role="alert">{{ restoreError }}</p>
          <div class="backup-restore__actions">
            <button
              class="btn btn--ghost btn--md"
              type="button"
              :disabled="restoringId !== null"
              @click="cancelRestore"
            >
              取消
            </button>
            <button
              class="btn btn--primary btn--md"
              type="submit"
              :disabled="restoringId !== null || (restoreTarget.encrypted && restorePassword.length === 0)"
            >
              <LoadingSpinner v-if="restoringId !== null" :size="14" />
              {{ restoringId !== null ? '正在恢复…' : '确认恢复' }}
            </button>
          </div>
        </form>
      </section>

      <!-- WebDAV 云备份 -->
      <section class="backup-section backup-webdav">
        <div class="backup-webdav__header">
          <h2 class="backup-section__title">WebDAV 云备份</h2>
          <span v-if="webdavConnected" class="backup-webdav__status backup-webdav__status--connected">
            已连接
          </span>
          <span v-else class="backup-webdav__status backup-webdav__status--disconnected">
            未连接
          </span>
        </div>
        <p class="backup-section__desc">
          将备份上传到 WebDAV 云盘（坚果云、Nextcloud 等），实现跨设备同步。
        </p>

        <!-- 配置折叠 -->
        <button
          class="backup-webdav__toggle"
          type="button"
          @click="showWebdavConfig = !showWebdavConfig"
        >
          <span>{{ showWebdavConfig ? '收起配置' : '展开 WebDAV' }}</span>
          <span class="backup-webdav__arrow" :class="{ 'backup-webdav__arrow--open': showWebdavConfig }">›</span>
        </button>

        <div v-if="showWebdavConfig" class="backup-webdav__config">
          <div class="backup-webdav__field">
            <label class="backup-webdav__label" for="webdav-server">服务器地址</label>
            <input
              id="webdav-server"
              v-model="webdavConfig.serverUrl"
              class="backup-webdav__input"
              type="url"
              placeholder="https://dav.jianguoyun.com/dav/"
              autocomplete="url"
            />
          </div>
          <div class="backup-webdav__field">
            <label class="backup-webdav__label" for="webdav-user">用户名</label>
            <input
              id="webdav-user"
              v-model="webdavConfig.username"
              class="backup-webdav__input"
              type="text"
              placeholder="your@email.com"
              autocomplete="username"
            />
          </div>
          <div class="backup-webdav__field">
            <label class="backup-webdav__label" for="webdav-pass">密码/应用密钥</label>
            <input
              id="webdav-pass"
              v-model="webdavConfig.password"
              class="backup-webdav__input"
              type="password"
              placeholder="••••••••"
              autocomplete="current-password"
            />
          </div>
          <div class="backup-webdav__field">
            <label class="backup-webdav__label" for="webdav-path">备份目录</label>
            <input
              id="webdav-path"
              v-model="webdavConfig.backupPath"
              class="backup-webdav__input"
              type="text"
              placeholder="/PeanutMov/backups"
            />
          </div>
          <div class="backup-webdav__actions">
            <button
              class="btn btn--secondary btn--md"
              type="button"
              :disabled="webdavTesting || !webdavConfig.serverUrl || !webdavConfig.username"
              @click="testWebDAVConnection"
            >
              <LoadingSpinner v-if="webdavTesting" :size="14" />
              {{ webdavTesting ? '测试中…' : '测试连接' }}
            </button>
            <button
              class="btn btn--primary btn--md"
              type="button"
              :disabled="webdavSaving"
              @click="saveWebDAVConfig"
            >
              {{ webdavSaving ? '保存…' : '保存配置' }}
            </button>
          </div>
        </div>

        <!-- 云端操作 -->
        <div v-if="webdavConnected" class="backup-webdav__cloud">
          <div class="backup-webdav__cloud-actions">
            <button
              class="btn btn--primary btn--md"
              type="button"
              :disabled="webdavUploading"
              @click="uploadToWebDAV"
            >
              <LoadingSpinner v-if="webdavUploading" :size="14" />
              {{ webdavUploading ? '上传中…' : '上传到云端' }}
            </button>
            <button
              class="btn btn--secondary btn--md"
              type="button"
              :disabled="webdavLoadingFiles"
              @click="loadWebDAVFiles"
            >
              刷新列表
            </button>
          </div>

          <!-- 云端文件列表 -->
          <div v-if="webdavLoadingFiles" class="backup-webdav__loading">
            <LoadingSpinner :size="16" />
            <span>加载云端备份…</span>
          </div>
          <div v-else-if="webdavFiles.length === 0" class="backup-webdav__empty">
            云端暂无备份文件
          </div>
          <ul v-else class="backup-webdav__file-list">
            <li v-for="file in webdavFiles" :key="file.href" class="backup-webdav__file">
              <div class="backup-webdav__file-info">
                <span class="backup-webdav__file-name">{{ file.name }}</span>
                <span class="backup-webdav__file-meta">
                  {{ formatWebDAVFileSize(file.size) }} · {{ formatWebDAVFileDate(file.lastModified) }}
                </span>
              </div>
              <div class="backup-webdav__file-actions">
                <button
                  class="btn btn--secondary btn--sm"
                  type="button"
                  :disabled="webdavDownloading"
                  @click="downloadFromWebDAV(file)"
                >
                  导入
                </button>
                <button
                  class="btn btn--ghost btn--sm backup-webdav__delete"
                  type="button"
                  @click="deleteWebDAVFile(file)"
                >
                  删除
                </button>
              </div>
            </li>
          </ul>
        </div>
      </section>
    </div>
  </main>
</template>

<style scoped>
.backup-page {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  background-color: var(--color-bg-base);
}

.backup-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: var(--space-3) var(--layout-page-padding-x) calc(var(--space-6) + var(--safe-bottom));
}

.backup-section {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding-top: var(--space-4);
}

.backup-section + .backup-section {
  margin-top: var(--space-5);
  border-top: var(--border-default);
}

.backup-section__title {
  font: var(--text-title-3);
  color: var(--color-text-primary);
}

.backup-section__desc {
  font: var(--text-label);
  color: var(--color-text-secondary);
  line-height: 1.6;
}

.backup-toggle {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  min-height: 56px;
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-md);
  background-color: var(--color-bg-surface);
  border: var(--border-default);
}

.backup-toggle__texts {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.backup-toggle__label {
  font: var(--text-label-strong);
  color: var(--color-text-primary);
}

.backup-toggle__warn {
  font: var(--text-caption);
  color: var(--color-warning);
}

/* BK-03 批次 B：排除目录是一栏多选项，沿用 .backup-toggle 的卡片底，选项行紧凑可点 */
.backup-exclude {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-md);
  background-color: var(--color-bg-surface);
  border: var(--border-default);
}

.backup-exclude__item {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-height: 36px;
  padding: 0 var(--space-1);
  border-radius: var(--radius-sm);
  cursor: pointer;
}

.backup-exclude__item input[type='checkbox'] {
  width: 18px;
  height: 18px;
  accent-color: var(--color-brand);
  flex: none;
}

.backup-exclude__name {
  font: var(--text-body);
  color: var(--color-text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.backup-exclude__count {
  margin-left: auto;
  font: var(--text-caption);
  color: var(--color-text-tertiary);
  flex: none;
}

/* A4：不是一块错误，是「这份备份没你想的那么干净」的须知——用警示底色但保持可读段落 */
.backup-notice {
  margin: 0;
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-md);
  background-color: var(--color-warning-soft);
  color: var(--color-warning);
  font: var(--text-caption);
  line-height: 1.5;
}

.backup-preview__warn {
  margin: 0;
  font: var(--text-caption);
  color: var(--color-warning);
  line-height: 1.5;
}

.backup-hint {
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.backup-error {
  padding: var(--space-3);
  border-radius: var(--radius-md);
  background-color: var(--color-danger-soft);
  color: var(--color-danger);
  font: var(--text-label);
}

.backup-dropzone {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--space-1);
  min-height: 120px;
  padding: var(--space-4);
  border-radius: var(--radius-lg);
  border: 1.5px dashed var(--color-border-strong);
  background-color: var(--color-bg-surface);
  color: var(--color-text-primary);
  font: var(--text-label-strong);
}

.backup-dropzone svg {
  width: 28px;
  height: 28px;
  color: var(--color-text-tertiary);
  margin-bottom: var(--space-1);
}

.backup-dropzone__hint {
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.backup-file-input {
  display: none;
}

/* BK-03 需求 ③：报告留在页面上，失败段要一眼看出是哪一段 */
.backup-report {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-md);
  background-color: var(--color-brand-soft);
  color: var(--color-text-primary);
  font: var(--text-caption);
  line-height: 1.6;
}

.backup-report__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
}

.backup-report__title {
  font: var(--text-label);
}

.backup-report__signpost,
.backup-report__dropped {
  margin: 0;
  color: var(--color-text-secondary);
}

.backup-report__dropped {
  color: var(--color-warning);
}

.backup-report__steps {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  margin: 0;
  padding-left: var(--space-4);
}

.backup-report__step {
  display: grid;
  grid-template-columns: minmax(96px, auto) 48px 1fr;
  gap: var(--space-2);
  align-items: baseline;
}

.backup-report__step-count {
  text-align: right;
  color: var(--color-text-secondary);
}

.backup-report__step--fail {
  color: var(--color-danger);
}

.backup-report__step--fail .backup-report__step-label,
.backup-report__step--fail .backup-report__step-detail {
  color: var(--color-danger);
}

.backup-relink {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex-wrap: wrap;
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-md);
  background-color: var(--color-brand-soft);
  color: var(--color-text-primary);
  font: var(--text-caption);
  line-height: 1.6;
}

.backup-relink__text {
  flex: 1 1 220px;
  min-width: 0;
}

.backup-preview {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: var(--space-3);
  border-radius: var(--radius-md);
  background-color: var(--color-bg-surface);
  border: var(--border-default);
}

.backup-preview__line {
  font: var(--text-label-strong);
  color: var(--color-text-primary);
}

.backup-preview__sub {
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.backup-diff {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-3);
  border-radius: var(--radius-md);
  background-color: var(--color-bg-elevated);
  border: var(--border-default);
}

.backup-diff__head {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.backup-diff__title {
  font: var(--text-label-strong);
  color: var(--color-text-primary);
}

.backup-diff__sum {
  margin-left: auto;
  font: var(--text-caption);
  color: var(--color-text-secondary);
}

.backup-diff__hint {
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.backup-diff__table {
  width: 100%;
  border-collapse: collapse;
  font: var(--text-label);
  color: var(--color-text-primary);
}

.backup-diff__table th,
.backup-diff__table td {
  padding: 4px 2px;
  text-align: right;
  border-bottom: 1px solid var(--color-border);
}

.backup-diff__table th:first-child,
.backup-diff__table td:first-child {
  text-align: left;
}

.backup-diff__table th {
  font: var(--text-caption);
  font-weight: 500;
  color: var(--color-text-tertiary);
}

.backup-diff__table tbody tr:last-child td {
  border-bottom: none;
}

.backup-snapshot {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-3);
  border-radius: var(--radius-md);
  background-color: var(--color-bg-surface);
  border: var(--border-default);
}

/* 一行一份快照（双槽）：最新在前，更早那份用同一套版式，避免读成两块无关的卡片 */
.backup-snapshot__row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--space-3);
}

.backup-snapshot__texts {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.backup-snapshot__label {
  font: var(--text-label-strong);
  color: var(--color-text-primary);
}

.backup-snapshot__hint {
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.backup-snapshot__actions {
  display: flex;
  flex-shrink: 0;
  gap: var(--space-2);
}

.backup-mode {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
}

.backup-mode__label {
  font: var(--text-label-strong);
  color: var(--color-text-secondary);
}

.backup-notes {
  margin-top: var(--space-6);
  padding-top: var(--space-4);
  border-top: var(--border-default);
}

.backup-notes__list {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  margin-top: var(--space-2);
  padding-left: var(--space-4);
  list-style: disc;
  font: var(--text-caption);
  color: var(--color-text-tertiary);
  line-height: 1.6;
}

/* ========== EXT-05：自动备份 / 加密 / 版本列表 ========== */
.backup-auto__actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}

.backup-versions__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
}

.backup-versions__hint {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: var(--space-2);
  padding: var(--space-4);
  font: var(--text-label);
  color: var(--color-text-tertiary);
}

.backup-versions__empty {
  padding: var(--space-4);
  text-align: center;
  font: var(--text-label);
  color: var(--color-text-tertiary);
  background-color: var(--color-bg-surface);
  border-radius: var(--radius-md);
  border: var(--border-default);
}

.backup-versions__list {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  list-style: none;
  padding: 0;
  margin: 0;
}

.backup-version {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  padding: var(--space-3);
  background-color: var(--color-bg-surface);
  border-radius: var(--radius-md);
  border: var(--border-default);
}

.backup-version__main {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  min-width: 0;
  flex: 1 1 auto;
}

.backup-version__title {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  min-width: 0;
}

.backup-version__name {
  font: var(--text-label-strong);
  color: var(--color-text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.backup-version__lock {
  display: inline-flex;
  flex: 0 0 auto;
  color: var(--color-brand);
}

.backup-version__lock svg {
  width: 1em;
  height: 1em;
}

.backup-version__meta {
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.backup-version__actions {
  display: flex;
  gap: var(--space-2);
  flex: 0 0 auto;
}

.backup-version__delete {
  color: var(--color-danger);
}

.backup-restore {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-3);
  border-radius: var(--radius-md);
  background-color: var(--color-bg-elevated);
  border: var(--border-default);
}

.backup-restore__title {
  font: var(--text-label-strong);
  color: var(--color-text-primary);
  word-break: break-all;
}

.backup-restore__desc {
  font: var(--text-caption);
  color: var(--color-text-secondary);
  line-height: 1.5;
}

.backup-restore__field {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}

.backup-restore__label {
  font: var(--text-caption);
  color: var(--color-text-secondary);
}

.backup-restore__input {
  width: 100%;
  min-height: var(--touch-min);
  padding: 0 var(--space-3);
  border-radius: var(--radius-md);
  background-color: var(--color-bg-base);
  border: var(--border-default);
  color: var(--color-text-primary);
  font: var(--text-label);
}

.backup-restore__input:focus-visible {
  outline: none;
  border-color: var(--color-brand);
  box-shadow: var(--shadow-focus);
}

.backup-restore__actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--space-2);
}

/* ========== WebDAV 云备份 ========== */
.backup-webdav {
  margin-top: var(--space-6);
}

.backup-webdav__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
}

.backup-webdav__status {
  font: var(--text-caption);
  padding: 2px 8px;
  border-radius: var(--radius-sm);
}

.backup-webdav__status--connected {
  background-color: rgba(40, 160, 80, 0.15);
  color: var(--color-success);
}

.backup-webdav__status--disconnected {
  background-color: var(--color-bg-skeleton);
  color: var(--color-text-tertiary);
}

.backup-webdav__toggle {
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  min-height: 40px;
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-md);
  background-color: var(--color-bg-surface);
  border: var(--border-default);
  font: var(--text-label);
  color: var(--color-brand-text);
  margin-top: var(--space-2);
}

.backup-webdav__arrow {
  font-size: 16px;
  transition: transform var(--duration-fast);
}

.backup-webdav__arrow--open {
  transform: rotate(90deg);
}

.backup-webdav__config {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  margin-top: var(--space-3);
  padding: var(--space-4);
  border-radius: var(--radius-lg);
  background-color: var(--color-bg-surface);
  border: var(--border-default);
}

.backup-webdav__field {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}

.backup-webdav__label {
  font: var(--text-caption);
  color: var(--color-text-secondary);
}

.backup-webdav__input {
  width: 100%;
  min-height: 40px;
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-md);
  background-color: var(--color-bg-base);
  border: var(--border-default);
  font: var(--text-label);
  color: var(--color-text-primary);
}

.backup-webdav__input:focus {
  outline: none;
  border-color: var(--color-brand);
  box-shadow: 0 0 0 2px rgba(var(--color-brand-rgb, 40, 160, 80), 0.2);
}

.backup-webdav__actions {
  display: flex;
  gap: var(--space-3);
  margin-top: var(--space-2);
}

.backup-webdav__cloud {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  margin-top: var(--space-4);
}

.backup-webdav__cloud-actions {
  display: flex;
  gap: var(--space-3);
}

.backup-webdav__loading {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: var(--space-2);
  padding: var(--space-4);
  font: var(--text-label);
  color: var(--color-text-tertiary);
}

.backup-webdav__empty {
  padding: var(--space-4);
  text-align: center;
  font: var(--text-label);
  color: var(--color-text-tertiary);
  background-color: var(--color-bg-surface);
  border-radius: var(--radius-md);
}

.backup-webdav__file-list {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  list-style: none;
  padding: 0;
  margin: 0;
}

.backup-webdav__file {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  padding: var(--space-3);
  background-color: var(--color-bg-surface);
  border-radius: var(--radius-md);
  border: var(--border-default);
}

.backup-webdav__file-info {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1 1 auto;
}

.backup-webdav__file-name {
  font: var(--text-label-strong);
  color: var(--color-text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.backup-webdav__file-meta {
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.backup-webdav__file-actions {
  display: flex;
  gap: var(--space-2);
  flex: 0 0 auto;
}

.backup-webdav__delete {
  color: var(--color-danger);
}
</style>
