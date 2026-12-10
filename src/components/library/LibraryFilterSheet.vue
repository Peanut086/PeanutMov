<script setup lang="ts">
/**
 * 本地片库筛选弹层（HM-02B 批次 D + MD-01 批次 D）
 *
 * 只吃 `LibraryQuery`：本批不引入第二套筛选模型，弹层产出的就是查询对象本身，
 * 地址回写、chip、Store 都消费同一份字段（决策 V7）。
 *
 * 两件事必须同时成立：
 * - 有真值的维度（目录 / 字幕 / 可用性 / 版本 / 类型 / 年代 / 排序）正常可选；
 * - 给不出真值的维度（三种来源都判不出的动漫 / 综艺 / 其他）**摆在面上但禁用**，
 *   并说清等各哪项接入。隐藏它们更省事，但用户会以为「这页不支持筛选」，
 *   也会误以为地址里带的 `?versions=` 生效了。
 *
 * SE-02 批次 D 把版本数从「未生效」组挪进生效组并补上真正的写入口：它自 PL-01 起就有真值，
 * 留在原组里等于一边允许地址带着它、一边点了没反应（`clearUnready` 的注释当年就承认了这点）。
 *
 * 「类型 / 年代」另有一句必须念出来的口径：这两项**只筛认得出来源的作品**，认不出的直接不在结果里。
 * 不说这句，选中「电影」后片库少一半会被读成「那半边不是电影」。
 *
 * 与 `src/components/media/FilterSheet.vue` 一样只编辑本地副本，点「应用」才向外 emit。
 */
import { computed, ref, watch } from 'vue';

import BottomSheet from '@/components/common/BottomSheet.vue';
import { LIBRARY_SORT_LABELS, MEDIA_TYPE_LABELS } from '@/components/common/format';
import { libraryService } from '@/services/libraryService';
import { facetLabelEquals } from '@/services/localSearchTokenizer';
import { localRootService } from '@/services/localRootService';
import { LOCAL_FACET_VALUE_MAX_LEN } from '@/shared/constants';
import {
  createDefaultLibraryQuery,
  type LibraryAvailabilityFilter,
  type LibraryQuery,
  type LibraryQueryInput,
  type LibrarySortKey,
  type LibraryVersionFilter,
  type LocalFacetDim,
  type LocalFacetOptions,
} from '@/types/libraryQuery';
import type { MediaType } from '@/types';

const props = defineProps<{
  modelValue: boolean;
  query: LibraryQuery;
}>();

const emit = defineEmits<{
  (e: 'update:modelValue', v: boolean): void;
  (e: 'apply', query: LibraryQueryInput): void;
  (e: 'reset'): void;
}>();

const KIND_OPTIONS: MediaType[] = ['movie', 'series', 'anime', 'variety', 'other'];

/**
 * 目录级 NFO 只分得出电影与剧集（MD-02 决策 U2）：其余三类继续摆在「未生效」区，
 * 不进可选组——省得用户以为筛了动漫就真的只剩动漫。数组顺序即弹层里的展示顺序。
 */
const READY_KINDS: MediaType[] = ['movie', 'series'];
const UNREADY_KINDS: MediaType[] = KIND_OPTIONS.filter((k) => !READY_KINDS.includes(k));

/** 值域与 `libraryRouteQuery` 的地址取值一致，避免「弹层里的 code 写不进地址」 */
const AVAILABILITY_OPTIONS: Array<{ value: LibraryAvailabilityFilter; label: string }> = [
  { value: 'available', label: '可播放' },
  { value: 'missing', label: '有缺失文件' },
  { value: 'permission_required', label: '需补充授权' },
];

const VERSION_OPTIONS: Array<{ value: LibraryVersionFilter; label: string }> = [
  { value: 'single', label: '单版本' },
  { value: 'multi', label: '多版本' },
];

/**
 * 八档全都有真值：`versionCount` 自 PL-01 起，`totalSize / addedAt` 自 SE-02 批次 B（投影新增
 * 两格），`lastWatchedAt` 自批次 C（kv 的续播键）。数组顺序即弹层里的展示顺序。
 *
 * 文案与库页 chip 共用 `LIBRARY_SORT_LABELS`：同一个排序键在两个地方念出两个名字，用户会以为
 * 是两个功能。原先这里还带一个 `ready` 档位开关，是给「键还没数据」的过渡期用的；现在八档都有
 * 数据，留着它只会让下一个人以为可以再加一档 `ready: false` 而不必解释为什么。
 */
const SORT_ORDER: LibrarySortKey[] = [
  'lastScannedAt',
  'title',
  'fileCount',
  'year',
  'versionCount',
  'totalSize',
  'addedAt',
  'lastWatchedAt',
];

