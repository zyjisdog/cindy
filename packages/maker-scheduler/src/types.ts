import type { ScheduleWebhookSource } from './webhook-formats.js';

export type ScheduleKind = 'cron';
export type AgentKind = 'claude-code' | 'codex' | 'pi';
export type ScheduleAgentKind = AgentKind | 'acp';
export type ScheduleStatus = 'active' | 'paused' | 'expired';
export type ScheduleWorkspaceKind = 'project' | 'dialogue';
export type ScheduleExecutionMode = 'agent' | 'script';
export type ScriptCapability = 'github.read' | 'jira.read' | 'jira.comment' | 'sessions.dispatch' | 'feishu.read' | 'settings.read' | 'usage.read' | 'state.get' | 'state.set' | 'notify';

export const SCHEDULER_RUN_ID_VENDOR_OPTION = '__cindySchedulerRunId';

export type ScheduleFireSource = 'automatic' | 'run-now';

export type ScheduleRunPhase =
  | 'loading'
  | 'claiming'
  | 'persisting'
  | 'running'
  | 'queued'
  | 'cancelling'
  | 'finalizing';

export interface SchedulerInflightRun {
  scheduleId: string;
  scheduleName?: string;
  runId: string;
  source: ScheduleFireSource;
  executionMode?: ScheduleExecutionMode;
  startedAt: number;
  slotWaitMs?: number;
  phase: ScheduleRunPhase;
  lastProgressAt: number;
}

export interface SchedulerWaitingSchedule {
  scheduleId: string;
  scheduleName: string;
  waitingSince: number;
}

export interface SchedulerDeferredSchedule {
  scheduleId: string;
  scheduleName: string;
  targetSessionId?: string;
  count: number;
  firstAt: number;
  lastReason?: string;
}

export interface SchedulerRuntimeSnapshot {
  schedulerInstanceId: string;
  processId?: number;
  inFlight: number;
  slotsInUse: number;
  maxConcurrentRuns: number;
  inFlightRuns: SchedulerInflightRun[];
  waitingSchedules: SchedulerWaitingSchedule[];
  deferredSchedules?: SchedulerDeferredSchedule[];
}

export interface SchedulerInflightRunPolicy {
  runId: string;
  sessionId?: string;
  silenced: boolean;
}

export const SCRIPT_CAPABILITIES: readonly ScriptCapability[] = [
  'github.read',
  'jira.read',
  'jira.comment',
  'sessions.dispatch',
  'feishu.read',
  'settings.read',
  'usage.read',
  'state.get',
  'state.set',
  'notify',
];

export interface ScriptExecutionConfig {
  command: string;
  timeoutMs?: number;
  capabilities: ScriptCapability[];
}

/**
 * 运行方式。
 * - 'oneshot'（缺省）：到点冷启动跑一轮，跑完即止，既有行为；
 * - 'resident'：持续运行 —— 到点 / Webhook / 手动运行都变成「给常驻执行体投递
 *   一个事件」，执行体由运行器保活，跨触发保持内存状态。第一期仅限脚本执行
 *   （spec「准入条件」；AI 任务的执行体保活等对话型保温立项后再放开）。
 */
export type ScheduleLifecycle = 'oneshot' | 'resident';

/**
 * 系统挂起缺口阈值（ms）：tick 间隔超过它视为刚从睡眠恢复，先对齐活性再判超时。
 * 引擎与执行体监督器共用这一个来源，避免两边口径漂移。
 */
export const SCHEDULER_SUSPEND_GAP_MS = 30_000;

