/**
 * HM-01：首页事件订阅生命周期
 *
 * 只锁住本地片库工作台改造新增的约束：setup 内注册的事件必须在组件卸载时释放。
 */
import { flushPromises, mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import { defineComponent, h, ref } from 'vue';

import { appEvents } from '@/services/events';
import { useEventSubscriptions } from '@/composables/useEventSubscriptions';

describe('useEventSubscriptions', () => {
  it('卸载后不再接收应用事件', async () => {
    const fired = ref(0);
    const Component = defineComponent({
      setup() {
        useEventSubscriptions((on) => {
          on('history:changed', () => {
            fired.value += 1;
          });
        });
        return () => h('div', String(fired.value));
      },
    });

    const wrapper = mount(Component);
    appEvents.emit('history:changed', { id: 'h1' });
    await flushPromises();
    expect(fired.value).toBe(1);

    wrapper.unmount();
    appEvents.emit('history:changed', { id: 'h1' });
    expect(fired.value).toBe(1);
  });
});
