/* ---------- 错误 ---------- */
export type ErrorCode =
  | 'E_UNKNOWN'
  | 'E_NETWORK'
  | 'E_TIMEOUT'
  | 'E_ABORTED'
  | 'E_HTTP_400'
  | 'E_HTTP_401'
  | 'E_HTTP_403'
  | 'E_HTTP_404'
  | 'E_HTTP_429'
  | 'E_HTTP_5XX'
  | 'E_AUTH'
  | 'E_PARSE'
  | 'E_INVALID_INPUT'
  | 'E_NOT_FOUND'
  | 'E_NOT_IMPLEMENTED'
  | 'E_SOURCE_DISABLED'
  | 'E_SOURCE_UNAVAILABLE'
  /**
   * P1-3：「源正忙」独立成一档。
   *
   * 之前它和真正的死源共用 `E_SOURCE_UNAVAILABLE`，于是被下游当成同一件事处理：
   * 即时重试第二次（同一个 jar 仍然忙，只是把原生池越占越满）、换线路（换的是同源的另一条线，
   * 还是同一个爬虫实例）、以及线路健康计一次失败（连败 2 次就把好线路判死）。
   */
  | 'E_SOURCE_BUSY'
  | 'E_NO_PLAY_URL'
  | 'E_NETDISK_LOGIN_REQUIRED'
  | 'E_UNSUPPORTED_FORMAT'
  | 'E_DRM_PROTECTED'
  | 'E_DECODE'
  | 'E_LOCAL_STALL'
  /** FIX-PLAY-C1：本地文件解码失败（复位跳过后仍失败归此码），指引重新下载而非换线路 */
  | 'E_LOCAL_CORRUPT'
  | 'E_INVALID_STATE'
  | 'E_STORAGE_QUOTA'
  | 'E_FILE_MISSING'
  /** DL-P0-1：本地文件路径超出文件系统上限（ENAMETOOLONG），同一条 ID 重试必然再失败 */
  | 'E_NAME_TOO_LONG'
  /**
   * IM-01：本地目录根的授权不成立（用户没给 / 系统已撤销 / Web 端句柄权限掉了）。
   *
   * 不进 `RETRYABLE_CODES`：这类失败只有用户动手重新授权才能恢复，给「重试」按钮
   * 只是让他再撞一次同一堵墙。界面该给的是「去授权」。
   * 与 `E_NETDISK_LOGIN_REQUIRED` 的区别是主体：那句话说的是「账号没登录」，这里说的是
   * 「这台设备没有读这个目录的资格」，账号体系帮不上忙。
   */
  | 'E_PERMISSION_REQUIRED'
  /**
   * IM-01：授权还在，但根目录本身取不到（卷被卸载、SD 卡被拔、外部存储变成
   * `unmounted` / MIME 类型异常）。与 `E_PERMISSION_REQUIRED` 分开是因为下一步动作不同：
   * 前者是「重新授权」，这里是「把盘插回来 / 换位置」。同样不可自动重试。
   */
  | 'E_ROOT_UNAVAILABLE'
  /**
   * IM-01：文件相对根目录的路径已经不存在（改名、移走、跨设备搬过）。
   *
   * 不是 `E_FILE_MISSING` 的子情形：`E_FILE_MISSING` 的文案指向「重新下载这一集」，
   * 而本地导入的片子没有「重新下载」这条路，只有「重新扫描这个目录」。
   * 三个码各自对应一个用户动作，所以这里补码而不是补 `reason`（对比
   * `UnsupportedFormatReason` 那一族——四成因共用一个码是因为它们的动作本来就一样）。
   */
  | 'E_FILE_MOVED'
  /** DL-P0-2：线路分片内容高度重复（占位/循环片段），落盘也无可看内容 */
  | 'E_FAKE_SOURCE_CONTENT'
  | 'E_DB'
  | 'E_VERSION_UNSUPPORTED'
  | 'E_CANCELED'
  | 'E_KEYWORD_IGNORED';

/**
 * OPT-26（P0-②-1）：`E_UNSUPPORTED_FORMAT` 的真实成因。
 *
 * 这个码在代码里有 4 个完全不同的来源：爬虫返回磁力链接、源给的是 DASH(`.mpd`) 清单、
 * 地址协议根本不是 http、`<video>` 报 `MEDIA_ERR_SRC_NOT_SUPPORTED`（格式/编码/域名不支持）。
 * 只有第一种该给「用外部应用打开」，但下游此前一律按码分类，于是后三种都套上了种子的文案——
 * 真机那条「格式不支持 + 本 App 不做种子下载」（明细里根本没有 magnet:）就是这么来的。
 * 码不够用时必须补子原因，而不是再造一个码：文案、动作、外部出口三样都按成因分档。
 */
export type UnsupportedFormatReason =
  | 'magnet_link'
  | 'dash_manifest'
  | 'protocol_unsupported'
  | 'player_capability'
  /**
   * PL-03 批次 C：容器解开了，里面那路编码本机没有解码器（原生 `ERROR_CODE_DECODER_INIT_FAILED`
   * / `ERROR_CODE_AUDIO_TRACK_INIT_FAILED`）。
   *
   * 与 `player_capability` 的分工：那一档是内置内核泛泛一句 `MEDIA_ERR_SRC_NOT_SUPPORTED`，
   * 成因可能是封装、编码，也可能地址回来的压根不是媒体流；这一档是原生点名的解码器创建失败，
   * 结论更硬，处置也从「换个内核试试」变成「换一个编码版本」。
   */
  | 'codec_unsupported'
  /**
   * PL-03 批次 B：容器这一层就没有解封装器（本地库里的 AVI/WMV，或网页端拿到的裸 TS）。
   *
   * 与 `player_capability` 的区别是**换个内核也不一定有**：后者是「这台机器的播放器不行」，
   * 前者是「这个封装格式此处根本解不开」，处置动作因此不同（换版本/转封装，而不是重试原生）。
   */
  | 'container_unsupported'
  /**
   * MuMu 验收 D3：起播前能力探测发现目标根本不是视频（HTML 错误页、纯文本等）。
   *
   * 与 `container_unsupported` 必须分开：后者的处置里含「转封装成 MP4」，对一个网页文件
   * 说转封装是答非所问——这一档的正确处置只有换回真实视频的版本/来源。
   */
  | 'not_video_content';

export interface AppErrorShape {
  code: ErrorCode;
  message: string;
  detail: string | null;
  retryable: boolean;
  httpStatus: number | null;
  /** OPT-26（P0-②-1）：同码不同成因时带上；只有 `E_UNSUPPORTED_FORMAT` 这一族在用 */
  reason?: UnsupportedFormatReason | null;
  /**
   * OPT-26（P0-③-2）：闸门多久后放行（毫秒），来自 `SpiderAdapter` 的真实占用读数。
   *
   * 只在 `E_SOURCE_BUSY` 上有值。界面对它做两件事：倒计时期间禁用重试按钮、归零时自动重试一次。
   * 「源正忙」此前是一句没有出口的话——用户只能反复点，而每次点只会挤同一个爬虫实例。
   */
  retryAfterMs?: number | null;
}