/** 持续运行阈值配置；全部可省，生效值按 {@link RESIDENT_CONFIG_DEFAULTS} 补齐。 */
export interface ScheduleResidentConfig {
  /** 心跳间隔（执行体 → 宿主）。 */
  heartbeatIntervalMs?: number;
  /** 心跳超时：连续缺席超过它即判失活。必须 ≥ heartbeatIntervalMs。 */
  heartbeatTimeoutMs?: number;
  /** 启动硬上限：握手 + 首个 ready 在它之内未完成即启动失败。 */
  startTimeoutMs?: number;
  /** 事件硬上限：单个事件的处理（含保证已启动）在它之内未完成即失败收尾。 */
  eventHardCapMs?: number;
  /** 停止宽限：放掉执行体时给它自行收尾的时间，超时后按进程树强杀。 */
  stopGraceMs?: number;
  /** 每小时自动重启上限，超过即熔断。 */
  maxRestartsPerHour?: number;
  /** 熔断冷却：熔断后至少等多久才允许再次自动拉起。 */
  breakerCooldownMs?: number;
  /** 常驻进程内存上限（RSS，MB），超限按失活处置。 */
  memoryLimitMb?: number;
}

/** 持续运行阈值默认值 —— 唯一事实来源；界面与 Agent 工具的「有效值」展示从这里读。 */
export const RESIDENT_CONFIG_DEFAULTS: Required<ScheduleResidentConfig> = {
  heartbeatIntervalMs: 10_000,
  heartbeatTimeoutMs: 60_000,
  startTimeoutMs: 15_000,
  eventHardCapMs: 300_000,
  stopGraceMs: 10_000,
  maxRestartsPerHour: 5,
  breakerCooldownMs: 1_800_000,
  memoryLimitMb: 256,
} as const;

/** 阈值字段清单与各自合法区间 —— 归一化与界面/工具校验共用同一份。 */
export const RESIDENT_CONFIG_KEYS = [
  'heartbeatIntervalMs',
  'heartbeatTimeoutMs',
  'startTimeoutMs',
  'eventHardCapMs',
  'stopGraceMs',
  'maxRestartsPerHour',
  'breakerCooldownMs',
  'memoryLimitMb',
] as const;

export type ScheduleResidentConfigKey = (typeof RESIDENT_CONFIG_KEYS)[number];

const RESIDENT_CONFIG_RANGES: Record<ScheduleResidentConfigKey, { min: number; max: number; integer?: true }> = {
  heartbeatIntervalMs: { min: 1_000, max: 600_000 },
  heartbeatTimeoutMs: { min: 5_000, max: 3_600_000 },
  startTimeoutMs: { min: 1_000, max: 600_000 },
  eventHardCapMs: { min: 5_000, max: 3_600_000 },
  stopGraceMs: { min: 1_000, max: 120_000 },
  maxRestartsPerHour: { min: 1, max: 60, integer: true },
  breakerCooldownMs: { min: 10_000, max: 86_400_000 },
  memoryLimitMb: { min: 32, max: 4_096, integer: true },
};

/** 按默认值补齐为生效配置 —— 所有消费方（引擎 / 界面 / Agent 工具）统一从这里读。 */
export function resolveResidentConfig(config?: ScheduleResidentConfig | null): Required<ScheduleResidentConfig> {
  return { ...RESIDENT_CONFIG_DEFAULTS, ...(config ?? {}) };
}

/** 两份生效配置是否完全一致（修改路径判断「阈值变了」用）。 */
export function residentConfigEquals(
  a: Required<ScheduleResidentConfig>,
  b: Required<ScheduleResidentConfig>,
): boolean {
  return RESIDENT_CONFIG_KEYS.every((key) => a[key] === b[key]);
}

/**
 * 归一化阈值配置：undefined = 未提供；null = 清空（JSON 边界）；对象逐键校验
 * 范围与相互约束，非法值抛错并指出字段，未知键忽略。与 normalizePreRunPlugin
 * 同风格（spec「阈值配置与默认值」）。
 */