const SORT_OPTIONS: Array<{ value: LibrarySortKey; label: string }> = SORT_ORDER.map((value) => ({
  value,
  label: LIBRARY_SORT_LABELS[value],
}));

/**
 * 每档「未知落在哪一端」的一句话说明。这些句子必须逐档各写一遍：`year` 那句当年只写了年代，
 * 后来加了版本数就没人补，用户在「未知」挤满一屏时无法判断是不是数据坏了。
 */
const SORT_NOTES: Partial<Record<LibrarySortKey, string>> = {
  year: '没识别出年份的作品一律排在最后，升序降序都一样——把它夹在两个真年份之间更容易被当成真年份读。',
  totalSize:
    '体积是目录内视频文件之和，字幕与图片不算。任一视频读不到大小的作品排在最后，升序降序都一样——不会拿已知那几之和冒充整行。',
  addedAt:
    '「最近添加」是本库第一次认出这个目录的时刻，不是文件在磁盘上的修改时间。新口径之前建的投影排最后，升序降序都一样。',
  lastWatchedAt: '按你在本库最后一次续播的时刻排，同一部有多集记录时取最近那一集。没续播过的排最后，升序降序都一样。',
};

/** 带关键词时那一档的额外说明（SE-02 批次 A 的界面兑现：相关度是主键，用户所选只断开并列） */
const keywordSortNote = computed(() => {
  const keyword = draft.value.keyword;
  if (keyword === null || keyword.trim().length === 0) return null;
  return `这一轮带着关键词「${keyword}」：列表先按相关度排，「${LIBRARY_SORT_LABELS[draft.value.sort.by]}」只在同分的作品之间生效。`;
});

const UNREADY_NOTE = '动漫 / 综艺 / 其他三种来源都判不出，即使选中也不会参与筛选。';

const VERSION_NOTE =
  '版本数按「同一集有几个文件」算，只认能从文件名认出集号的作品；认不出集号的既不参与筛选，排序时统一落在「版本数未知」那一端。';

const IDENTITY_NOTE = '类型只筛认得出来源的作品（用户确认 / 目录里的 nfo / 文件名）：认不出的不会出现在结果里。';

const YEAR_NOTE =
  '年代只认已识别出的作品（用户确认 / 目录里的 nfo / 文件名）：没标的不会进这一筛的结果，按年代排序时统一落在「年代未知」那一端。';

interface YearOption {
  label: string;
  from: number | null;
  to: number | null;
}

/**
 * 年代档位全部由「今年」推出来，不写死 `2020 年代` 这类字面区间：跨年不用改代码，
 * 也不会出现「今年已经 2031 年还让人筛 2020 年代」的过期档位。
 *
 * 档位与下面的手输区间写的是同一个 `yearRange`，所以两条路径都走 `applyYearRange`：
 * 各写各的会出现「点了档位、输入框还留着上一个区间」，下一次输入再把档位冲掉。
 */
const YEAR_OPTIONS = computed<YearOption[]>(() => {
  const now = new Date().getFullYear();
  const decade = Math.floor(now / 10) * 10;
  return [
    { label: '近 5 年', from: now - 4, to: null },
    { label: '近 10 年', from: now - 9, to: null },
    { label: `${decade} 年代`, from: decade, to: decade + 9 },
    { label: `${decade - 10} 年代`, from: decade - 10, to: decade - 1 },
    { label: `${decade - 20} 年代`, from: decade - 20, to: decade - 11 },
    { label: '更早', from: null, to: decade - 31 },
  ];
});

const draft = ref<LibraryQuery>(createDefaultLibraryQuery());
/**
 * 年代输入按字符串收：`type=number` 的空值是 `''`，直接绑 `number | null` 会把「清空」变成 `NaN`。
 * 也正因为这个 `type`，**不能用 `v-model`**——Vue 对 `type="number"` 的输入会自动 `looseToNumber`，
 * 把数字塞进这个字符串镜像，`toYear()` 里的 `.trim()` 当场抛错，年代筛选变成永远不生效。
 * 所以这里跟 `LocalParseReviewSheet` 一样用 `:value` + `@input` 自己收原始字符串。
 */
const yearFromText = ref('');
const yearToText = ref('');
const roots = computed(() => localRootService.roots.value);

