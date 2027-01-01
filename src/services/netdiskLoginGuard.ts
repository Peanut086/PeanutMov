/**
 * 网盘登录失败后的平台自检。
 *
 * 检查顺序固定：存储权限 → 能否确认平台 → 该平台凭据读取结果。
 * 成果分五态：没有权限 / 平台未知 / 未保存 / 读取失败 / 已保存但源仍未通过。
 * 「已保存」只证明本地有凭据，不代表账号一定有效；是否可用仍由下一次真实取址判断。
 */
import { Netdisk, hasAllFilesAccess } from '@/native/netdiskPlugin';
import { netdiskPlatformName } from '@/services/netdiskPlatforms';

export type NetdiskLoginCheckStatus =
  | 'no-access'
  | 'unknown-platform'
  | 'not-saved'
  | 'read-error'
  | 'saved';

export interface NetdiskLoginDiagnosis {
  status: NetdiskLoginCheckStatus;
  platformKey: string | null;
  platformName: string | null;
}

export async function diagnoseNetdiskLogin(platformKey: string | null): Promise<NetdiskLoginDiagnosis> {
  const platformName = netdiskPlatformName(platformKey);
  const base = { platformKey, platformName };

  const hasAccess = await hasAllFilesAccess();
  if (!hasAccess) return { ...base, status: 'no-access' };
  if (!platformKey) return { ...base, status: 'unknown-platform' };

  try {
    const result = await Netdisk.readCookieFile({ platform: platformKey });
    if (!result.success) return { ...base, status: 'read-error' };
    if (!result.exists || !result.content) return { ...base, status: 'not-saved' };
    return { ...base, status: 'saved' };
  } catch {
    return { ...base, status: 'read-error' };
  }
}

export interface NetdiskLoginPrompt {
  title: string;
  message: string;
  confirmText: string;
}

/** 各诊断状态对应的用户可行动提示；`saved` 只说明本地有凭据，不能断言账号有效 */
export function describeNetdiskLoginFailure(diagnosis: NetdiskLoginDiagnosis): NetdiskLoginPrompt {
  const name = diagnosis.platformName ?? '网盘';
  switch (diagnosis.status) {
    case 'no-access':
      return {
        title: '存储权限缺失',
        message: 'App 没有「所有文件访问」权限，网盘凭据文件无法被爬虫源读取。是否前往授权？授权后需重新打开 App。',
        confirmText: '去授权',
      };
    case 'unknown-platform':
      return {
        title: '无法确认该线路使用的网盘',
        message: '这条线路可能聚合了多个网盘或未标注平台，无法判断该用哪个网盘的登录态。可前往网盘设置查看，或切换线路后再试。',
        confirmText: '去网盘设置',
      };
    case 'not-saved':
      return {
        title: `${name}未登录`,
        message: `播放这条线路需要先登录${name}，是否前往登录？`,
        confirmText: '去登录',
      };
    case 'read-error':
      return {
        title: '网盘登录信息读取失败',
        message: `无法读取已保存的${name}登录信息，可能是文件损坏或存储不可用。是否前往重新保存？`,
        confirmText: '去处理',
      };
    case 'saved':
      return {
        title: `${name}登录态可能已失效`,
        message: `本地已保存${name}登录信息，但这条线路仍无法取到播放地址，可能是登录态已过期。是否前往重新登录？`,
        confirmText: '去登录',
      };
  }
}