export function normalizeScheduleResidentConfig(value: unknown): ScheduleResidentConfig | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid resident config: expected an object');
  }
  const input = value as Record<string, unknown>;
  const result: ScheduleResidentConfig = {};
  for (const key of RESIDENT_CONFIG_KEYS) {
    const raw = input[key];
    if (raw === undefined || raw === null) continue;
    if (typeof raw !== 'number' || !Number.isFinite(raw)) {
      throw new Error(`Invalid resident config: ${key} must be a finite number`);
    }
    const range = RESIDENT_CONFIG_RANGES[key];
    if (raw < range.min || raw > range.max || (range.integer && !Number.isInteger(raw))) {
      throw new Error(
        `Invalid resident config: ${key} must be between ${range.min} and ${range.max}${range.integer ? ' (integer)' : ''}`,
      );
    }
    (result as Record<string, number>)[key] = raw;
  }
  const resolved = resolveResidentConfig(result);
  if (resolved.heartbeatTimeoutMs < resolved.heartbeatIntervalMs) {
    throw new Error('Invalid resident config: heartbeatTimeoutMs must be >= heartbeatIntervalMs');
  }
  if (resolved.eventHardCapMs < resolved.startTimeoutMs) {
    // 相互约束（review P2-7 采纳）：启动等待预算必须落在单个事件硬上限之内，两类等待口径不能倒挂。
    throw new Error('Invalid resident config: eventHardCapMs must be >= startTimeoutMs');
  }
  return result;
}

/**
 * 归一化运行方式：undefined / null → 'oneshot'（既有行为不变）；只认两个合法
 * 值，其余抛错并指出字段（spec「运行方式与缺省」）。
 */
export function normalizeScheduleLifecycle(value: unknown): ScheduleLifecycle {
  if (value === undefined || value === null) return 'oneshot';
  if (value === 'oneshot' || value === 'resident') return value;
  throw new Error(`Invalid schedule lifecycle: ${String(value)}`);
}

/**
 * 'aborted': 用户暂停/删除计划，或调度器 stop（切账号/退出）主动中断。
 * 视为终态；落库时自带 readAt（不是用户要处理的失败，不产生未读红点）。
 * 'interrupted': app 关闭/崩溃时残留为 'running' 的 run，下次启动时由
 * Scheduler.start() 统一改写为本状态，区别于用户主动 abort。视为终态。
 * 'skipped': 前置检查脚本（preRunHook）exit 2 拦截，本轮未启动 agent。
 * 视为终态；落库时自带 readAt（生而已读，不产生未读红点）。
 */
export type RunStatus = 'running' | 'success' | 'failed' | 'aborted' | 'interrupted' | 'skipped';
export type JobType = 'prompt' | 'issue-triage';

export interface ScheduleNotifyConfig {
  desktop: boolean;
  feishu: boolean;
  wecomGroup?: boolean;
}

export const SCHEDULE_GROUP_DELIVERY_SENDERS = ['assistant', 'bot'] as const;
export type ScheduleGroupDeliverySender = (typeof SCHEDULE_GROUP_DELIVERY_SENDERS)[number];

export interface ScheduleGroupDelivery {
  groupId: string;
  threadRootId?: string;
  sender: ScheduleGroupDeliverySender;
  botId?: string;
  groupName?: string;
}

const GROUP_DELIVERY_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function normalizeScheduleGroupDelivery(value: unknown): ScheduleGroupDelivery | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid group delivery');
  const { groupId, threadRootId, sender, botId, groupName } = value as Record<string, unknown>;
  if (typeof groupId !== 'string' || !GROUP_DELIVERY_UUID_RE.test(groupId.trim())) {
    throw new Error('Invalid group delivery groupId');
  }
  if (!(SCHEDULE_GROUP_DELIVERY_SENDERS as readonly unknown[]).includes(sender)) {
    throw new Error('Invalid group delivery sender');
  }
  const normalizedThreadRootId =
    threadRootId === undefined || threadRootId === null || threadRootId === ''
      ? undefined
      : typeof threadRootId === 'string' && GROUP_DELIVERY_UUID_RE.test(threadRootId.trim())
        ? threadRootId.trim()
        : (() => {
            throw new Error('Invalid group delivery threadRootId');
          })();
  const normalizedBotId =
    sender === 'bot'
      ? typeof botId === 'string' && botId.trim().length > 0 && botId.trim().length <= 128
        ? botId.trim()
        : (() => {
            throw new Error('Invalid group delivery botId');
          })()
      : undefined;
  const normalizedGroupName =
    typeof groupName === 'string' && groupName.trim().length > 0
      ? groupName.trim().slice(0, 128)
      : undefined;
  return {
    groupId: groupId.trim(),
    ...(normalizedThreadRootId ? { threadRootId: normalizedThreadRootId } : {}),
    sender: sender as ScheduleGroupDeliverySender,
    ...(normalizedBotId ? { botId: normalizedBotId } : {}),
    ...(normalizedGroupName ? { groupName: normalizedGroupName } : {}),
  };
}