watch(
  () => props.modelValue,
  (open) => {
    if (!open) return;
    draft.value = { ...props.query, yearRange: { ...props.query.yearRange }, sort: { ...props.query.sort } };
    yearFromText.value = draft.value.yearRange.from === null ? '' : String(draft.value.yearRange.from);
    yearToText.value = draft.value.yearRange.to === null ? '' : String(draft.value.yearRange.to);
    // 四维的输入镜像跟着副本重建：上一次打开时手输又没应用的那几个字不该留在框里冒充已选中
    facetText.value = {
      genre: draft.value.genre ?? '',
      country: draft.value.country ?? '',
      actor: draft.value.actor ?? '',
      director: draft.value.director ?? '',
    };
    void localRootService.list().catch(() => undefined);
    void loadFacetOptions(draft.value.rootId);
  },
);

const activeCount = computed(() => {
  let n = 0;
  if (draft.value.rootId !== null) n += 1;
  if (draft.value.hasSubtitle !== null) n += 1;
  if (draft.value.availability !== null) n += 1;
  // 只数「真的会参与这次查询」的维度：地址里带的判不出的类型不算，它走未生效区那条说明
  if (draft.value.mediaKind !== null && READY_KINDS.includes(draft.value.mediaKind)) n += 1;
  if (draft.value.yearRange.from !== null || draft.value.yearRange.to !== null) n += 1;
  // SE-02 批次 D：版本数真的参与查询了，就得计入「应用（N）」，否则筛了版本却显示 0 个条件，
  // 与库页那个计数（`activeLocalFilterCount` 早就在数它）也对不上
  if (draft.value.versionCount !== null) n += 1;
  // 四维各数一格（SE-02 批次 G）：它们真的参与筛选，不计入就会出现「筛了三项却显示 2 个条件」
  for (const dim of FACET_DIMS) if (draft.value[dim.key] !== null) n += 1;
  return n;
});

/** 地址里带着给不出真值的维度时仍要显示出来：由界面明说「未生效」，而不是弹层里假装没这回事 */
const hasUnreadyFilter = computed(
  () => draft.value.mediaKind !== null && !READY_KINDS.includes(draft.value.mediaKind),
);

/** 年代当前的读法：把已生效的起止念出来，空值说「不限」，与输入框里的原始文本分开 */
const yearText = computed(() => {
  const { from, to } = draft.value.yearRange;
  if (from === null && to === null) return '不限';
  if (from !== null && to !== null) return `${from}–${to}`;
  if (from !== null) return `${from} 年起`;
  return `${to} 年止`;
});

const yearRangeActive = computed(
  () => draft.value.yearRange.from !== null || draft.value.yearRange.to !== null,
);

/**
 * 手改地址可以带来不属于任何档位的区间（`?year=1995-2005`）。这种「自定义档」单独成
 * chip：不显示的话，用户点了应用才发现列表没变，只会以为筛选坏了。
 */
const customYearActive = computed(
  () =>
    yearRangeActive.value &&
    !YEAR_OPTIONS.value.some((o) => o.from === draft.value.yearRange.from && o.to === draft.value.yearRange.to),
);

function setYear(option: YearOption): void {
  const same = option.from === draft.value.yearRange.from && option.to === draft.value.yearRange.to;
  applyYearRange(same ? null : option.from, same ? null : option.to);
}

function clearYear(): void {
  applyYearRange(null, null);
}

function setRoot(rootId: string | null): void {
  draft.value = { ...draft.value, rootId: draft.value.rootId === rootId ? null : rootId };
}

function setSubtitle(value: boolean | null): void {
  draft.value = { ...draft.value, hasSubtitle: draft.value.hasSubtitle === value ? null : value };
}

function setAvailability(value: LibraryAvailabilityFilter | null): void {
  draft.value = { ...draft.value, availability: draft.value.availability === value ? null : value };
}

function setKind(kind: MediaType): void {
  // 判不出的三类点不动：它们只在未生效区显示，避免用户以为筛了动漫就真的只剩动漫
  if (!READY_KINDS.includes(kind)) return;
  draft.value = { ...draft.value, mediaKind: draft.value.mediaKind === kind ? null : kind };
}

function clearKind(): void {
  draft.value = { ...draft.value, mediaKind: null };
}

/**
 * 版本数自 PL-01 起有真值，于是它从「未生效的条件」组搬进生效组，也就必须真的可点。
 * 搬过来之前那组 chip 只有 `aria-pressed` 没有写入口——地址里带着 `?versions=` 时看着像选中了，
 * 点一下却什么都不发生，正是本批「弹层不再骗人」要收掉的那件事。
 */
function setVersion(value: LibraryVersionFilter): void {
  draft.value = { ...draft.value, versionCount: draft.value.versionCount === value ? null : value };
}

function clearVersion(): void {
  draft.value = { ...draft.value, versionCount: null };
}

