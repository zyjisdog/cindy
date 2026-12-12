import { useMemo } from 'react';

import { formatTokenCount } from '@/components/status/ContextCapacityRing';
import { Select } from '@/components/ui/select';
import { SettingsRow } from '@/components/ui/settings-rows';
import { useModelContextLimit } from '@/hooks/useModelContextLimit';
import { useProviders } from '@/hooks/useProviders';
import type { BotModelRoute } from '../../../shared/botModelChain';
import {
  buildContextWindowBudgetOptions,
  contextWindowBudgetTierPercent,
  resolveContextWindowBudgetBase,
} from '../../../shared/sessionContextWindowBudget';
import { resolveRouteContextWindowBounds } from '../../../shared/sessionContextWindow';
import { useBotTranslation } from './botPronounContext';

const FOLLOW_DEFAULT_VALUE = 'default';

function positive(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : null;
}

function routeMakerAgent(route: BotModelRoute | null) {
  if (!route || route.harness === 'acp' || route.agentDeviceId) return null;
  return route.harness === 'claude' ? 'claude-code' : route.harness;
}

export function botContextWindowBudgetRowVisible(
  catalog: Parameters<typeof resolveRouteContextWindowBounds>[0],
  route: BotModelRoute | null,
): boolean {
  const makerAgent = routeMakerAgent(route);
  if (!makerAgent || !route?.model) return false;
  return (
    resolveRouteContextWindowBounds(
      catalog,
      makerAgent,
      route.providerId ?? null,
      route.model,
    ) !== null
  );
}

export function BotContextWindowBudgetSetting({
  title,
  route,
  searchAction = 'Sets the context limit of this buddy’s model; the same setting is available under Providers → model → Advanced',
  disabled = false,
}: {
  title?: string;
  route: BotModelRoute | null;
  searchAction?: string;
  disabled?: boolean;
}) {
  const { t } = useBotTranslation();
  const { providers } = useProviders();
  const makerAgent = routeMakerAgent(route);
  const providerId = route?.providerId ?? null;
  const model = route?.model ?? null;
  const bounds = useMemo(
    () =>
      makerAgent && model
        ? resolveRouteContextWindowBounds({ providers }, makerAgent, providerId, model)
        : null,
    [providers, makerAgent, providerId, model],
  );
  const limitProviderId = bounds?.providerId ?? providerId;
  const modelLimitView = useModelContextLimit(
    makerAgent && model && limitProviderId
      ? { agent: makerAgent, providerId: limitProviderId, modelId: model }
      : null,
  );
  const defaultWindow = positive(bounds?.defaultWindow);
  const maxWindow = positive(bounds?.maxWindow);
  const options = useMemo(
    () =>
      defaultWindow === null
        ? []
        : buildContextWindowBudgetOptions({ defaultWindow, maxWindow }),
    [defaultWindow, maxWindow],
  );
  if (defaultWindow === null || options.length === 0) return null;

  const stored = modelLimitView.isCustomized ? positive(modelLimitView.limit) : null;
  const tierBase = resolveContextWindowBudgetBase({ defaultWindow, maxWindow });
  const selectOptions = options.map((option) => {
    if (option.kind === 'default') {
      return {
        value: FOLLOW_DEFAULT_VALUE,
        label: `${formatTokenCount(option.tokens)} · ${t('settings.providers.models.advanced.compaction.defaultBadge')}`,
      };
    }
    const tokens = formatTokenCount(option.tokens);
    const percent = contextWindowBudgetTierPercent(option.tokens, tierBase);
    return {
      value: String(option.tokens),
      label:
        percent === null
          ? tokens
          : `${t('ccAgent.contextWindowBudget.optionPercent', { percent })} · ${tokens}`,
    };
  });
  if (stored !== null && !selectOptions.some((option) => option.value === String(stored))) {
    selectOptions.push({ value: String(stored), label: formatTokenCount(stored) });
  }
  const value = stored === null ? FOLLOW_DEFAULT_VALUE : String(stored);

  return (
    <SettingsRow
      title={title ?? t('settings.providers.models.advanced.contextLimit')}
      hint={
        modelLimitView.error ? (
          <span role="alert" className="text-[var(--text-danger)]">
            {t('settings.providers.models.advanced.contextWriteFailed')}
          </span>
        ) : undefined
      }
      wrap
      trailing={
        <Select
          data-settings-search-action={searchAction}
          label={t('settings.providers.models.advanced.contextLimit')}
          value={value}
          options={selectOptions}
          disabled={disabled || modelLimitView.loading}
          width="sm"
          onValueChange={(next) => {
            if (next === FOLLOW_DEFAULT_VALUE) modelLimitView.reset();
            else modelLimitView.setLimit(Number(next));
          }}
        />
      }
    />
  );
}