export interface ScheduleWebhookTrigger {
  endpointId: string;
  events?: string[];
  source?: ScheduleWebhookSource;
  maxRuns?: number;
}

export type ScheduleWebhookTriggerInput = Omit<ScheduleWebhookTrigger, 'endpointId' | 'maxRuns'> & {
  endpointId?: string;
  maxRuns?: number | null;
};

export interface ScheduleWebhookEvent {
  deliveryId: string;
  event: string;
  action?: string;
  repository?: string;
  number?: number;
  sender?: string;
  headSha?: string;
  conclusion?: string;
  receivedAt: number;
  source?: string;
  occurredAt?: number;
  subject?: string;
  fields?: Record<string, string | number | boolean>;
  fieldsTruncated?: true;
  omittedFields?: string[];
}

export interface PreRunHookConfig {
  command: string;
  timeoutMs?: number;
}

export const PRE_RUN_PLUGIN_FAILURE_ACTIONS = ['allow', 'skip', 'block'] as const;
export type PreRunPluginFailureAction = (typeof PRE_RUN_PLUGIN_FAILURE_ACTIONS)[number];

export interface PreRunPluginConfig {
  pluginId: string;
  onFailure: PreRunPluginFailureAction;
}

export function normalizePreRunPlugin(value: unknown): PreRunPluginConfig | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid pre-run plugin');
  const { pluginId, onFailure } = value as Record<string, unknown>;
  if (typeof pluginId !== 'string' || !pluginId.trim() || pluginId.length > 512) throw new Error('Invalid pre-run plugin id');
  if (!(PRE_RUN_PLUGIN_FAILURE_ACTIONS as readonly unknown[]).includes(onFailure)) throw new Error('Invalid pre-run plugin failure action');
  return { pluginId: pluginId.trim(), onFailure: onFailure as PreRunPluginFailureAction };
}

export type PreRunHookRunStatus = 'passed' | 'skipped' | 'failed' | 'timed_out' | 'aborted';

export type PreRunHookDecision = 'run' | 'skip' | 'block';

export interface PluginAutomationHostCheck {
  reason: 'HOST_VERIFIED' | 'HOST_NOT_SELECTED' | 'HOST_MISMATCH' | 'HOST_UNAVAILABLE' | 'HOST_LEASE_DENIED'
    | 'HOST_EXECUTION_TARGET_INVALID' | 'HOST_CONTEXT_CHANGED';
  attemptedDeviceId?: string;
  selectedDeviceName?: string | null;
  hostOnly?: true;
}

export interface PreRunHookRunResult {
  automationHost?: PluginAutomationHostCheck;
  checkSucceeded?: true;
  transientQuiet?: true;
  prCheckDiagnosis?: unknown;
  status: PreRunHookRunStatus;
  decision: PreRunHookDecision;
  exitCode: number | null;
  durationMs: number;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  timedOut: boolean;
  aborted: boolean;
  spawnError?: string;
  error?: string;
  missingPlugin?: PreRunHookMissingPlugin;
}

export interface PreRunHookMissingPlugin {
  ghostId: string;
  namespace?: string | null;
  pluginId?: string;
  name?: string;
  installed?: boolean;
}

