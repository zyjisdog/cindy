// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const routeState = vi.hoisted(() => ({
  bounds: {
    providerId: 'xd',
    agent: 'pi',
    model: 'test-model',
    defaultWindow: 200_000,
    maxWindow: 400_000,
  } as unknown,
}));
const limitState = vi.hoisted(() => ({
  view: {
    limit: null as number | null,
    isCustomized: false,
    loading: false,
    error: false,
  },
  setLimit: vi.fn(),
  reset: vi.fn(),
}));
vi.mock('../../../../shared/sessionContextWindow', () => ({
  resolveRouteContextWindowBounds: () => routeState.bounds,
}));
vi.mock('@/hooks/useProviders', () => ({ useProviders: () => ({ providers: [] }) }));
vi.mock('@/hooks/useModelContextLimit', () => ({
  useModelContextLimit: () => ({
    ...limitState.view,
    setLimit: limitState.setLimit,
    reset: limitState.reset,
  }),
}));
vi.mock('../botPronounContext', () => ({
  useBotTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params?.percent != null ? `${key}:${params.percent}` : key,
  }),
}));

import {
  BotContextWindowBudgetSetting,
  botContextWindowBudgetRowVisible,
} from '../BotContextWindowBudgetSetting';

const route = {
  harness: 'pi' as const,
  providerId: 'xd',
  model: 'test-model',
  effort: 'medium',
  fastMode: false,
};

function renderSetting(): string {
  render(<BotContextWindowBudgetSetting title="Buddy" route={route} />);
  return screen.getByRole('combobox').textContent ?? '';
}

async function choose(name: RegExp): Promise<void> {
  fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' });
  const option = await screen.findByRole('option', { name });
  fireEvent.keyDown(option, { key: 'Enter' });
  await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
}

beforeEach(() => {
  limitState.view = { limit: null, isCustomized: false, loading: false, error: false };
  limitState.setLimit.mockClear();
  limitState.reset.mockClear();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    'PointerEvent',
    class extends MouseEvent {
      pointerType: string;
      constructor(type: string, options: PointerEventInit = {}) {
        super(type, options);
        this.pointerType = options.pointerType ?? 'mouse';
      }
    },
  );
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => false);
  Element.prototype.releasePointerCapture = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('BotContextWindowBudgetSetting', () => {
  it('未设置模型级上限时显示目录默认档', () => {
    const text = renderSetting();
    expect(text).toContain('200K');
    expect(text).toContain('settings.providers.models.advanced.compaction.defaultBadge');
  });

  it('模型级上限不是预设档时如实显示该数值', () => {
    limitState.view = { limit: 300_000, isCustomized: true, loading: false, error: false };
    expect(renderSetting()).toContain('300K');
  });

  it('模型级上限恰好等于目录默认值时仍显示该数值，不显示为默认', () => {
    limitState.view = { limit: 200_000, isCustomized: true, loading: false, error: false };
    const text = renderSetting();
    expect(text).toContain('200K');
    expect(text).not.toContain('settings.providers.models.advanced.compaction.defaultBadge');
  });

  it('选择预设档时写入现有模型级上限', async () => {
    renderSetting();
    await choose(/300K/);
    expect(limitState.setLimit).toHaveBeenCalledExactlyOnceWith(300_000);
  });

  it('选回目录默认时清除模型级上限', async () => {
    limitState.view = { limit: 300_000, isCustomized: true, loading: false, error: false };
    renderSetting();
    await choose(/defaultBadge/);
    expect(limitState.reset).toHaveBeenCalledOnce();
  });

  it('保存失败时在行内提示', () => {
    limitState.view = { limit: 300_000, isCustomized: true, loading: false, error: true };
    render(<BotContextWindowBudgetSetting title="Buddy" route={route} />);
    expect(screen.getByRole('alert').textContent).toContain(
      'settings.providers.models.advanced.contextWriteFailed',
    );
  });

  it('解不出当前路由窗口时整行隐藏', () => {
    routeState.bounds = null;
    try {
      render(<BotContextWindowBudgetSetting title="Buddy" route={route} />);
      expect(screen.queryByRole('combobox')).toBeNull();
    } finally {
      routeState.bounds = {
        providerId: 'xd',
        agent: 'pi',
        model: 'test-model',
        defaultWindow: 200_000,
        maxWindow: 400_000,
      };
    }
  });

  it.each([
    { name: '本机可解析路由', bounds: 'ok', harness: 'pi', visible: true },
    { name: '解不出窗口', bounds: null, harness: 'pi', visible: false },
    { name: '插件引擎路由', bounds: 'ok', harness: 'acp', visible: false },
  ])('标题显隐与整行一致：$name', ({ bounds, harness, visible }) => {
    const saved = routeState.bounds;
    if (bounds === null) routeState.bounds = null;
    try {
      expect(
        botContextWindowBudgetRowVisible(
          { providers: [] },
          { ...route, harness: harness as 'pi' | 'acp' },
        ),
      ).toBe(visible);
    } finally {
      routeState.bounds = saved;
    }
  });
});