/**
 * 四维（SE-02 批次 G）：题材 / 地区 / 演员 / 导演，来自目录级 nfo。
 *
 * 顺序即弹层里的展示顺序。标签用「题材」而不是「类型」：上面那一组「类型」说的是电影 / 剧集
 * （`mediaKind`），两维都叫「类型」时用户点完分不清自己筛了哪一个，chip 也会撞名。
 */
const FACET_DIMS: Array<{ key: LocalFacetDim; label: string }> = [
  { key: 'genre', label: '题材' },
  { key: 'country', label: '地区' },
  { key: 'actor', label: '演员' },
  { key: 'director', label: '导演' },
];

const FACET_NOTE =
  '这四维只筛目录 nfo 真写明了的作品：没写这些标签或还没采到元数据的目录不在结果里。值按整格相等比对，不做包含——选「剧情」不会带出「剧情片」。';

/** 候选清单本身触到每维上限：漏掉的那些靠输入框这条路，不是靠重新统计 */
const FACET_LIST_NOTE = '每维只列最常见的若干项（按有这一项的作品数排）；没列出的直接在上面输入，照样筛得到。';

/**
 * `workMetadata` 整表读触顶。这句只说「清单可能漏项」，不说「筛选没生效」——后者由库页那条
 * `metadataPartial` 的说明负责（同一次查询里的判定，两个地方的读法不该混成一句）。
 */
const FACET_META_TRUNCATED_NOTE = '本地作品太多，这份候选清单没读全所有作品的元数据，可能漏项。';

const FACET_EMPTY_NOTE =
  '本库还没采到这四维的任何标签：目录里没有 nfo 时，选了也不会出现结果。写了 nfo 之后，下一轮干净扫描的元数据采集会自动补上。';

const FACET_FAILED_NOTE = '候选清单这次没取到，不影响直接输入值筛选。';

/** 清单是异步来的：null = 还在取或取失败，此时只给输入框，不给一排空白 */
const facetOptions = ref<LocalFacetOptions | null>(null);
const facetLoadFailed = ref(false);
/**
 * 每维一个输入镜像。绑 `draft[dim]` 本身不行：那里存的是归一后的值，用户打空格、打超长串时
 * 会被静默改掉，输入框于是「吃字」。与年代那两个文本镜像同一取舍。
 */
const facetText = ref<Record<LocalFacetDim, string>>({ genre: '', country: '', actor: '', director: '' });
let facetLoadSeq = 0;

async function loadFacetOptions(rootId: string | null): Promise<void> {
  const seq = ++facetLoadSeq;
  facetLoadFailed.value = false;
  try {
    const result = await libraryService.listLocalFacets(rootId);
    if (seq !== facetLoadSeq) return;
    facetOptions.value = result;
  } catch {
    if (seq !== facetLoadSeq) return;
    facetOptions.value = null;
    facetLoadFailed.value = true;
  }
}

/** 打开时取一次；改「本地目录」那一格时重取——候选值域是按根的，拿全库的清单筛单根会满屏空选项 */
watch(
  () => draft.value.rootId,
  (rootId) => {
    if (!props.modelValue) return;
    void loadFacetOptions(rootId);
  },
);

/** 这一维当前选中的值（原始字面，可能是深链或手输的） */
function facetValueOf(dim: LocalFacetDim): string | null {
  return draft.value[dim];
}

/** chip 是否亮着：按归一后的整格相等判，写法差异（全角 / 大小写 / 多余空白）不该让选中态消失 */
function facetChipActive(dim: LocalFacetDim, value: string): boolean {
  const current = draft.value[dim];
  return current !== null && facetLabelEquals(current, value);
}

/** 与年代那两档同一手感：再点一次已选中的值 = 取消这一维 */
function setFacet(dim: LocalFacetDim, value: string | null): void {
  const current = draft.value[dim];
  const next = value !== null && current !== null && facetLabelEquals(current, value) ? null : value;
  facetText.value = { ...facetText.value, [dim]: next ?? '' };
  draft.value = { ...draft.value, [dim]: next };
}

/**
 * 手输 → 查询字段。这里只去首尾空白，不做别的加工：超长（>`LOCAL_FACET_VALUE_MAX_LEN`）在
 * `normalizeLibraryQuery` 那一层归成「不设限」，界面另有一句明说，免得用户以为筛了个长标签。
 */
function setFacetText(dim: LocalFacetDim, raw: string): void {
  facetText.value = { ...facetText.value, [dim]: raw };
  const trimmed = raw.trim();
  draft.value = { ...draft.value, [dim]: trimmed.length > 0 ? trimmed : null };
}

function facetTooLong(dim: LocalFacetDim): boolean {
  const value = draft.value[dim];
  return value !== null && value.length > LOCAL_FACET_VALUE_MAX_LEN;
}