export interface Schedule {
  id: string;
  name: string;
  prompt: string;
  jobType?: JobType;
  jobConfig?: string;
  source?: 'user' | 'project' | 'bot';
  projectConfigId?: string;
  kind: ScheduleKind;
  cronExpr: string;
  timezone: string;
  recurring: boolean;
  manual: boolean;
  intervalMs?: number;
  agentKind: ScheduleAgentKind;
  modelAgentKind?: ScheduleAgentKind;
  modelAgentDeviceId?: string;
  model?: string;
  providerId?: string;
  agentDeviceId?: string;
  effort?: string;
  modelGroup?: string;
  fastMode?: boolean | 'ultrafast';
  workspaceKind: ScheduleWorkspaceKind;
  workingDir?: string;
  inheritedProjectDir?: string;
  useWorktree: boolean;
  targetSessionId?: string;
  persistentSession?: boolean;
  silentWhenIdle?: boolean;
  executionMode?: ScheduleExecutionMode;
  scriptConfig?: ScriptExecutionConfig;
  /** 运行方式；缺省 = 'oneshot'（跑完即止，既有行为）。详见 ScheduleLifecycle。 */
  lifecycle?: ScheduleLifecycle;
  /** 持续运行阈值配置；undefined/null = 全部用默认值。详见 ScheduleResidentConfig。 */
  residentConfig?: ScheduleResidentConfig | null;
  /**
   * 前置检查脚本。undefined = 未配置，完全走原有流程（零行为变化）。
   * 详见 PreRunHookConfig。
   */
  /** null disables earlier command-based detection; absence preserves older schedules. */
  prTrigger?: import('./pr-trigger.js').SchedulePrTrigger | null;
  preRunHook?: PreRunHookConfig;
  webhookTrigger?: ScheduleWebhookTrigger;
  primaryHostKey?: string;
  preRunPlugin?: PreRunPluginConfig;
  groupDelivery?: ScheduleGroupDelivery;
  notify: ScheduleNotifyConfig;
  status: ScheduleStatus;
  createdAt: number;
  updatedAt: number;
  lastFiredAt?: number;
  scheduleRevision?: number;
  lastFinishedAt?: number;
  nextFireAt?: number;
  expireAt?: number;
}

export type ScheduleMutationGuard = Readonly<Schedule> & {
  effectiveWorkingDir?: string;
};

export interface ScheduleRunTrigger {
  kind: 'watch';
  source: string;
  detail?: string;
  reason?: 'reconcile';
}

export interface ScheduleClosureFailure {
  firedAt: number;
  errorCode: 'TASK_ACTION_AUTHORIZATION_EXPIRED';
  laterRunSucceeded: boolean;
}

export interface MrRunObservation {
  url: string;
  signature: string;
}

export interface ScheduleRun {
  feishuNeedsConfirmation?: boolean;
  groupNeedsConfirmation?: boolean;
  completionNotificationRequested?: boolean;
  mrObservation?: MrRunObservation;
  id: string;
  scheduleId: string;
  sessionId?: string;
  firedAt: number;
  finishedAt?: number;
  status: RunStatus;
  errorMsg?: string;
  failureRecovered?: boolean;
  costUsd?: number;
  estimatedValueUsd?: number;
  costMoney?: ScheduleRunMoney;
  estimatedValueMoney?: ScheduleRunMoney;
  estimatedValueAmounts?: ScheduleRunMoney[];
  totalTokens?: number;
  costAttribution?: 'exact' | 'direct' | 'mixed' | 'zero' | 'unavailable' | 'legacy';
  resultText?: string;
  preRunHookResult?: PreRunHookRunResult;
  triggerSource?: 'webhook' | 'pr-status' | 'pr-check';
  readAt?: number;
  heartbeatAt?: number;
}

export interface ScheduleRunMoney {
  amount: number;
  currency: 'CNY' | 'USD';
  approximate: boolean;
  kind: 'actual-cost' | 'value-estimate';
  estimateReasons?: Array<
    'fixed-fx' | 'legacy-usd' | 'subscription-value' | 'reference-price' | 'inferred-currency'
  >;
}

