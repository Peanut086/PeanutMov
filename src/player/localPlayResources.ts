/**
 * 本地播放资源账本（PL-04 批次 C）
 *
 * Web 端放本地文件要先把整片读成 `Blob` 再 `URL.createObjectURL`，撤销句柄随 `PlaybackLocator`
 * 一起回来。此前播放页用两个模块级变量记它：
 *
 * ```ts
 * localBlobPendingRevoke = localBlobRevoke;   // 旧句柄挪个位置
 * localBlobRevoke = resolved.locator.revoke;  // 新句柄顶上来
 * ```
 *
 * 单槽挪单槽，第二次装配就会把第一批句柄挤掉（挤掉即没人再能撤销它），而"什么时候能收"这件事
 * 全靠调用顺序保证——`resolveEpisode` 在页面卸载后回来时，句柄甚至会被写进一个已经没人引用的
 * 变量里，播放页都销毁了，blob 还挂在进程上。
 *
 * 这里改成按批登记：登记只追加、不覆盖，销毁由 `DisposableScope` 统一负责，
 * 页面死后到达的登记当场释放。于是「不泄漏」是结构性质，不依赖调用顺序。
 */
import { DisposableScope } from '@/shared/DisposableScope';

export interface LocalPlayResources {
  /** 页面仍在（未 dispose）。装配回调用它判断「回来时这页还在不在」 */
  readonly alive: boolean;
  /** 仍存活的句柄数：泄漏断言在读。界面侧那个「清理缓存」出口没接，别当成已有消费者 */
  readonly live: number;
  /**
   * 记一笔撤销句柄。返回 `false` 表示页面已销毁、**已当场撤销**，
   * 调用方据此知道这一份资源不会上屏（不必再自己补一次 revoke）。
   */
  adopt(release: (() => void) | null | undefined): boolean;
  /** 换链路/重新起播前清空：作用域还活着，后续登记照常累积 */
  releaseAll(): void;
  /** 页面销毁：终态。之后再 `adopt` 一律当场撤销 */
  dispose(): void;
}

export function createLocalPlayResources(label = 'localPlayResources'): LocalPlayResources {
  const scope = new DisposableScope(label);
  let count = 0;
  const dec = () => {
    count -= 1;
  };
  return {
    get alive(): boolean {
      return !scope.disposed;
    },
    get live(): number {
      return count;
    },
    adopt(release): boolean {
      if (!release) return false;
      if (scope.disposed) {
        // 页面已经走了：这份资源永远不会有上屏的那一刻，就地撤销
        try {
          release();
        } catch {
          /* 撤销失败不值得抛 */
        }
        return false;
      }
      count += 1;
      scope.add(() => {
        dec();
        release();
      }, 'local-blob');
      return true;
    },
    releaseAll(): void {
      // 计数由每条目的 dec() 归零：DisposableScope 保证登记过的条目一定被执行（抛错也执行）
      scope.drain();
    },
    dispose(): void {
      scope.dispose();
    },
  };
}