const facetActiveCount = computed(
  () => FACET_DIMS.filter((dim) => facetValueOf(dim.key) !== null).length,
);

const facetAllEmpty = computed(() => {
  const options = facetOptions.value;
  if (!options) return false;
  return FACET_DIMS.every((dim) => options[dim.key].length === 0);
});

function clearFacets(): void {
  for (const dim of FACET_DIMS) {
    draft.value = { ...draft.value, [dim.key]: null };
  }
  facetText.value = { genre: '', country: '', actor: '', director: '' };
}

/**
 * 年代输入 → 查询字段。非法值（非 1000–9999 的整数、起止反向）不擅自交换也不夹到边界，
 * 而是**当作没填**：地址里手改一个 `year_from=30000` 时，「这条不生效」比「悄悄改成 9999」好解释。
 */
function syncYearRange(): void {
  const from = toYear(yearFromText.value);
  const to = toYear(yearToText.value);
  const reversed = from !== null && to !== null && from > to;
  draft.value = {
    ...draft.value,
    yearRange: reversed ? { from: null, to: null } : { from, to },
  };
}

function toYear(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  return Number.isInteger(n) && n >= 1000 && n <= 9999 ? n : null;
}

function clearYears(): void {
  applyYearRange(null, null);
}

/** 档位 chip 与手输区间唯一的写入口：两个镜像文本与 `yearRange` 同步，谁点都不会留下半截状态 */
function applyYearRange(from: number | null, to: number | null): void {
  yearFromText.value = from === null ? '' : String(from);
  yearToText.value = to === null ? '' : String(to);
  draft.value = { ...draft.value, yearRange: { from, to } };
}

/** 自己收原始字符串（口径同 `LocalParseReviewSheet` 的 `onInput`）：这里要的是「用户敲了什么」，不是数字 */
function setYearText(side: 'from' | 'to', raw: string): void {
  if (side === 'from') yearFromText.value = raw;
  else yearToText.value = raw;
  syncYearRange();
}

function setSort(by: LibrarySortKey): void {
  draft.value = { ...draft.value, sort: { ...draft.value.sort, by } };
}

function toggleDirection(): void {
  const next = draft.value.sort.direction === 'asc' ? 'desc' : 'asc';
  draft.value = { ...draft.value, sort: { ...draft.value.sort, direction: next } };
}

/** 禁用维度不能变成「关不掉的死条件」：这里给一条明确的清除路径（只动未生效的，不碰年代） */
function clearUnready(): void {
  const kind = draft.value.mediaKind;
  draft.value = {
    ...draft.value,
    // versionCount 自 PL-01 起是生效条件，「清除未生效」不许顺手清掉用户真正筛过的东西
    mediaKind: kind !== null && !READY_KINDS.includes(kind) ? null : kind,
  };
}

function reset(): void {
  draft.value = createDefaultLibraryQuery();
  yearFromText.value = '';
  yearToText.value = '';
  facetText.value = { genre: '', country: '', actor: '', director: '' };
  emit('reset');
}

/**
 * 这里**刻意不带 `keyword` 与 `workIds`**，也不是漏写：
 * - 关键词归工具栏那个输入框（跟手输入、300ms 防抖），弹层副本里那份只是打开瞬间的快照。
 *   带上它，用户在弹层停留期间从别处改过的词会被这份旧快照冲回去；
 * - `workIds` 是地址深链（`?work=`）的产物，属于「指向哪几部」而不是「筛什么」，
 *   弹层既不该显示它也不该清掉它。
 *
 * 下一一个人若想把这两个字段「顺手补全」，请先看 `LibraryView.applyLocalFilters` 那条合并路径。
 */
function apply(): void {
  emit('apply', {
    rootId: draft.value.rootId,
    mediaKind: draft.value.mediaKind,
    yearRange: { ...draft.value.yearRange },
    hasSubtitle: draft.value.hasSubtitle,
    availability: draft.value.availability,
    versionCount: draft.value.versionCount,
    genre: draft.value.genre,
    country: draft.value.country,
    actor: draft.value.actor,
    director: draft.value.director,
    sort: { ...draft.value.sort },
  });
  emit('update:modelValue', false);
}
</script>