export interface CreateScheduleInput {
  name: string;
  prompt?: string;
  jobType?: JobType;
  jobConfig?: string;
  kind: ScheduleKind;
  cronExpr: string;
  timezone: string;
  recurring: boolean;
  manual?: boolean;
  intervalMs?: number;
  agentKind: ScheduleAgentKind;
  modelAgentKind?: ScheduleAgentKind;
  modelAgentDeviceId?: string;
  model?: string;
  providerId?: string;
  agentDeviceId?: string;
  effort?: string;
  modelGroup?: string;
  fastMode?: boolean | 'ultrafast';
  workspaceKind?: ScheduleWorkspaceKind;
  workingDir?: string;
  inheritedProjectDir?: string;
  useWorktree: boolean;
  targetSessionId?: string;
  persistentSession?: boolean;
  silentWhenIdle?: boolean;
  executionMode?: ScheduleExecutionMode;
  scriptConfig?: ScriptExecutionConfig | null;
  /** 运行方式；缺省 = 'oneshot'。详见 Schedule.lifecycle。 */
  lifecycle?: ScheduleLifecycle;
  /** 持续运行阈值配置；null/缺省 = 全部用默认值。详见 ScheduleResidentConfig。 */
  residentConfig?: ScheduleResidentConfig | null;
  /**
   * 前置检查脚本；undefined = 不启用。详见 PreRunHookConfig。
   * update patch 里允许显式传 null = 关闭并清空（跨 JSON 边界的调用方——MCP /
   * device-link——无法用“带 key 的 undefined”表达清列,null 是等价通道;
   * create 时 null 与 undefined 同义,引擎归一成 undefined）。
   */
  prTrigger?: import('./pr-trigger.js').SchedulePrTrigger | null;
  preRunHook?: PreRunHookConfig | null;
  webhookTrigger?: ScheduleWebhookTriggerInput | null;
  primaryHostKey?: string;
  preRunPlugin?: PreRunPluginConfig | null;
  groupDelivery?: ScheduleGroupDelivery | null;
  notify: ScheduleNotifyConfig;
  expireAt?: number | null;
}

export type UpdateScheduleInput = Partial<CreateScheduleInput>;

export interface ListFilter {
  status?: ScheduleStatus;
}

export type SchedulerEvent =
  | { type: 'fired'; scheduleId: string; runId: string; silent?: boolean }
  | { type: 'completed'; scheduleId: string; runId: string; sessionId: string; silenced?: boolean }
  | { type: 'failed'; scheduleId: string; runId: string; error: string; sessionId?: string; silenced?: boolean }
  | { type: 'silenced'; scheduleId: string; runId: string; sessionId: string }
  | { type: 'notified'; scheduleId: string; runId: string; sessionId: string }
  | { type: 'deferred'; scheduleId: string; runId: string; deferReason?: string; consecutiveDeferrals?: number }
  | {
      type: 'skipped';
      scheduleId: string;
      runId: string;
      sessionId: string;
      lastFiredAt?: number;
      lastFinishedAt?: number;
      nextFireAt?: number;
      preRunCheckSucceeded?: boolean;
    }
  | { type: 'session-bound'; scheduleId: string; runId: string; sessionId: string }
  | { type: 'changed'; scheduleId: string; projectTeammateIds?: string[] | null }
  | { type: 'runtime-state'; snapshot: SchedulerRuntimeSnapshot }
  | { type: 'read'; scheduleId: string }
  | { type: 'all-read' }
  | { type: 'ready' };

export type SchedulerEventType = SchedulerEvent['type'];

export type TemplateSource = 'builtin' | 'user' | 'project';

export interface TemplateParameter {
  key: string;
  label: string;
  type: 'string' | 'number' | 'boolean' | 'select';
  required: boolean;
  default?: string;
  options?: string[];
  placeholder?: string;
}

export interface TemplateCategory {
  id: string;
  name: string;
  order: number;
}

export type TemplateCapability = 'worktree' | 'pr' | 'web' | 'params';

export interface ScheduleTemplate {
  id: string;
  name: string;
  description: string;
  category: string;
  icon?: string;
  source: TemplateSource;

  prompt?: string;
  cronExpr?: string;
  timezone?: string;
  recurring?: boolean;
  agentKind?: AgentKind;
  model?: string;
  providerId?: string;
  effort?: string;
  fastMode?: boolean | 'ultrafast';
  useWorktree?: boolean;
  persistentSession?: boolean;
  silentWhenIdle?: boolean;
  notify?: ScheduleNotifyConfig;

  parameters?: TemplateParameter[];
  capabilities?: TemplateCapability[];

  createdAt?: number;
  updatedAt?: number;
}