<template>
  <BottomSheet
    :model-value="modelValue"
    title="筛选本地片库"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <div class="filter-group">
      <h3 class="filter-group__title">目录</h3>
      <div class="filter-chips">
        <button
          class="filter-chip"
          :class="{ 'filter-chip--active': draft.rootId === null }"
          type="button"
          :aria-pressed="draft.rootId === null"
          @click="setRoot(null)"
        >
          全部目录
        </button>
        <button
          v-for="root in roots"
          :key="root.id"
          class="filter-chip"
          :class="{ 'filter-chip--active': draft.rootId === root.id }"
          type="button"
          :aria-pressed="draft.rootId === root.id"
          @click="setRoot(root.id)"
        >
          {{ root.displayName }}
        </button>
      </div>
      <p v-if="roots.length === 0" class="filter-hint">还没有授权目录，可在首页「本地片库」卡片里添加。</p>
    </div>

    <div class="filter-group">
      <h3 class="filter-group__title">字幕</h3>
      <div class="filter-chips">
        <button
          class="filter-chip"
          :class="{ 'filter-chip--active': draft.hasSubtitle === null }"
          type="button"
          :aria-pressed="draft.hasSubtitle === null"
          @click="setSubtitle(null)"
        >
          不限
        </button>
        <button
          class="filter-chip"
          :class="{ 'filter-chip--active': draft.hasSubtitle === true }"
          type="button"
          :aria-pressed="draft.hasSubtitle === true"
          @click="setSubtitle(true)"
        >
          有匹配字幕
        </button>
        <button
          class="filter-chip"
          :class="{ 'filter-chip--active': draft.hasSubtitle === false }"
          type="button"
          :aria-pressed="draft.hasSubtitle === false"
          @click="setSubtitle(false)"
        >
          无匹配字幕
        </button>
      </div>
    </div>

    <div class="filter-group">
      <h3 class="filter-group__title">可用性</h3>
      <div class="filter-chips">
        <button
          class="filter-chip"
          :class="{ 'filter-chip--active': draft.availability === null }"
          type="button"
          :aria-pressed="draft.availability === null"
          @click="setAvailability(null)"
        >
          不限
        </button>
        <button
          v-for="opt in AVAILABILITY_OPTIONS"
          :key="opt.value"
          class="filter-chip"
          :class="{ 'filter-chip--active': draft.availability === opt.value }"
          type="button"
          :aria-pressed="draft.availability === opt.value"
          @click="setAvailability(opt.value)"
        >
          {{ opt.label }}
        </button>
      </div>
    </div>

    <div class="filter-group">
      <h3 class="filter-group__title">版本</h3>
      <div class="filter-chips">
        <button
          class="filter-chip"
          :class="{ 'filter-chip--active': draft.versionCount === null }"
          type="button"
          :aria-pressed="draft.versionCount === null"
          @click="clearVersion"
        >
          不限
        </button>
        <button
          v-for="opt in VERSION_OPTIONS"
          :key="opt.value"
          class="filter-chip"
          :class="{ 'filter-chip--active': draft.versionCount === opt.value }"
          type="button"
          :aria-pressed="draft.versionCount === opt.value"
          @click="setVersion(opt.value)"
        >
          {{ opt.label }}
        </button>
      </div>
      <p class="filter-hint">{{ VERSION_NOTE }}</p>
    </div>

    <div class="filter-group">
      <h3 class="filter-group__title">类型</h3>
      <div class="filter-chips">
        <button
          class="filter-chip"
          :class="{ 'filter-chip--active': draft.mediaKind === null }"
          type="button"
          :aria-pressed="draft.mediaKind === null"
          @click="clearKind"
        >
          不限
        </button>
        <button
          v-for="kind in READY_KINDS"
          :key="kind"
          class="filter-chip"
          :class="{ 'filter-chip--active': draft.mediaKind === kind }"
          type="button"
          :aria-pressed="draft.mediaKind === kind"
          @click="setKind(kind)"
        >
          {{ MEDIA_TYPE_LABELS[kind] }}
        </button>
      </div>
      <p class="filter-hint">{{ IDENTITY_NOTE }}</p>
    </div>

    <div class="filter-group">
      <div class="filter-group__head">
        <h3 class="filter-group__title">年代</h3>
        <button v-if="yearRangeActive" class="filter-clear" type="button" @click="clearYears">清除</button>
      </div>
      <div class="filter-chips">
        <button
          class="filter-chip"
          :class="{ 'filter-chip--active': !yearRangeActive }"
          type="button"
          :aria-pressed="!yearRangeActive"
          @click="clearYear"
        >
          不限
        </button>
        <button
          v-for="opt in YEAR_OPTIONS"
          :key="opt.label"
          class="filter-chip"
          :class="{ 'filter-chip--active': !customYearActive && opt.from === draft.yearRange.from && opt.to === draft.yearRange.to }"
          type="button"
          :aria-pressed="opt.from === draft.yearRange.from && opt.to === draft.yearRange.to"
          @click="setYear(opt)"
        >
          {{ opt.label }}
        </button>
        <button
          v-if="customYearActive"
          class="filter-chip filter-chip--active"
          type="button"
          aria-pressed="true"
          @click="clearYear"
        >
          {{ yearText }}（自定义）
        </button>
      </div>
      <div class="filter-years">
        <input
          class="filter-years__input"
          type="number"
          inputmode="numeric"
          min="1000"
          max="9999"
          placeholder="起始年"
          aria-label="起始年份"
          :value="yearFromText"
          @input="setYearText('from', ($event.target as HTMLInputElement).value)"
        />
        <span class="filter-years__sep">—</span>
        <input
          class="filter-years__input"
          type="number"
          inputmode="numeric"
          min="1000"
          max="9999"
          placeholder="结束年"
          aria-label="结束年份"
          :value="yearToText"
          @input="setYearText('to', ($event.target as HTMLInputElement).value)"
        />
        <span class="filter-years__state">{{ yearText }}</span>
      </div>
      <p class="filter-hint">{{ YEAR_NOTE }}</p>
    </div>

    <div class="filter-group">
      <div class="filter-group__head">
        <h3 class="filter-group__title">目录元数据</h3>
        <button v-if="facetActiveCount > 0" class="filter-clear" type="button" @click="clearFacets">清除</button>
      </div>
      <div v-for="dim in FACET_DIMS" :key="dim.key" class="filter-facet">
        <div class="filter-chips">
          <span class="filter-chip__legend">{{ dim.label }}</span>
          <button
            class="filter-chip"
            :class="{ 'filter-chip--active': facetValueOf(dim.key) === null }"
            type="button"
            :aria-pressed="facetValueOf(dim.key) === null"
            @click="setFacet(dim.key, null)"
          >
            不限
          </button>
          <button
            v-for="opt in facetOptions?.[dim.key] ?? []"
            :key="opt.value"
            class="filter-chip"
            :class="{ 'filter-chip--active': facetChipActive(dim.key, opt.value) }"
            type="button"
            :aria-pressed="facetChipActive(dim.key, opt.value)"
            @click="setFacet(dim.key, opt.value)"
          >
            {{ opt.value }}<span class="filter-facet__count">{{ opt.count }}</span>
          </button>
        </div>
        <input
          class="filter-facet__input"
          type="text"
          autocomplete="off"
          :placeholder="facetOptions && facetOptions[dim.key].length > 0 ? `或输入其它${dim.label}` : `输入${dim.label}`"
          :aria-label="`按${dim.label}筛选`"
          :value="facetText[dim.key]"
          @input="setFacetText(dim.key, ($event.target as HTMLInputElement).value)"
        />
        <p v-if="facetTooLong(dim.key)" class="filter-hint">
          这一维的值超过 {{ LOCAL_FACET_VALUE_MAX_LEN }} 字，应用时不会按它筛（当「不设限」处理）。
        </p>
      </div>
      <p class="filter-hint">{{ FACET_NOTE }}</p>
      <p v-if="facetLoadFailed" class="filter-hint">{{ FACET_FAILED_NOTE }}</p>
      <p v-else-if="facetAllEmpty" class="filter-hint">{{ FACET_EMPTY_NOTE }}</p>
      <p v-if="facetOptions?.listTruncated" class="filter-hint">{{ FACET_LIST_NOTE }}</p>
      <p v-if="facetOptions?.metaTruncated" class="filter-hint">{{ FACET_META_TRUNCATED_NOTE }}</p>
    </div>

    <div class="filter-group">
      <h3 class="filter-group__title">排序</h3>
      <div class="filter-chips">
        <button
          v-for="opt in SORT_OPTIONS"
          :key="opt.value"
          class="filter-chip"
          :class="{ 'filter-chip--active': draft.sort.by === opt.value }"
          type="button"
          :aria-pressed="draft.sort.by === opt.value"
          @click="setSort(opt.value)"
        >
          {{ opt.label }}
        </button>
      </div>
      <div class="filter-chips filter-chips--secondary">
        <button
          class="filter-chip"
          :class="{ 'filter-chip--active': draft.sort.direction === 'asc' }"
          type="button"
          :aria-pressed="draft.sort.direction === 'asc'"
          @click="toggleDirection"
        >
          {{ draft.sort.direction === 'asc' ? '升序' : '降序' }}
        </button>
      </div>
      <p v-if="SORT_NOTES[draft.sort.by]" class="filter-hint">{{ SORT_NOTES[draft.sort.by] }}</p>
      <p v-if="keywordSortNote" class="filter-hint">{{ keywordSortNote }}</p>
    </div>

    <div class="filter-group">
      <div class="filter-group__head">
        <h3 class="filter-group__title">未生效的条件</h3>
        <button
          v-if="hasUnreadyFilter"
          class="filter-clear filter-clear--unready"
          type="button"
          @click="clearUnready"
        >
          清除
        </button>
      </div>

      <div class="filter-chips">
        <span class="filter-chip__legend">类型</span>
        <button
          v-for="kind in UNREADY_KINDS"
          :key="kind"
          class="filter-chip filter-chip--unready"
          :class="{ 'filter-chip--active': draft.mediaKind === kind }"
          type="button"
          disabled
          aria-disabled="true"
        >
          {{ MEDIA_TYPE_LABELS[kind] }}
        </button>
      </div>

      <p class="filter-hint">
        {{ hasUnreadyFilter ? '上面这些条件当前不参与筛选与排序。' : '' }}{{ UNREADY_NOTE }}
      </p>
    </div>

    <template #footer>
      <div class="filter-actions">
        <button class="btn btn--secondary btn--md" type="button" @click="reset">重置</button>
        <button class="btn btn--primary btn--md filter-actions__apply" type="button" @click="apply">
          应用{{ activeCount > 0 ? `（${activeCount}）` : '' }}
        </button>
      </div>
    </template>
  </BottomSheet>
</template>

<style scoped>
.filter-group + .filter-group {
  margin-top: var(--space-5);
}

.filter-group__head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--space-2);
  margin-bottom: var(--space-3);
}

.filter-group__title {
  font: var(--text-label-strong);
  color: var(--color-text-secondary);
}

/* 标题下方留白由 .filter-group 统一管，head 里不再叠一层 */
.filter-group > .filter-group__title {
  margin-bottom: var(--space-3);
}

.filter-clear {
  font: var(--text-caption);
  color: var(--color-brand-text);
}

.filter-chip__legend {
  align-self: center;
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.filter-chips {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}

.filter-chips--secondary {
  margin-top: var(--space-2);
}

/* 禁用区里「类型 / 年代 / 版本数」各占一行，行与行之间要能分开 */
.filter-chips + .filter-chips {
  margin-top: var(--space-2);
}

.filter-chip {
  position: relative;
  min-height: 36px;
  padding: 0 var(--space-3);
  border-radius: var(--radius-full);
  background-color: var(--color-bg-surface);
  border: 1px solid transparent;
  color: var(--color-text-secondary);
  font: var(--text-label-strong);
  transition: var(--transition-color);
}

/* 视觉 36，命中区补到 44（规范 §12.1） */
.filter-chip::after {
  content: '';
  position: absolute;
  inset: -4px 0;
}

.filter-chip--active {
  background-color: var(--color-brand-soft);
  border-color: var(--color-brand);
  color: var(--color-brand-text);
}

/* 禁用态保持可读：低对比但不消失，用户要能认出「这里本该有个条件」 */
.filter-chip--unready {
  opacity: 0.55;
  cursor: not-allowed;
}

.filter-hint {
  margin-top: var(--space-3);
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

/* 年代起止两个输入 + 当前生效值的读法：填错（非 1000–9999 的整数）时这里会回显「不限」，用户看得见 */
.filter-years {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.filter-years__input {
  flex: 1 1 0;
  min-width: 0;
  max-width: 120px;
  min-height: 40px;
  padding: 0 var(--space-3);
  border: 1px solid var(--border-default);
  border-radius: var(--radius-md);
  background-color: var(--color-bg-surface);
  color: var(--color-text-primary);
  font: var(--text-label-strong);
}

.filter-years__input:focus-visible {
  outline: 2px solid var(--color-brand);
  outline-offset: 1px;
}

.filter-years__sep {
  color: var(--color-text-tertiary);
}

.filter-years__state {
  margin-left: auto;
  font: var(--text-caption);
  color: var(--color-text-secondary);
}

/* 四维：每维一行（标签 + chips + 输入），行间距要让「哪几个 chip 属于哪一维」看得出来 */
.filter-facet + .filter-facet {
  margin-top: var(--space-4);
}

.filter-facet__count {
  margin-left: var(--space-1);
  color: var(--color-text-tertiary);
}

/* 与年代那两个输入同一款式，只是要容得下一个人名：不设 `max-width`，整行铺满 */
.filter-facet__input {
  margin-top: var(--space-2);
  width: 100%;
  min-height: 40px;
  padding: 0 var(--space-3);
  border: 1px solid var(--border-default);
  border-radius: var(--radius-md);
  background-color: var(--color-bg-surface);
  color: var(--color-text-primary);
  font: var(--text-label);
}

.filter-facet__input:focus-visible {
  outline: 2px solid var(--color-brand);
  outline-offset: 1px;
}

.filter-actions {
  display: grid;
  grid-template-columns: 1fr 2fr;
  gap: var(--space-3);
}

.filter-actions__apply {
  width: 100%;
}
</style>
