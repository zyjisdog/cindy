import { isGitlabMrTriggerUrl, normalizePrTrigger, schedulePrTriggers } from '../pr-trigger.js';
import { EventEmitter } from 'node:events';
import type {
  Schedule,
  ScheduleRun,
  ScheduleClosureFailure,
  CreateScheduleInput,
  UpdateScheduleInput,
  ListFilter,
  SchedulerEvent,
  ScheduleFireSource,
  SchedulerInflightRun,
  SchedulerInflightRunPolicy,
  SchedulerRuntimeSnapshot,
  SchedulerWaitingSchedule,
  ScheduleRunPhase,
  ScriptCapability,
  ScriptExecutionConfig,
  PreRunHookRunResult,
  PreRunPluginConfig,
  ScheduleMutationGuard,
  ScheduleWebhookTrigger,
  ScheduleWebhookTriggerInput,
  ScheduleRunTrigger,
} from '../types.js';
import {
  normalizePreRunPlugin,
  normalizeScheduleGroupDelivery,
  normalizeScheduleLifecycle,
  normalizeScheduleResidentConfig,
  resolveResidentConfig,
  residentConfigEquals,
  normalizeScheduleGroupDelivery,
  SCRIPT_CAPABILITIES,
  SCHEDULER_SUSPEND_GAP_MS,
} from '../types.js';
import {
  isTransientPrecheckHookFailure,
  shouldEscalateTransientPrecheckFailure,
} from '../precheck-transient.js';
import { isLegalPhaseTransition } from './attemptLifecycle.js';
import type { ScheduleStorage } from '../interfaces/schedule-storage.js';
import { ScheduleQueueInterruptedError, TASK_MOVING_DEFER_REASON } from '../interfaces/schedule-runner.js';
import type {
  ChildRunInput,
  FireContext,
  PreRunHookCompletionOutcome,
  ScheduleRunner,
} from '../interfaces/schedule-runner.js';
import type { Clock } from '../interfaces/clock.js';
import type { Logger } from '../interfaces/logger.js';
import { nextCronOrMonthlyFire } from './monthlyClamp.js';
import { GITHUB_APP_EVENTS, isManagedWebhookSource, normalizeScheduleWebhookSource, sameManagedWebhookScope } from '../webhook-formats.js';

function nextIntervalFire(baseMs: number, intervalMs: number, now: number): number {
  const planned = baseMs + intervalMs;
  if (planned > now) return planned;
  const skippedCycles = Math.floor((now - planned) / intervalMs) + 1;
  return planned + skippedCycles * intervalMs;
}

const OVERDUE_PHASE_PRESERVE_MS = 30_000;

function expireWriteKey(scheduleId: string): string {
  return `expire-write:${scheduleId}`;
}

function guardReadKey(scheduleId: string): string {
  return `guard-read:${scheduleId}`;
}

function expiryReadKey(scheduleId: string): string {
  return `expiry-read:${scheduleId}`;
}

function replanKey(scheduleId: string): string {
  return `replan:${scheduleId}`;
}

const SWEEP_REQUEST_KEY = 'sweep';

function sameSingleWatchedPr(schedule: Schedule, trigger?: ScheduleRunTrigger): boolean {
  if (trigger?.kind !== 'watch' || trigger.source !== 'pr-status' || !trigger.detail) return false;
  if (schedule.webhookTrigger) return false;
  const watched = schedulePrTriggers(schedule);
  return watched.length === 1 && watched[0]!.url.toLowerCase() === trigger.detail.toLowerCase();
}

function collectExemptRunIds(opts?: { exemptRunId?: string; exemptRunIds?: readonly string[] }): ReadonlySet<string> {
  const exempt = new Set<string>();
  if (opts?.exemptRunId) exempt.add(opts.exemptRunId);
  if (opts?.exemptRunIds) {
    for (const runId of opts.exemptRunIds) {
      if (runId) exempt.add(runId);
    }
  }
  return exempt;
}

function stableJson(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).filter((key) => record[key] !== undefined).sort().map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(',')}}`;
}

function assertScheduleMutationGuard(expected: ScheduleMutationGuard | undefined, current: Schedule): void {
  if (!expected) return;
  const expectedSchedule = { ...expected };
  delete expectedSchedule.effectiveWorkingDir;
  if (stableJson(expectedSchedule) !== stableJson(current)) {
    throw new Error('Schedule changed; refresh before executing the approved action');
  }
}

const SCRIPT_CAPABILITY_SET: ReadonlySet<ScriptCapability> = new Set(SCRIPT_CAPABILITIES);

export interface RunNowOptions {
  deferToCaller?: boolean;
  internalRoutine?: true;
  canDispatch?: () => boolean;
  expectedSchedule?: ScheduleMutationGuard;
  webhook?: FireContext['webhook'];
  trigger?: ScheduleRunTrigger;
  mrObservation?: ScheduleRun['mrObservation'];
  onRunCreated?: () => Promise<void>;
}

const WEBHOOK_EVENT_NAME = /^[A-Za-z0-9_.:-]{1,100}$/;

const WEBHOOK_MAX_RUNS_LIMIT = 1_000;

function normalizeWebhookMaxRuns(
  value: number | null | undefined,
  existing: number | undefined,
): number | undefined {
  if (value === undefined) return existing;
  if (value === null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > WEBHOOK_MAX_RUNS_LIMIT) {
    throw new Error(`invalid webhook maxRuns: must be an integer between 1 and ${WEBHOOK_MAX_RUNS_LIMIT}`);
  }
  return value;
}

function normalizeWebhookTrigger(
  input: ScheduleWebhookTriggerInput | null | undefined,
  existing: ScheduleWebhookTrigger | undefined,
  generateId: () => string,
): ScheduleWebhookTrigger | undefined {
  if (!input) return undefined;
  const events = Array.from(new Set((input.events ?? []).map((name) => name.trim()).filter(Boolean)));
  if (events.length > 32 || events.some((name) => !WEBHOOK_EVENT_NAME.test(name))) {
    throw new Error('invalid webhook event filter');
  }
  const source = input.source === undefined ? existing?.source : normalizeScheduleWebhookSource(input.source);
  if (source?.preset === 'github-app' && events.some(name =>
    !(GITHUB_APP_EVENTS as readonly string[]).includes(name.split('.')[0]!))) {
    throw new Error('unsupported GitHub App event filter');
  }
  if (source?.preset === 'plugin' && events.length) throw new Error('plugin events choose event types per plugin source');
  const maxRuns = normalizeWebhookMaxRuns(input.maxRuns, existing?.maxRuns);
  const managedScopeChanged = existing && (isManagedWebhookSource(source) || isManagedWebhookSource(existing.source))
    && !sameManagedWebhookScope({ source, events }, existing);
  return {
    endpointId: !managedScopeChanged && existing?.endpointId || generateId(),
    ...(events.length ? { events } : {}),
    ...(source ? { source } : {}),
    ...(maxRuns !== undefined ? { maxRuns } : {}),
  };
}

function normalizeScriptConfig(
  config: ScriptExecutionConfig | null | undefined,
): ScriptExecutionConfig | undefined {
  if (!config) return undefined;
  const command = config.command.trim();
  const capabilities = Array.from(
    new Set(
      config.capabilities.filter((capability): capability is ScriptCapability =>
        SCRIPT_CAPABILITY_SET.has(capability),
      ),
    ),
  );
  const timeoutMs =
    typeof config.timeoutMs === 'number' && Number.isFinite(config.timeoutMs) && config.timeoutMs > 0
      ? Math.floor(config.timeoutMs)
      : undefined;
  return { command, capabilities, ...(timeoutMs ? { timeoutMs } : {}) };
}

const PLUGIN_ENGINE_PROVIDER_PREFIX = 'acp-plugin:';

function validateScheduleExecutionShape(
  schedule: Pick<Schedule, 'primaryHostKey' | 'lifecycle' | 'agentKind' | 'executionMode' | 'scriptConfig' | 'workspaceKind' | 'workingDir' | 'useWorktree' | 'targetSessionId' | 'persistentSession' | 'prompt' | 'silentWhenIdle' | 'modelAgentKind' | 'modelAgentDeviceId' | 'agentDeviceId' | 'model' | 'providerId' | 'webhookTrigger' | 'prTrigger' | 'recurring' | 'manual' | 'preRunHook' | 'preRunPlugin'>,
  opts: { checkAgentPrompt: boolean; residentSupported?: boolean; residentReleaseSupported?: boolean } = {
    checkAgentPrompt: true,
  },
): void {
  const modelDeviceId = schedule.modelAgentDeviceId ?? schedule.agentDeviceId;
  if (schedule.primaryHostKey && (modelDeviceId || (schedule.targetSessionId && !schedule.persistentSession))) {
    throw new Error('Choose a model on the tidy-up host and run it in its own task.');
  }
  // 持续运行第一期只支持脚本执行：脚本本来就只在本机项目工作区跑，也不挑模型。
  // AI 任务的执行体在两次触发之间如何保活，等对话型保温立项后再放开（spec「准入条件」）。
  if (schedule.lifecycle === 'resident') {
    // 本宿主没装持续运行执行体（runner 未接线）：拒绝准入，别让任务落库成一条永远
    // 等不到执行体的 active 行——UI 会显示「在保」而实际什么都没跑
    // （codex r19 P2）。只在「进入 resident」时判：已经落库的 resident 分配仍可改名、
    // 改 cadence 或切回一次性，不会因为宿主降级就锁死编辑。
    if (opts.residentSupported === false) {
      throw new Error('Resident schedules are not available on this host');
    }
    if (opts.residentReleaseSupported === false) {
      // 只有 ensure 钩子而没有 release 钩子：暂停/删除/停止时本引擎没有清理目标，
      // 保活中的执行体会被丢在外面跑（codex r20 P2）。准入必须两端齐备。
      throw new Error('Resident schedules are not available on this host');
    }
    if ((schedule.executionMode ?? 'agent') !== 'script') {
      throw new Error('Resident schedules require script execution mode');
    }
    if (schedule.workspaceKind !== undefined && schedule.workspaceKind !== 'project') {
      throw new Error('Resident schedules must use the project workspace');
    }
    if (schedule.preRunHook || schedule.preRunPlugin) {
      throw new Error('Resident schedules cannot use pre-run checks');
    }
  }
  // 一次事件就会把定时的一次性任务用完。手动任务的 recurring 不参与调度，不受此限。
  if (schedule.prTrigger && schedule.webhookTrigger) throw new Error('Choose a PR trigger or a Webhook trigger');
  if (isGitlabMrTriggerUrl(schedule.prTrigger?.url) && (schedule.manual || !schedule.recurring)) {
    throw new Error('Invalid GitLab MR trigger: use recurring=true and manual=false for timed status checks.');
  }
  if ((schedule.webhookTrigger || schedule.prTrigger) && !schedule.recurring && !schedule.manual) {
    throw new Error('webhook trigger requires a recurring schedule');
  }
  if (schedule.modelAgentDeviceId === '' && (schedule.targetSessionId || schedule.persistentSession) &&
    (schedule.executionMode ?? 'agent') === 'agent' &&
    (!schedule.modelAgentKind || !schedule.model?.trim())) {
    throw new Error('Explicit scheduled Agent location for a bound task requires a Harness and model');
  }
  if (schedule.modelAgentDeviceId !== undefined && (
    typeof schedule.modelAgentDeviceId !== 'string' ||
    (schedule.modelAgentDeviceId !== '' && (!/^[A-Za-z0-9_.:-]{1,128}$/.test(schedule.modelAgentDeviceId) ||
      !schedule.modelAgentKind || !schedule.model?.trim() || !schedule.providerId?.trim()))
  )) throw new Error('Scheduled remote model selection requires a device, Harness, model and provider');
  if (schedule.modelAgentKind != null) {
    if (!['claude-code', 'codex', 'pi', 'acp'].includes(schedule.modelAgentKind) || !schedule.model?.trim()) {
      throw new Error('Explicit scheduled model Harness requires a supported Harness and model');
    }
  }
  if (schedule.agentKind === 'acp' || schedule.modelAgentKind === 'acp') {
    const boundTask = Boolean(schedule.targetSessionId);
    const boundFollowsOwnTask = boundTask && !schedule.modelAgentKind && !schedule.model?.trim();
    const boundBuiltinOverride = boundTask && schedule.modelAgentKind != null && schedule.modelAgentKind !== 'acp';
    if (!boundFollowsOwnTask && !boundBuiltinOverride) {
      if (schedule.modelAgentKind !== 'acp' || (!boundTask && schedule.agentKind !== 'acp')) {
        throw new Error('A plugin engine schedule must choose the plugin engine as its model');
      }
      if (!schedule.providerId?.startsWith(PLUGIN_ENGINE_PROVIDER_PREFIX)
        || schedule.providerId.length <= PLUGIN_ENGINE_PROVIDER_PREFIX.length) {
        throw new Error('A plugin engine schedule needs providerId acp-plugin:<plugin>:<harness>');
      }
      if ((schedule.executionMode ?? 'agent') !== 'agent') {
        throw new Error('Script schedules cannot use a plugin engine');
      }
    }
  }
  if (schedule.agentDeviceId !== undefined) {
    if (typeof schedule.agentDeviceId !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(schedule.agentDeviceId)) {
      throw new Error('agentDeviceId must be a valid device id');
    }
    if (schedule.modelAgentDeviceId === undefined && (schedule.executionMode ?? 'agent') === 'script') {
      throw new Error('script execution does not support agentDeviceId');
    }
    if (schedule.modelAgentDeviceId === undefined && !schedule.model?.trim()) {
      throw new Error('agentDeviceId requires an explicit model');
    }
  }
  if ((schedule.executionMode ?? 'agent') !== 'script') {
    if (opts.checkAgentPrompt && !schedule.prompt?.trim()) {
      throw new Error('invalid schedule: prompt is required for agent execution mode');
    }
    return;
  }
  if (schedule.modelAgentDeviceId) {
    throw new Error('script execution does not support remote model sources; select a local model before switching modes');
  }
  if (!schedule.scriptConfig?.command.trim()) {
    throw new Error('script execution requires a non-empty command');
  }
  if (schedule.workspaceKind !== 'project' || !schedule.workingDir?.trim()) {
    throw new Error('script execution requires a local project workspace');
  }
  if (schedule.useWorktree || schedule.persistentSession) {
    throw new Error('script execution does not support worktrees or persistent sessions');
  }
  if (schedule.silentWhenIdle) {
    throw new Error('script execution does not support silentWhenIdle');
  }
}

export interface SchedulerOptions {
  storage: ScheduleStorage;
  runner: ScheduleRunner;
  captureFireContext?: () => () => void;
  createBackgroundInterval?: (callback: () => void, delayMs: number) => ReturnType<typeof setInterval>;
  canTick?: () => boolean;
  assertScheduleAvailable?: (schedule: Schedule) => void;
  assertMutationAdmitted?: () => void;
  noteMutationCommitted?: () => void;
  beforeAutomaticTimers?: (active: Iterable<Schedule>) => Promise<void>;
  canManageAutomaticSchedule?: (schedule: Schedule) => boolean;
  clock?: Clock;
  logger?: Logger;
  tickIntervalMs?: number;
  generateId?: () => string;
  isManagedWorkspaceDir?: (dir: string) => boolean;
  resolvePreRunPlugin?: (pluginId: string) => string;
  validateModelSelection?: (schedule: Schedule, previous?: Schedule) => Promise<void>;
  validateTargetSession?: (
    targetSessionId: string,
    operation: 'create' | 'update' | 'fire',
    selection: Pick<Schedule, 'modelAgentKind' | 'modelAgentDeviceId' | 'primaryHostKey' | 'model' | 'providerId' | 'effort' | 'source' | 'persistentSession'>,
  ) => Promise<void>;
  passive?: boolean;
  maxConcurrentRuns?: number;
  runStallMs?: number;
  runStallAbortGraceMs?: number;
  suspendGapMs?: number;
  notifyForcedFailure?: (input: {
    scheduleId: string;
    runId: string;
    errorMsg: string;
  }) => Promise<void> | void;
  instanceId?: string;
  processId?: number;
  preGateStorageTimeoutMs?: number;
}

const DEFAULT_TICK_MS = 1_000;

export const DEFAULT_MAX_CONCURRENT_RUNS = 8;

export const GATE_LOG_THROTTLE_MS = 30_000;

export const GATE_LOG_HEARTBEAT_MS = 5 * 60_000;

const DEFAULT_PRE_GATE_STORAGE_TIMEOUT_MS = 5_000;

const PRE_GATE_TIMEOUT_LOG_THROTTLE_MS = 30_000;

class StorageAwaitTimeoutError extends Error {
  constructor(readonly phase: string) {
    super(`storage await timed out in pre-gate phase: ${phase}`);
    this.name = 'StorageAwaitTimeoutError';
  }
}

async function withStorageTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  phase: string,
): Promise<T> {
  const ms = Math.min(Math.max(1, Math.floor(timeoutMs)), 2_147_483_647);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const guarded = promise.then(
      (value) => ({ ok: true as const, value }),
      (error) => ({ ok: false as const, error }),
    );
    const outcome = await Promise.race([
      guarded,
      new Promise<{ timedOut: true }>((resolve) => {
        timer = setTimeout(() => resolve({ timedOut: true }), ms);
      }),
    ]);
    if ('timedOut' in outcome) throw new StorageAwaitTimeoutError(phase);
    if (!outcome.ok) throw outcome.error;
    return outcome.value;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function preGateRemaining(deadline: number): number {
  return deadline - Date.now();
}

const LONG_RUNNING_DIAGNOSTIC_MS = 10 * 60_000;

export const RUN_STALL_MS = 60 * 60_000;

export const RUN_STALL_ABORT_GRACE_MS = 60_000;

export const RUN_HEARTBEAT_INTERVAL_MS = 15_000;

export const RUN_HEARTBEAT_STALE_MS = 60_000;

export const STARTUP_MISFIRE_GRACE_MS = 5 * 60_000;

const SUSPEND_GAP_MS = 30_000;

export const RUN_LEGACY_STALE_MS = 2 * 60 * 60 * 1000;

const DB_SYNC_INTERVAL_MS = 30_000;

const MAX_OUTSTANDING_STORAGE_REQUESTS = 3;

const OUTSTANDING_REQUEST_ORPHAN_MS = 10 * 60_000;

const OUTSTANDING_PROBE_BASE_MS = 5 * 60_000;

const OUTSTANDING_PROBE_MAX_MS = 30 * 60_000;

const MAX_OUTSTANDING_PROBES = 2;

type ScheduleRowStorage = Pick<ScheduleStorage, 'get' | 'update'>;

function replanRowStorage(storage: ScheduleStorage): ScheduleRowStorage {
  const withLimit = storage.withReplanRequestLimit?.bind(storage);
  if (!withLimit) return storage;
  const limit = MAX_OUTSTANDING_STORAGE_REQUESTS + MAX_OUTSTANDING_PROBES;
  return {
    get: id => withLimit(id, limit, () => storage.get(id)),
    update: (...args) => withLimit(args[0], limit, () => storage.update(...args)),
  };
}

interface StalledClaimPlan {
  scheduleId: string;
  runId: string;
  startedAt: number;
  source: ScheduleFireSource;
}

interface ReplanAttempt extends StalledClaimPlan {
  issueSeq: number;
  generation: number;
}

interface ReplanWriteReceipt {
  value: number;
  issueSeq: number;
  generation: number;
  identity: string;
}

interface InflightAttempt extends SchedulerInflightRun {
  completionNotificationRequested?: boolean;
  lastLongRunningLogAt?: number;
  stallAbortedAt?: number;
  controllerRegistered?: boolean;
  storageStallLoggedAt?: number;
  finalizingSince?: number;
  runnerNotifiedFailure?: boolean;
  forceReleaseOwnsCleanup?: boolean;
}

interface InflightRunDiagnostic extends SchedulerInflightRun {
  durationMs: number;
}

export function normalizeScheduleModelGroup(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new Error('modelGroup must be a model group id');
  const id = value.trim();
  if (id.length > 64) throw new Error('modelGroup is not a model group id');
  return id || undefined;
}

const DEFER_ESCALATION_MAX_RETRY_MS = 15 * 60_000;
const DEFER_WARN_FIRST_COUNT = 5;
const DEFER_WARN_EVERY_COUNT = 10;

function computeDeferredRetryMs(baseRetryMs: number, consecutiveCount: number): number {
  const safeBase = Math.max(1, baseRetryMs);
  if (consecutiveCount <= 3) return safeBase;
  const multiplier = consecutiveCount <= 6 ? 2 : consecutiveCount <= 10 ? 4 : 10;
  return Math.max(safeBase, Math.min(safeBase * multiplier, DEFER_ESCALATION_MAX_RETRY_MS));
}

/**
 * 一条在飞拉起。控制器、关联行、结算 promise 与两个完成标志曾分四份维护，
 * 任一出口漏掉一项就留下半清理的登记（review r2 P1-2、r3 P1-A、r9 P2、
 * r16 P1、r21 P2 都是这一类）。合并成一条记录后，登记与摘除只有一个出口。
 */
interface ResidentEnsureRecord {
  readonly schedule: Schedule;
  readonly controller: AbortController;
  readonly settlement: Promise<void>;
  readonly markSettled: () => void;
  hookSettled: boolean;
  handoffDone: boolean;
  /** 已被中止：不再计入在飞拉起、也不再作为中止目标，但记录保留到真正结算——
   * 停机必须等被中止的拉起迟到成功并放掉（review r21 Codex P2）。 */
  aborted: boolean;
}

export class Scheduler extends EventEmitter {
  private readonly storage: ScheduleStorage;
  private readonly replanStorage: ScheduleRowStorage;
  private readonly runner: ScheduleRunner;
  private readonly captureFireContext?: () => () => void;
  private readonly createBackgroundInterval: NonNullable<SchedulerOptions['createBackgroundInterval']>;
  private readonly canTick?: SchedulerOptions['canTick'];
  private readonly assertScheduleAvailable?: SchedulerOptions['assertScheduleAvailable'];
  private readonly assertMutationAdmitted?: SchedulerOptions['assertMutationAdmitted'];
  private readonly noteMutationCommitted?: SchedulerOptions['noteMutationCommitted'];
  private readonly beforeAutomaticTimers?: SchedulerOptions['beforeAutomaticTimers'];
  private readonly canManageAutomaticSchedule?: SchedulerOptions['canManageAutomaticSchedule'];
  private readonly clock: Clock;
  private readonly logger?: Logger;
  private readonly tickIntervalMs: number;
  private readonly generateId: () => string;

  private readonly activeSchedules = new Map<string, Schedule>();
  private readonly consecutiveDeferrals = new Map<string, { count: number; firstAt: number; lastReason?: string }>();
  private readonly pendingExpireWrites = new Map<string, {
    version: number;
    update: Promise<Schedule | null>;
  }>();
  private readonly outstandingRequests = new Map<string, Set<{ issuedAt: number }>>();
  private readonly outstandingOrphans = new Map<string, Set<{ issuedAt: number }>>();
  private readonly outstandingProbes = new Map<string, { nextProbeAt: number; backoffMs: number }>();
  private lastStorageResponseAt = 0;
  private lifecycleGeneration = 0;
  private readonly scheduleMutationTails = new Map<string, Promise<void>>();
  private tickHandle: ReturnType<typeof setInterval> | null = null;
  private started = false;
  private stopRequested = false;
  private heartbeatHandle: ReturnType<typeof setInterval> | null = null;
  private lastTickAt = 0;
  private sweepBlockedUntil = 0;
  private lastHeartbeatAt = 0;

  private readonly inflightControllers = new Map<string, AbortController>();
  private readonly inflightByschedule = new Map<string, Set<string>>();
  private readonly silencedRuns = new Set<string>();
  /** 在飞的保活拉起，按控制器登记。一个自动化可同时有多条在飞拉起（创建的后台
   * 拉起与首次投递的拉起重叠），全部各自登记：新拉起不得覆盖旧拉起的中止入口
   * （review r3 P1-A）。同一条记录同时承载「属于哪一行」——暂停行上的强制投递
   * 既不进 activeSchedules 也不进自动派发表，停机只能靠它并入释放目标（r21）——
   * 与「何时结算」，含钩子迟到成功后的放掉，停机返回前要等（r21）。 */
  private readonly residentEnsures = new Map<AbortController, ResidentEnsureRecord>();
  /** 在飞放掉的结算。放掉一进入就同步摘除持有登记（撤销归属必须立刻生效），
   * 只看登记表的话停机以为这条执行体已经交接完毕，钩子还在关闭进程就返回并拆
   * Host。停机返回前等它们落地，与在飞拉起同预算（review r28 Codex P2）。 */
  private readonly residentReleaseSettlements = new Set<Promise<void>>();
  /** 已成功拉起的持续运行执行体登记表（review r5）：手动强投可发生在非 active
   * 行上（任务列表允许强投暂停行），执行体持有状态不能只从自动派发登记表推断。
   * ensure 成功即登记、release 单点注销——停机经此遍历全部持有者，暂停/删除/
   * 编辑/过期/手动结算放掉时同步摘除。 */
  private readonly residentExecutorHolders = new Map<string, Schedule>();
  /**
   * claim 阶段被拆除打标的 runId:abortInflightAndWait 清扫时,attempt 已登记
   * (inflightAttempts)但尚未进入 inflightByschedule 的派发管线没有 controller 可
   * abort,登记点(registerInflight)又在其后的 await 之外——pause/delete/retire
   * 对这段管线原本不可见,认领通过后仍会向已拆除的任务投递(review r4)。打标 +
   * 派发端停机守卫合并判定 + 等待计数纳入,三点共同把 claim→register 窗口纳入
   * 既有等待机制。runId 全局唯一,残标无害;消费点与 finishInflightAttempt 双点
   * 清理。
   */
  private readonly claimTeardownAbortedRunIds = new Set<string>();

  /**
   * 持续运行拆除栅栏：pause / delete / update(受影响) 放掉执行体期间，行在库里
   * 还是 active —— 30s reload 与 fireOne 尾部回填会把它放回调度表，下个 tick
   * 就重新认领一个正在拆除的任务，旧执行体刚放掉又拉起新的（review r3 Codex P2）。
   * 执行点只设两处（tick 派发选环 + reload 回表），fireOne 尾部回填不派发、
   * 无需各自设防。栅栏生命周期用重入深度管理（enter/exit + try/finally 收口，
   * review r4）：手写清除点数量 = 逻辑出口数，新增一条抛出路径漏补一处 =
   * 永久 fail-closed 泄漏；finally 兜底把「新增 await 必须补出口」从纪律降为
   * 不变量（updateUnlocked 的守卫 throw 走递归、没有 catch 回滚，就是漏补
   * 实例）。进程级清零在 stop()（与 activeSchedules 同点）。
   */
  private readonly residentTeardownFences = new Map<string, number>();

  private enterResidentTeardownFence(id: string): void {
    this.residentTeardownFences.set(id, (this.residentTeardownFences.get(id) ?? 0) + 1);
  }

  private exitResidentTeardownFence(id: string): void {
    const depth = (this.residentTeardownFences.get(id) ?? 0) - 1;
    if (depth <= 0) this.residentTeardownFences.delete(id);
    else this.residentTeardownFences.set(id, depth);
  }

  /**
   * 生命周期换代门卫:一次写库/拉起在发起时属于这一段调度器生命周期,若返回时
   * `stop()` 已经换代,这段续体就是上一段生命周期的收尾——不得再回表、拉起执行体
   * 或广播,否则清理完成后会启动一个没人再扫的执行体(Codex P1 on #11577 的过期
   * 写入、Codex r17 P1 的 resume、Codex r18 P1 的 update 是同一族的三个落点)。
   * 同族所有落点共用这一把尺子,别在各自的续体里再手写一遍代次比较。
   */
  private outlivedSchedulerGeneration(generation: number, operation: string, scheduleId: string): boolean {
    if (generation === this.lifecycleGeneration) return false;
    this.logger?.info?.('scheduler: discarding continuation that outlived its scheduler generation', {
      operation,
      scheduleId,
    });
    return true;
  }
  // 瞬时前置检查故障（限流／超时／DNS）在 24 小时静默期内的 runId：落库生而已读、
  // 不外发通知、不顶任务、归档目标放回已归档；超过 1 天未恢复后不再加入此集合。
  private readonly quietFailedRuns = new Set<string>();
  private readonly sessionIdToRunId = new Map<string, string>();
  private readonly runIdToSessionId = new Map<string, string>();
  private readonly runIdToBoundSessionId = new Map<string, string>();

  private readonly notifyForcedFailureHook?: SchedulerOptions['notifyForcedFailure'];
  private readonly isManagedWorkspaceDir?: (dir: string) => boolean;
  private readonly resolvePreRunPlugin?: (pluginId: string) => string;
  private readonly validateTargetSession?: SchedulerOptions['validateTargetSession'];
  private readonly validateModelSelection?: SchedulerOptions['validateModelSelection'];
  private readonly passive: boolean;
  private lastDbSyncAt = 0;
  private listActiveGeneration = 0;
  private listActiveFailed = false;
  private readonly guardReadIssueTokens = new Map<string, object>();

  private readonly maxConcurrentRuns: number;
  private readonly runStallMs: number;
  private readonly runStallAbortGraceMs: number;
  private readonly suspendGapMs: number;
  private readonly schedulerInstanceId: string;
  private readonly processId?: number;
  private readonly preGateStorageTimeoutMs: number;
  private lastPreGateTimeoutLogAt = 0;
  private lastExpireWriteBackoffLogAt = 0;
  private readonly inflightAttempts = new Map<string, InflightAttempt>();
  private readonly automaticDispatchSchedules = new Map<string, Schedule>();
  private readonly manualContinuations = new Set<string>();
  private readonly waitingSchedules = new Map<string, SchedulerWaitingSchedule>();
  private lastGateLogAt: number | null = null;
  private lastGateLogSignature: string | null = null;
  private gateLogSuppressedCount = 0;
  private lastGateLogSuppressedAt: number | null = null;
  private readonly abandonedRuns = new Set<string>();
  private readonly schedulesWithKnownCleanCheck = new Set<string>();
  private readonly pendingReplans = new Map<string, StalledClaimPlan>();
  private readonly replanLatestIssue = new Map<string, number>();
  private readonly replanWriteReceipts = new Map<string, ReplanWriteReceipt[]>();
  private replanIssueSeq = 0;
  private readonly pendingExpireReads = new Map<string, { read: Promise<Schedule | null>; generation: number }>();
  private readonly inFlightReplans = new Map<string, {
    startedAt: number;
    attempt: Promise<void>;
    generation: number;
  }>();
  private readonly inFlightGuardReads = new Map<string, { read: Promise<Schedule | null>; generation: number }>();
  private inFlightSweep: { sweep: Promise<void>; generation: number } | undefined;
  private readonly invalidScheduleIds = new Set<string>();

  constructor(opts: SchedulerOptions) {
    super();
    this.storage = opts.storage;
    this.replanStorage = replanRowStorage(opts.storage);
    this.runner = opts.runner;
    this.captureFireContext = opts.captureFireContext;
    this.createBackgroundInterval = opts.createBackgroundInterval ?? ((callback, delayMs) => setInterval(callback, delayMs));
    this.canTick = opts.canTick;
    this.assertScheduleAvailable = opts.assertScheduleAvailable;
    this.assertMutationAdmitted = opts.assertMutationAdmitted;
    this.noteMutationCommitted = opts.noteMutationCommitted;
    this.beforeAutomaticTimers = opts.beforeAutomaticTimers;
    this.canManageAutomaticSchedule = opts.canManageAutomaticSchedule;
    this.clock = opts.clock ?? { now: () => Date.now() };
    this.logger = opts.logger;
    this.tickIntervalMs = opts.tickIntervalMs ?? DEFAULT_TICK_MS;
    this.generateId = opts.generateId ?? defaultGenerateId;
    this.isManagedWorkspaceDir = opts.isManagedWorkspaceDir;
    this.resolvePreRunPlugin = opts.resolvePreRunPlugin;
    this.validateTargetSession = opts.validateTargetSession;
    this.validateModelSelection = opts.validateModelSelection;
    this.notifyForcedFailureHook = opts.notifyForcedFailure;
    this.passive = opts.passive ?? false;
    this.maxConcurrentRuns = Math.max(1, opts.maxConcurrentRuns ?? DEFAULT_MAX_CONCURRENT_RUNS);
    this.runStallMs = opts.runStallMs ?? RUN_STALL_MS;
    this.runStallAbortGraceMs = Math.max(
      0,
      opts.runStallAbortGraceMs ?? RUN_STALL_ABORT_GRACE_MS,
    );
    this.suspendGapMs = Math.max(0, opts.suspendGapMs ?? SUSPEND_GAP_MS);
    this.schedulerInstanceId = opts.instanceId ?? `scheduler-${defaultGenerateId()}`;
    this.processId = opts.processId;
    this.preGateStorageTimeoutMs =
      typeof opts.preGateStorageTimeoutMs === 'number' &&
      Number.isFinite(opts.preGateStorageTimeoutMs) &&
      opts.preGateStorageTimeoutMs > 0
        ? Math.min(Math.max(1, Math.floor(opts.preGateStorageTimeoutMs)), 2_147_483_647)
        : DEFAULT_PRE_GATE_STORAGE_TIMEOUT_MS;
  }

  private normalizeManagedWorkingDir<
    T extends { workingDir?: string; workspaceKind?: Schedule['workspaceKind'] },
  >(input: T): T {
    const dir = (input.workingDir ?? '').trim();
    if (!dir || !this.isManagedWorkspaceDir?.(dir)) return input;
    return { ...input, workingDir: undefined, workspaceKind: 'dialogue' };
  }

  // ===== 持续运行（resident lifecycle）====

  /**
   * 持续运行投递前保证执行体就绪（spec「触发是投递」）。钩子在事件硬上限内
   * 未返回即抛错，本轮由调用方以失败收尾；中止信号直达钩子。
   */
  private async ensureResidentExecutorForFire(
    schedule: Schedule,
    outerSignal: AbortSignal,
    budgetMs?: number,
  ): Promise<void> {
    if (!this.runner.ensureResidentExecutor) {
      throw new Error('Resident executor is not ready: runner does not implement ensureResidentExecutor');
    }
    // 停机准入否定（review r31 Codex P2-A）：stop() 在第一个 await 之前就置位
    // stopRequested，而 lifecycleGeneration 要等排空完才递增——只看代次的话，
    // 卡在 storage.update() 里的 resume/update 续体可以在停机快照之后从这里
    // 拉起执行体，停机漏掉这个新持有者。判据挂在唯一的拉起入口上，停机一旦
    // 开始就不可能再有新执行体诞生，停机侧不需要复扫。
    if (this.stopRequested) {
      throw new Error('Resident executor ensure rejected: scheduler stop has begun');
    }
    const config = resolveResidentConfig(schedule.residentConfig);
    const capMs = budgetMs ?? config.eventHardCapMs;
    // 控制器在本函数登记，fire/quiet 两路共用：暂停/删除/停机经
    // abortResidentEnsure 能中止任意一路在飞的拉起（review r2 P1-1）。
    // 重叠拉起各自登记、settle 只摘自己（review r3 P1-A）。
    const controller = new AbortController();
    const { id } = schedule;
    let markEnsureSettled!: () => void;
    const ensureSettlement = new Promise<void>((resolve) => {
      markEnsureSettled = resolve;
    });
    const record: ResidentEnsureRecord = {
      schedule,
      controller,
      settlement: ensureSettlement,
      markSettled: markEnsureSettled,
      hookSettled: false,
      handoffDone: false,
      aborted: false,
    };
    this.residentEnsures.set(controller, record);
    const settle = (): void => this.settleResidentEnsure(record);
    // 强行收尾（钩子没起或已注定中止）：这条拉起不再需要被中止，登记当场摘。
    const finishEnsure = (): void => {
      record.hookSettled = true;
      record.handoffDone = true;
      settle();
    };
    // 登记要同时盖住两件事才允许摘除（review r2 P1-2 + r16 Codex P1）：
    //  1. 钩子自身 settle：race 超时后钩子仍可能在跑，编辑/删除/停机要还能
    //     经 abortResidentEnsure 中止它；
    //  2. 交接完成：钩子 settle 与「登记持有者」之间有一步续体调度，这期间若
    //     已摘登记，stop()/pause/delete 扫描既看不到持有者（还没登记）也看不到
    //     在飞拉起（已摘）——续体随后登记持有者落在快照之外，执行体绕过停机存活。
    const markHookSettled = (): void => {
      record.hookSettled = true;
      settle();
    };
    // 中止观察必须先于钩子启动就绪（review r3 N-2）：abort 监听先挂，再处理
    // 已中止的外层 signal——AbortSignal 不重播已发生的 abort，后挂的监听
    // 永远不触发，race 就看不到这次中止，慢钩子仍会被调起。
    const abortPromise = new Promise<never>((_resolve, reject) => {
      controller.signal.addEventListener('abort', () => reject(new Error('resident executor ensure aborted')), { once: true });
    });
    abortPromise.catch(() => {}); // race 定胜负后吞掉迟到的 reject，避免 unhandled rejection
    // 外层 signal（投递轮的 run signal / quiet 的哑 signal）转发给控制器；
    // 已中止的 signal 不会再触发事件，必须先行短路（review r2 P2-5）。
    if (outerSignal.aborted) controller.abort();
    else outerSignal.addEventListener('abort', () => controller.abort(), { once: true });
    // 结局已定为中止：不再调钩子，按中止收尾（review r3 N-2）。
    if (controller.signal.aborted) {
      finishEnsure();
      throw await abortPromise;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let hookPromise: ReturnType<NonNullable<ScheduleRunner['ensureResidentExecutor']>> | undefined;
    try {
      // 条目挂在钩子自身的 settle 上而非 race 上：race 超时后钩子还在跑，
      // 此时编辑/删除仍要能经 abortResidentEnsure 中止它（review r2 P1-2）。
      try {
        hookPromise = this.runner.ensureResidentExecutor({
          schedule,
          config,
          signal: controller.signal,
        });
      } catch (syncErr) {
        // 钩子同步 throw（预检失败、未返回 promise）：不存在「迟到成功」，
        // 当场收尾 controller 直接冒泡，不挂迟到来排水——静默 rejection 会
        // 走迟来排水路径，对从未启动的执行体误调 release（review r9 Codex P2：
        // 核心诉求是登记必须收尾）。
        finishEnsure();
        throw syncErr;
      }
      // 钩子成败只决定 race 结果；登记摘除在「胜出交接」或「迟到成功排水」里做。
      void hookPromise.catch(() => {}).then(markHookSettled, markHookSettled);
      const ensured = await Promise.race([
        hookPromise,
        abortPromise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            try { controller.abort(); } catch { /* 已中止 */ }
            reject(new Error(`Resident executor is not ready within ${capMs}ms`));
          }, capMs);
        }),
      ]);
      // 胜出与「登记持有者」之间不得有 await：登记与上面 settle() 之间若插入
      // 轮次，扫描就可能落在两者之间的空档上（见 settle 注释）。先登记持有者
      // 再摘登记，两个动作同步完成；若这期间已被 abortResidentEnsure 摘走，
      // 说明拆除/停机已认领这条拉起——持有登记不得复活，直接放掉执行体
      // （review r16 Codex P1）。
      const stillRegistered = this.residentEnsures.has(controller) && !record.aborted;
      if (!stillRegistered) {
        record.handoffDone = true;
        settle();
        await this.releaseResidentExecutorQuiet(schedule);
        finishEnsure();
        throw new Error('resident executor ensure aborted');
      }
      // 执行体就绪即登记持有（review r5 A2）：登记表是停机的完整释放目标源，
      // 覆盖手动强投在非 active 行上建立的持有。
      this.residentExecutorHolders.set(id, schedule);
      finishEnsure();
      return ensured;
    } catch (err) {
      // 本路不再认领执行体，但登记不摘（review r2 P1-2：钩子可能仍在跑，
      // 编辑/删除仍要能中止它）；钩子真正落地后由下面排水收尾。
      record.handoffDone = true;
      // race 已判负（中止/超时）：钩子可能无视 signal 迟到成功，留下一个新就绪
      // 却无人认领的执行体——持有登记只发生在 race 胜出路径（review r6 Codex P2）。
      // 迟到的成功此刻若既无持有、也无在飞拉起即将认领（它胜出后会登记持有），
      // 就地放掉，不留孤儿；有在飞拉起时放行，避免跟新持有打架。
      // 钩子自身 reject 时监督器已进入退避/熔断，不能再 release 清掉它的恢复状态。
      if (hookPromise) {
        // 结算覆盖「迟到的成功 + 它引出的放掉」：停机等这份结算，才能保证
        // 返回时钩子创建的执行体已经被放掉（review r21 Codex P2）。
        void hookPromise.catch(() => {}).then(async () => {
          try {
            // markHookSettled 已在挂钩时执行（hookSettled=true）；这里补交接收尾。
            settle();
            if (this.residentExecutorHolders.has(id)) return;
            if (this.hasResidentEnsure(id)) return;
            await this.releaseResidentExecutorQuiet(schedule);
          } finally {
            finishEnsure();
          }
        });
      } else {
        finishEnsure();
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** 启用/恢复/配置变更后按当前配置拉起执行体；失败只记日志，不阻断调用流程。
   * 返回已接住失败的 Promise：发射后调用点 fire-and-forget，编辑/恢复等
   * 用户操作点可 await 以获得确定性的放掉→拉起时序。 */
  private ensureResidentExecutorQuiet(
    schedule: Schedule,
    options?: { budgetMs?: number },
  ): Promise<void> {
    // 控制器登记/清理在 ensureResidentExecutorForFire 内（fire/quiet 共用）。
    return this.ensureResidentExecutorForFire(schedule, new AbortController().signal, options?.budgetMs)
      .catch((err) => {
        // 停机拒绝是预期结果，不是故障：记 info，别在退出时为每条自动化刷 warn。
        const rejectedByStop = this.stopRequested;
        const level = rejectedByStop ? 'info' : 'warn';
        this.logger?.[level]?.('scheduler: resident executor ensure failed', {
          scheduleId: schedule.id,
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }

  /** 中止在飞的保活 ensure（该自动化的全部拉起）：放掉/停机前先调，
   * 防止钩子迟到的拉起复活旧执行体。 */
  private abortResidentEnsure(scheduleId: string): void {
    for (const record of [...this.residentEnsures.values()]) {
      if (record.schedule.id !== scheduleId || record.aborted) continue;
      // 先置位再中止：中止观察者可能同步跑续体，未置位就会被当成仍在册。
      record.aborted = true;
      try {
        record.controller.abort();
      } catch {
        // abort 观察者抛错也按已中止处理
      }
    }
  }

  /** 登记摘除的唯一出口：钩子 settle 与交接完成两者齐备才摘。 */
  private settleResidentEnsure(record: ResidentEnsureRecord): void {
    if (!record.hookSettled || !record.handoffDone) return;
    if (!this.residentEnsures.delete(record.controller)) return;
    record.markSettled();
  }

  /** 该自动化是否还有在飞拉起。判据取在最后一个 await 之后（codex r27 P2）。 */
  private hasResidentEnsure(scheduleId: string): boolean {
    for (const record of this.residentEnsures.values()) {
      if (record.schedule.id === scheduleId && !record.aborted) return true;
    }
    return false;
  }

  /** 持续运行终结（到期/用尽）的统一收口：中止在飞拉起 → 中止并等待在飞
   * 事件结算 → 放掉执行体。过期悬挂没有监督器兜底——行已不在 activeSchedules，
 * stop() 扫不到，心跳新鲜会一直续（review r2 P1-3）。放掉不打断正在处理的
 * 事件，与停机/暂停/删除同序（spec「停用与删除时放掉执行体」，review r3 P1-C）。到期
 * 放掉本身是 review P1-4 的工程决定，spec 原文未列。调用点 fire-and-forget：
 * 两条异步链各有上限（中止等待 5s / 放掉 stopGraceMs），不占 tick 预算。 */
  private retireResident(row: Schedule | undefined | null, settlingRunId?: string): void {
    if (!row || row.lifecycle !== 'resident' || row.status !== 'expired') return;
    this.abortResidentEnsure(row.id);
    // 豁免结算中的 run 自己：结算路径里它的 attempt 尚未由外层 finally 注销，
    // 不豁免会让每轮过期收口空等一个轮询周期（用尽放掉回归）。
    void this.abortInflightAndWait(row.id, settlingRunId ? new Set([settlingRunId]) : new Set()).then(() => {
      // 复查与真正动钩子必须与用户态 CRUD 同序（review r31 Codex P2-B）：慢 release
      // 与复活交错时，旧收口会关掉接任者——用户把期限接上、updateUnlocked 拉起
      // 替代者，旧 release 随后又把替代者停掉，留下「active 却没有执行体」。
      // 判据只在该 schedule 的临界区里取一次（单一判据点），排队的 CRUD 与本次
      // 收口因此不可能交错。临界区不跨越 abortInflightAndWait：收口等 in-flight
      // run 结算时空占着锁，会把 resume/runNow 挡在门外形成自锁（r29 回归形态）。
      void this.serializeScheduleMutation(row.id, async () => {
        // 等待上限内可能插进一次 resume（review r4 Greptile P1-B）：结算时刻复检
        // 行身份，已按当前 active 配置回表（复活）就保住执行体不放掉。注意只认
        // 非 expired 行：到期收口自身也会短暂带着已过期行在册，只看成员关系会把
        // 正常过期误判成复活（用尽放掉回归）。
        const current = this.activeSchedules.get(row.id);
        if (current && current.status !== 'expired') return;
        // 手动强投正在用这个执行体时不许放掉（review r32 Codex P2）：expired 行早
        // 在收口前就离册，上面的复查看不到它；abortInflightAndWait 又刻意跳过
        // run-now 源，于是「用户点了立即运行、事件还在跑」和「收口放掉执行体」
        // 能同时发生。放过之后由手动结算的 releaseUnownedPausedHolderFor 兜底。
        if (this.hasInflightManualUse(row.id)) return;
        await this.releaseResidentExecutorQuiet(row);
      });
    });
  }

  /** 放掉执行体；等待上限 stopGraceMs，超时经 signal 通知钩子后继续——钩子
   * 无视 signal 时由监督器心跳超时兜底（变更 3）。失败只记日志。所有终结
   * 路径（停机/删除/暂停/编辑/过期收口）共用，卡死的释放钩子不拖死调用方
   * （review r3 P2-D）。 */
  private releaseResidentExecutorQuiet(schedule: Schedule): Promise<void> {
    const release = this.performResidentExecutorRelease(schedule);
    // 放掉登记为在飞结算（review r28 Codex P2）：持有登记在进入时就同步摘除了
    // （撤销归属必须立刻生效），只看登记表的话 stop() 会以为这条执行体已经交接
    // 完毕，钩子还在关闭进程就返回并拆 Host。放掉自身两条异步链都有上限、不会
    // reject，登记只用于停机等待。
    this.residentReleaseSettlements.add(release);
    const forget = (): void => {
      this.residentReleaseSettlements.delete(release);
    };
    void release.then(forget, forget);
    return release;
  }

  private performResidentExecutorRelease(schedule: Schedule): Promise<void> {
    // 单点注销（review r5）：所有放掉路径都经此函数，持有登记同步摘除。
    // 没有 release 钩子就不能当作「已清理」：准入已要求双钩子（codex r20 P2），
    // 能走到这里的只有降级宿主或测试替身，执行体此时确实无人接走——记 warn
    // 让现场可见，不要静默当成清理成功。
    this.residentExecutorHolders.delete(schedule.id);
    if (!this.runner.releaseResidentExecutor) {
      this.logger?.warn?.('scheduler: resident executor release hook missing', {
        scheduleId: schedule.id,
      });
      return Promise.resolve();
    }
    const controller = new AbortController();
    const capMs = resolveResidentConfig(schedule.residentConfig).stopGraceMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        try {
          controller.abort();
        } catch {
          // 已中止
        }
        this.logger?.warn?.('scheduler: resident executor release timed out', {
          scheduleId: schedule.id,
          capMs,
        });
        resolve();
      }, capMs);
    });
    let invoked: Promise<void>;
    try {
      invoked = Promise.resolve(
        this.runner.releaseResidentExecutor({ schedule, signal: controller.signal }),
      );
    } catch (syncErr) {
      // 钩子同步 throw（review r9 Codex P2）：转 rejection 走同一条安静
      // 失败路径。update/delete 在栅栏在持窗口里调用本函数，同步异常
      // 向上冒泡会把栅栏卡到 stop()。
      invoked = Promise.reject(syncErr);
    }
    return Promise.race([
      invoked.catch((err) => {
        this.logger?.warn?.('scheduler: resident executor release failed', {
          scheduleId: schedule.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }),
      timeoutPromise,
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.stopRequested = false;
    // 启动同样受生命周期代次约束（review r24 Codex P2）：装载、过期清理、启动
    // 通知都要等 storage，期间宿主可能已经 stop()（退出 / 切账号）。stop 的续体
    // 会清表并发起放掉，启动的续体若接着补装 tick、拉起执行体，就把已经关掉的
    // 调度器又复活了。代次在第一条 await 之前采样，返回后变了即放弃本轮启动；
    // 同代内只是 stop 先到（换代发生在 stop 末尾），用 stopRequested 识别。
    const startupGeneration = this.lifecycleGeneration;
    const loadedDuringStartup = new Map<string, Schedule>();
    const startupSuperseded = (): boolean => {
      if (this.lifecycleGeneration === startupGeneration && !this.stopRequested) {
        return false;
      }
      // 只撤本轮自己装入的条目（按引用比对）：换代之后新周期可能已经接管内存表，
      // 删它的副本会把新启动的装载结果也抹掉。
      for (const [id, schedule] of loadedDuringStartup) {
        if (this.activeSchedules.get(id) === schedule) this.activeSchedules.delete(id);
      }
      return true;
    };
    // 隔离名单只描述本次运行周期里看到的存量坏记录。stop() 后再 start()
    // 必须从持久化事实重新判定，不能把已删除或已修正任务的 id 带进新周期。
    this.invalidScheduleIds.clear();
    if (this.passive) {
      this.started = true;
      this.logger?.info?.('scheduler: started in passive mode (auto-fire disabled for this instance)');
      return;
    }
    const startNow = this.clock.now();
    try {
      const affected = await this.storage.markRunningAsInterrupted(
        startNow - RUN_HEARTBEAT_STALE_MS,
      );
      if (affected.length > 0) {
        this.logger?.info?.(
          `scheduler: marked ${affected.length} stale running run(s) as interrupted`,
        );
      }
    } catch (err) {
      this.logger?.error?.('scheduler: markRunningAsInterrupted failed', err);
    }
    this.sweepBlockedUntil = startNow + RUN_HEARTBEAT_STALE_MS;
    const loadIntoActive = (schedule: Schedule): void => {
      this.activeSchedules.set(schedule.id, schedule);
      loadedDuringStartup.set(schedule.id, schedule);
    };
    const actives = await this.storage.listActive();
    if (startupSuperseded()) return;
    const now = this.clock.now();
    this.lastTickAt = now;
    for (const sch of actives) {
      if (startupSuperseded()) return;
      if (this.canManageAutomaticSchedule?.(sch) === false) continue;
      if (await this.expireSchedule(sch, this.clock.now())) continue;
      let current = sch;
      let next: number | undefined;
      const unfinishedOnce = await this.hasUnfinishedOnceClaim(current);
      if (current.recurring && current.nextFireAt === undefined &&
        await this.storage.hasFreshRunningRuns(current.id, now - RUN_HEARTBEAT_STALE_MS)) {
        loadIntoActive(current);
        continue;
      }
      try {
        next = unfinishedOnce ? undefined : computeNextFireAt(current, now, { preserveRecentMisfire: true });
        this.invalidScheduleIds.delete(current.id);
      } catch (err) {
        this.logger?.warn?.('scheduler: skipped invalid active schedule during startup', {
          scheduleId: current.id,
          error: String(err),
        });
        this.invalidScheduleIds.add(current.id);
        try {
          const updated = await this.storage.update(current.id, { nextFireAt: undefined });
          current = updated ?? { ...current, nextFireAt: undefined };
        } catch (clearErr) {
          current = { ...current, nextFireAt: undefined };
          this.logger?.warn?.('scheduler: failed to clear invalid schedule nextFireAt', {
            scheduleId: current.id,
            error: String(clearErr),
          });
        }
        loadIntoActive(current);
        continue;
      }
      if (next !== current.nextFireAt) {
        const updated = await this.storage.update(current.id, { nextFireAt: next });
        if (updated) current = updated;
        else current = { ...current, nextFireAt: next };
      }
      loadIntoActive(current);
    }
    if (startupSuperseded()) return;
    try {
      await this.beforeAutomaticTimers?.(this.activeSchedules.values());
    } catch (error) {
      this.logger?.warn?.('scheduler: startup notice failed', error);
    }
    // 通知也是等待点：等待期间 stop() 可能在清理之后回来，这里再核一次代次，
    // 避免停止之后又拉起执行体、装回 tick（review r24 Codex P2）。
    if (startupSuperseded()) return;
    // 启动装载完成后拉起全部活跃持续运行执行体（spec「生命周期」）；失败只记
    // 日志。被动实例（passive）不走这里 —— start() 已提前返回。
    for (const schedule of this.activeSchedules.values()) {
      if (schedule.lifecycle === 'resident') {
        // 启动序列是用户操作点，等待预算同 create/resume/update 用
        // startTimeoutMs，不占 eventHardCapMs（review r2 P2-4）。
        void this.ensureResidentExecutorQuiet(schedule, {
          budgetMs: resolveResidentConfig(schedule.residentConfig).startTimeoutMs,
        });
      }
    }
    // 刚做完全量加载,视作一次已完成的 DB 同步。
    this.lastDbSyncAt = now;
    if (startupSuperseded()) return;
    const tickHandle = this.createBackgroundInterval(() => {
      if (this.tickHandle !== tickHandle) return;
      this.tick().catch((err) => this.logger?.error?.('scheduler tick error', err));
    }, this.tickIntervalMs);
    this.tickHandle = tickHandle;
    this.started = true;
  }

  private async hasUnfinishedOnceClaim(schedule: Schedule): Promise<boolean> {
    return !schedule.manual && !schedule.recurring && schedule.nextFireAt === undefined &&
      schedule.lastFiredAt === undefined && await this.storage.hasUnfinishedRuns(schedule.id);
  }

  async stop(options?: { interrupted?: boolean }): Promise<void> {
    this.stopRequested = true;
    if (this.tickHandle) {
      clearInterval(this.tickHandle);
      this.tickHandle = null;
    }
    this.started = false;
    const interrupted = options?.interrupted
      ? [...this.inflightAttempts.values()].filter((run) =>
          run.phase !== 'finalizing' && this.runIdToSessionId.has(run.runId) &&
          !this.abandonedRuns.has(run.runId))
      : [];
    for (const run of interrupted) this.abandonedRuns.add(run.runId);
    for (const controller of this.inflightControllers.values()) {
      try { controller.abort(); } catch (err) {
        this.logger?.warn?.('scheduler.stop: controller.abort threw', err);
      }
    }
    // 应用关闭：spec「停用与删除时放掉执行体」原文「先中止并等待其结束，再放
    // 掉」（review P1-5）。在飞等待预算由 abortInflightAndWait 自带上限，退出
    // 不被拖死。被动实例没有装载任务。
    // 派发中的任务已被 tick 从 activeSchedules 摘走，只留在 automaticDispatchSchedules
    // （runId 键，见 tick 认领注释）。stop 必须合并两处再按 id 去重，否则在飞事件的
    // 执行体既不被 abort ensure 也不被放掉，成为孤儿（review r3 Codex P1）。
    const residentById = new Map<string, Schedule>();
    // 持有登记表并入目标源（review r5 P1）：手动强投在非 active 行上建立的
    // 执行体持有不在 activeSchedules/automaticDispatchSchedules 内，只看这两张
    // 表停机会漏放。
    for (const s of [...this.activeSchedules.values(), ...this.automaticDispatchSchedules.values(), ...this.residentExecutorHolders.values()]) {
      if (s.lifecycle === 'resident') residentById.set(s.id, s);
    }
    const residentStopTargets = [...residentById.values()];
    for (const schedule of residentStopTargets) this.abortResidentEnsure(schedule.id);
    await Promise.all(residentStopTargets.map((schedule) => this.abortInflightAndWait(schedule.id, new Set())));
    // spec「停用与删除时放掉执行体」原文「之后才落库或返回」：放掉也等——上限
    // 在共用放掉函数内（stopGraceMs，超时先中止钩子信号），退出不被拖死
    // （review r2 P2-1，review r3 P2-D 收敛到共用函数）。
    // 排水窗口重扫（review r11 Codex P1）：排水期间完成回滚的 pause/update
    // 会按旧配置补拉执行体，其持有登记发生在上方目标快照之后；在飞拉起的
    // 控制器同理。把登记表快照并入放掉集、中止新拉起（幂等），迟到的钩子
    // 成功由共用排水钩子放掉，不留孤儿执行体越过 stop()。
    const residentReleaseTargets = new Map<string, Schedule>(residentStopTargets.map((s) => [s.id, s]));
    for (const [holderId, holder] of this.residentExecutorHolders) residentReleaseTargets.set(holderId, holder);
    // 在飞拉起既是中止目标也是释放目标，先快照行：abortResidentEnsure 会摘掉登记。
    const pendingEnsureSchedules = [...this.residentEnsures.values()].map((record) => record.schedule);
    for (const pending of pendingEnsureSchedules) this.abortResidentEnsure(pending.id);
    // 在飞拉起同样是释放目标（review r21 Codex P2）：暂停行上的强制投递既不在
    // activeSchedules/自动派发表内，交接前也没有持有登记，上面两张表都构造不出
    // 目标；只中止挡不住无视 signal 的钩子，它迟到成功会在 stop() 返回后创建
    // 执行体。放掉本身幂等，先补目标不影响未拉起的情形。
    for (const pendingSchedule of pendingEnsureSchedules) {
      if (pendingSchedule.lifecycle === 'resident') residentReleaseTargets.set(pendingSchedule.id, pendingSchedule);
    }
    await Promise.all([...residentReleaseTargets.values()].map((schedule) => this.releaseResidentExecutorQuiet(schedule)));
    // 迟到成功的执行体由各自的结算路径放掉（放掉已并入结算）；等它们落地再返回，
    // 否则停机返回后执行体仍可能被钩子创建出来。预算同其余排水窗口，超时只
    // 留 warn，不拖死退出（review r21 Codex P2）。
    const unsettledEnsures = await this.waitForResidentEnsureSettlement();
    if (unsettledEnsures > 0) {
      this.logger?.warn?.('scheduler.stop: resident executor ensures did not settle before the shutdown wait budget', { remaining: unsettledEnsures });
    }
    // 结算期间胜出的交接会把持有者登记在快照之后（race 已定、续体还没跑），
    // 这一步把它们一并放掉：停机返回时登记表必须为空（review r21 Codex P2）。
    const lateHolders = [...this.residentExecutorHolders.values()];
    if (lateHolders.length > 0) {
      await Promise.all(lateHolders.map((schedule) => this.releaseResidentExecutorQuiet(schedule)));
    }
    // 在飞放掉也要等（review r28 Codex P2）：暂停/删除/编辑派出的放掉已同步摘除
    // 持有登记，上面三张表都构造不出这条目标；不等就会让钩子在 Host 拆除之后才
    // 关闭进程。预算同上，不拖死退出。
    const unsettledReleases = await this.waitForResidentReleaseSettlement();
    if (unsettledReleases > 0) {
      this.logger?.warn?.('scheduler.stop: resident executor releases did not settle before the shutdown wait budget', { remaining: unsettledReleases });
    }
    if (options?.interrupted) {
      for (const attempt of [...this.inflightAttempts.values()]) {
        if (attempt.phase === 'finalizing') continue;
        this.unregisterInflight(attempt.scheduleId, attempt.runId);
        this.silencedRuns.delete(attempt.runId);
        this.quietFailedRuns.delete(attempt.runId);
        this.finishInflightAttempt(attempt.runId);
      }
      const remaining = await this.waitForRunSettlement(() => this.inflightAttempts.size);
      if (remaining > 0) {
        this.logger?.warn?.('scheduler.stop: terminal storage writes did not settle before the shutdown wait budget', { remaining });
      }
    }
    if (this.inflightAttempts.size > 0) {
      const now = this.clock.now();
      this.logger?.info?.('scheduler: releasing in-flight runs on stop', {
        schedulerInstanceId: this.schedulerInstanceId,
        processId: this.processId,
        inFlightBefore: this.inflightAttempts.size,
        inFlightAfter: 0,
        runs: this.describeInflightRuns(now),
      });
    }
    this.inflightAttempts.clear();
    this.waitingSchedules.clear();
    this.resetGateLogState({ resetThrottle: true });
    this.lastPreGateTimeoutLogAt = 0;
    this.lastExpireWriteBackoffLogAt = 0;
    this.inflightControllers.clear();
    this.inflightByschedule.clear();
    this.consecutiveDeferrals.clear();
    this.stopHeartbeatLoopIfIdle();
    this.sessionIdToRunId.clear();
    this.runIdToSessionId.clear();
    this.runIdToBoundSessionId.clear();
    this.silencedRuns.clear();
    // 无响应钩子的拉起登记不留给下一代（已在上方预算内等过结算）：清掉只丢
    // 跟踪，迟到成功的放掉仍由各自结算闭包完成（review r21 Codex P2）。
    this.residentEnsures.clear();
    // 在飞放掉的登记同理：已在上方预算内等过结算，清掉只丢跟踪；迟到落地仍会
    // 执行钩子的既有收尾（review r28 Codex P2）。
    this.residentReleaseSettlements.clear();
    this.quietFailedRuns.clear();
    this.activeSchedules.clear();
    // 拆除栅栏随生命周期一起清零（段内泄漏的 fail-closed 条目不能带进新周期）。
    this.residentTeardownFences.clear();
    // 生命周期换代:stop 之前发起、之后才回来的回调(迟到过期写入收口)不得再改
    // 本地状态或广播事件(Codex P1 on #11577)。
    this.lifecycleGeneration += 1;
    this.pendingExpireWrites.clear();
    this.outstandingRequests.clear();
    this.outstandingOrphans.clear();
    this.lastStorageResponseAt = 0;
    this.pendingExpireReads.clear();
    this.inFlightReplans.clear();
    this.replanLatestIssue.clear();
    this.replanWriteReceipts.clear();
    this.outstandingProbes.clear();
    this.inFlightSweep = undefined;
    this.inFlightGuardReads.clear();
    this.guardReadIssueTokens.clear();
    this.schedulesWithKnownCleanCheck.clear();
    this.listActiveFailed = false;
    this.emitRuntimeState();
    await Promise.all(interrupted.map(async (run) => {
      await this.storage.updateRun(run.runId, {
        status: 'interrupted',
        finishedAt: this.clock.now(),
        errorMsg: 'app restarted',
      });
      this.emitEvent({ type: 'changed', scheduleId: run.scheduleId });
    }));
  }

  async tick(): Promise<void> {
    if (this.canTick?.() === false) return;
    const tickHandle = this.tickHandle;
    const now = this.clock.now();
    const preGateDeadline = Date.now() + this.preGateStorageTimeoutMs;
    if (this.lastTickAt > 0 && now - this.lastTickAt > SUSPEND_GAP_MS) {
      this.sweepBlockedUntil = now + RUN_HEARTBEAT_STALE_MS;
    }
    this.lastTickAt = now;
    if (now - this.lastDbSyncAt >= DB_SYNC_INTERVAL_MS) {
      this.lastDbSyncAt = now;
      try {
        const dispatchSnapshots = new Map(this.automaticDispatchSchedules);
        let actives: Schedule[] | undefined;
        let listActiveTimeout: StorageAwaitTimeoutError | undefined;
        try {
          actives = await withStorageTimeout(
            this.storage.listActive(),
            Math.max(1, preGateRemaining(preGateDeadline)),
            'listActive',
          );
        } catch (err) {
          if (!(err instanceof StorageAwaitTimeoutError)) {
            this.listActiveFailed = true;
            throw err;
          }
          listActiveTimeout = err;
        }
        if (this.tickHandle !== tickHandle) return;
        if (actives) {
          if (this.listActiveFailed) {
            this.listActiveGeneration += 1;
            this.listActiveFailed = false;
          }
          this.lastStorageResponseAt = now;
          const previousSchedules = new Map(this.activeSchedules);
          this.activeSchedules.clear();
          const activeIds = new Set(actives.map((sch) => sch.id));
          for (const scheduleId of this.invalidScheduleIds) {
            if (!activeIds.has(scheduleId)) this.invalidScheduleIds.delete(scheduleId);
          }
          let deferralsChanged = false;
          for (const scheduleId of this.consecutiveDeferrals.keys()) {
            if (!activeIds.has(scheduleId) && this.consecutiveDeferrals.delete(scheduleId)) {
              deferralsChanged = true;
            }
          }
          if (deferralsChanged) this.emitRuntimeState();
          for (const sch of actives) {
            const pendingWrite = this.pendingExpireWrites.get(sch.id);
            if (pendingWrite && pendingWrite.version <= sch.updatedAt) {
              if (this.mayIssueStorageRequest(expireWriteKey(sch.id))) {
                this.pendingExpireWrites.delete(sch.id);
              } else {
                this.logExpireWriteBackoff(sch.id, this.outstandingRequestCount(expireWriteKey(sch.id)));
              }
            }
            const previous = previousSchedules.get(sch.id);
            const cadenceChanged =
              !previous ||
              previous.cronExpr !== sch.cronExpr ||
              previous.timezone !== sch.timezone ||
              previous.intervalMs !== sch.intervalMs ||
              previous.manual !== sch.manual;
            // 拆除栅栏内的任务不回表：此刻行在库里还是 active，回表会让
            // 列表快照与派发守卫重新看到它（review r3 Codex P2）。
            if (this.residentTeardownFences.has(sch.id)) continue;
            const current = this.keepInvalidScheduleQuarantined(sch, now, cadenceChanged);
            this.activeSchedules.set(current.id, current);
          }
        } else {
          this.listActiveFailed = true;
        }
        const currentById = new Map((actives ?? []).map((sch) => [sch.id, sch]));
        let dispatchReadTimeout: StorageAwaitTimeoutError | undefined;
        for (const [runId, previous] of dispatchSnapshots) {
          let current: Schedule | null | undefined = currentById.get(previous.id);
          if (!current) {
            const readPromise = this.getGuardFallbackRead(previous.id);
            const remaining = preGateRemaining(preGateDeadline);
            if (remaining <= 0) {
              this.armGuardLateApply(runId, previous, readPromise);
              dispatchReadTimeout ??= new StorageAwaitTimeoutError('dispatchSnapshotGet');
              continue;
            }
            try {
              current = await withStorageTimeout(
                readPromise,
                Math.max(1, remaining),
                'dispatchSnapshotGet',
              );
            } catch (err) {
              if (err instanceof StorageAwaitTimeoutError) {
                dispatchReadTimeout = err;
                this.armGuardLateApply(runId, previous, readPromise);
                if (this.tickHandle !== tickHandle) return;
                continue;
              }
              throw err;
            }
          }
          if (this.tickHandle !== tickHandle) return;
          if (current && this.automaticDispatchSchedules.get(runId) === previous) {
            if (this.isSupersededSnapshot(current)) continue;
            this.automaticDispatchSchedules.set(runId, current);
          }
        }
        if (listActiveTimeout) throw listActiveTimeout;
        if (dispatchReadTimeout) throw dispatchReadTimeout;
      } catch (err) {
        if (err instanceof StorageAwaitTimeoutError) this.logPreGateTimeout(err.phase);
        else this.logger?.warn?.('scheduler: active-schedule DB sync failed', err);
      }
      if (this.tickHandle !== tickHandle) return;
      await this.runPreGatePhase('sweep', preGateDeadline, () => this.runSweepSingleFlight(now));
    }
    if (this.tickHandle !== tickHandle) return;
    await this.runPreGatePhase('retryPendingReplans', preGateDeadline, () => this.retryPendingReplans(now));
    if (this.tickHandle !== tickHandle) return;
    const due: Schedule[] = [];
    for (const sch of this.activeSchedules.values()) {
      if (this.canManageAutomaticSchedule?.(sch) === false) continue;
      // 拆除栅栏 choke：一切回表路径（reload / fireOne 尾部 / 过期兜底）最终都
      // 要经这里才能被派发，栅栏期间一律不认领（review r3 Codex P2）。
      if (this.residentTeardownFences.has(sch.id)) continue;
      // expireSchedule 只要在途(探针写 pending / 预算超时 / CAS 败者回读)一律
      // 返回 true → continue,本轮不派发;返回 false 的 !hasExpired 函数体是同步的,
      // 但 await 本身仍让渡一次微任务(见下方 await 后复检注释)。
      // 真正的认领后窗口在 insertRun 之后,由 fireOneInner 的 DB 真值复查扼流。
      if (await this.expireSchedule(sch, this.clock.now(), preGateDeadline)) continue;
      if (this.tickHandle !== tickHandle) return;
      // await 窗口后复检(review r11 Codex P1,家族口径同 runNow 落库窗口复查):
      // expireSchedule 声明为 async,await 即便走同步快路径也让渡一次微任务;
      // 窗口内完成的拆除(栅栏在持或缓存行已摘)不得再进 due。非 resident 行
      // 中途被摘同样不再可派发,一并保守跳过。
      if (this.residentTeardownFences.has(sch.id) || !this.activeSchedules.has(sch.id)) continue;
      if (sch.nextFireAt !== undefined && sch.nextFireAt <= now && !this.inflightByschedule.has(sch.id)) {
        due.push(sch);
      }
    }
    if (due.length === 0) {
      this.syncWaitingSchedules([]);
      this.resetGateLogState();
      return;
    }
    due.sort((a, b) => (a.nextFireAt ?? 0) - (b.nextFireAt ?? 0));
    const slots = Math.max(0, this.maxConcurrentRuns - this.countSlotsInUse());
    const toFire = due.slice(0, slots);
    const gatedSchedules = due.slice(slots);
    const gated = gatedSchedules.length;
    for (const sch of toFire) {
      this.activeSchedules.delete(sch.id);
    }
    const firePromises = toFire.map((schedule) => this.fireOne(schedule, tickHandle));
    this.syncWaitingSchedules(gatedSchedules);
    if (gated > 0) {
      this.logConcurrencyGateHolding(gatedSchedules);
    } else {
      this.resetGateLogState();
    }
    if (firePromises.length === 0) return;
    await Promise.all(firePromises);
  }

  private resetGateLogState(options?: { resetThrottle?: boolean }): void {
    this.lastGateLogSignature = null;
    this.gateLogSuppressedCount = 0;
    this.lastGateLogSuppressedAt = null;
    if (options?.resetThrottle) {
      this.lastGateLogAt = null;
    }
  }

  private buildGateLogSignature(gatedSchedules: readonly Schedule[]): string {
    const inFlight = [...this.inflightAttempts.values()]
      .map((attempt) => [attempt.runId, attempt.phase] as const)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const gated = gatedSchedules.map((schedule) => schedule.id).sort();
    return JSON.stringify([inFlight, gated]);
  }

  private logConcurrencyGateHolding(gatedSchedules: readonly Schedule[]): void {
    if (!this.logger?.info) return;
    const now = this.clock.now();
    const clockSteppedBack = this.lastGateLogAt !== null && now < this.lastGateLogAt;
    const elapsedMs =
      this.lastGateLogAt === null || clockSteppedBack
        ? Number.POSITIVE_INFINITY
        : now - this.lastGateLogAt;
    if (elapsedMs < GATE_LOG_THROTTLE_MS) return;

    const signature = this.buildGateLogSignature(gatedSchedules);
    const unchanged = !clockSteppedBack && this.lastGateLogSignature === signature;
    if (unchanged && elapsedMs < GATE_LOG_HEARTBEAT_MS) {
      if (this.lastGateLogSuppressedAt !== null && now < this.lastGateLogSuppressedAt) {
        this.lastGateLogSuppressedAt = now;
      } else if (
        this.lastGateLogSuppressedAt === null ||
        now - this.lastGateLogSuppressedAt >= GATE_LOG_THROTTLE_MS
      ) {
        this.gateLogSuppressedCount += 1;
        this.lastGateLogSuppressedAt = now;
      }
      return;
    }

    const suppressedCount = this.gateLogSuppressedCount;
    this.lastGateLogAt = now;
    this.lastGateLogSignature = signature;
    this.gateLogSuppressedCount = 0;
    this.lastGateLogSuppressedAt = now;
    this.logger.info('scheduler: concurrency gate holding due fires', {
      schedulerInstanceId: this.schedulerInstanceId,
      processId: this.processId,
      inFlight: this.inflightAttempts.size,
      slotsInUse: this.countSlotsInUse(),
      maxConcurrentRuns: this.maxConcurrentRuns,
      inFlightRuns: this.describeInflightRuns(now),
      gatedSchedules: gatedSchedules.map((schedule) => ({
        scheduleId: schedule.id,
        scheduleName: schedule.name,
        waitingMs: Math.max(0, now - (schedule.nextFireAt ?? now)),
      })),
      ...(suppressedCount > 0 ? { suppressedCount } : {}),
    });
  }

  private async runPreGatePhase(
    phase: string,
    deadline: number,
    work: () => Promise<void>,
  ): Promise<void> {
    const remaining = preGateRemaining(deadline);
    if (remaining <= 0) {
      this.logPreGateTimeout(phase);
      return;
    }
    try {
      await withStorageTimeout(work(), remaining, phase);
    } catch (err) {
      if (err instanceof StorageAwaitTimeoutError) {
        this.logPreGateTimeout(phase);
        return;
      }
      throw err;
    }
  }

  private logPreGateTimeout(phase: string): void {
    const now = this.clock.now();
    if (now - this.lastPreGateTimeoutLogAt < PRE_GATE_TIMEOUT_LOG_THROTTLE_MS) return;
    this.lastPreGateTimeoutLogAt = now;
    this.logger?.warn?.(
      'scheduler: pre-gate storage await timed out — skipping phase so due-fire can proceed',
      {
        schedulerInstanceId: this.schedulerInstanceId,
        processId: this.processId,
        phase,
        timeoutMs: this.preGateStorageTimeoutMs,
      },
    );
  }

  private logExpireWriteBackoff(scheduleId: string, outstanding: number): void {
    const now = this.clock.now();
    if (now - this.lastExpireWriteBackoffLogAt < PRE_GATE_TIMEOUT_LOG_THROTTLE_MS) return;
    this.lastExpireWriteBackoffLogAt = now;
    this.logger?.warn?.(
      'scheduler: expiry write retry capped — the write channel looks wedged',
      {
        schedulerInstanceId: this.schedulerInstanceId,
        processId: this.processId,
        scheduleId,
        outstanding,
        cap: MAX_OUTSTANDING_STORAGE_REQUESTS,
      },
    );
  }

  private async expireSchedule(
    schedule: Schedule,
    now: number,
    preGateDeadline?: number,
    storage: ScheduleRowStorage = this.storage,
  ): Promise<boolean> {
    if (!hasExpired(schedule, now)) return false;
    const pendingWrite = this.pendingExpireWrites.get(schedule.id);
    if (pendingWrite && pendingWrite.version >= schedule.updatedAt) return true;
    if (preGateDeadline !== undefined && preGateRemaining(preGateDeadline) <= 0) {
      this.logPreGateTimeout('expireSchedule');
      return true;
    }
    const budget = Math.max(1, preGateRemaining(
      preGateDeadline ?? Date.now() + this.preGateStorageTimeoutMs,
    ));
    if (!this.mayIssueStorageRequest(expireWriteKey(schedule.id))) return true;
    let updatePromise: Promise<Schedule | null> | undefined;
    let fallbackRead: Promise<Schedule | null> | undefined;
    const generation = this.lifecycleGeneration;
    try {
      updatePromise = storage.update(schedule.id, {
        status: 'expired', nextFireAt: undefined,
      }, schedule);
      this.trackPendingExpireWrite(schedule.id, schedule.updatedAt, updatePromise);
      const updated = await withStorageTimeout(updatePromise, budget, 'expireSchedule');
      if (generation !== this.lifecycleGeneration) return true;
      let current: Schedule | null;
      if (updated) {
        current = updated;
      } else {
        fallbackRead = this.getExpiryFallbackRead(schedule.id, storage);
        current = await withStorageTimeout(
          fallbackRead,
          Math.max(1, preGateRemaining(
            preGateDeadline ?? Date.now() + this.preGateStorageTimeoutMs,
          )),
          'expireSchedule',
        );
        if (generation !== this.lifecycleGeneration) return true;
      }
      if (current) {
        if (this.isSupersededSnapshot(current)) return true;
        this.refreshAutomaticDispatchSchedules(current);
        if (current.status === 'active') this.activeSchedules.set(current.id, current);
        else {
          this.activeSchedules.delete(schedule.id);
          // 过期落定：放掉在保执行体；幂等且安静（统一收口见 retireResident）。
          this.retireResident(current);
          if (this.consecutiveDeferrals.delete(schedule.id)) this.emitRuntimeState();
        }
      } else {
        this.activeSchedules.delete(schedule.id);
        if (this.consecutiveDeferrals.delete(schedule.id)) this.emitRuntimeState();
      }
      if (updated) this.emitScheduleChanged(schedule.id, updated);
    } catch (err) {
      if (err instanceof StorageAwaitTimeoutError) {
        this.logPreGateTimeout(err.phase);
        if (updatePromise) this.armExpireLateApply(schedule.id, updatePromise, generation, storage, fallbackRead);
        return true;
      }
      this.activeSchedules.set(schedule.id, schedule);
      this.logger?.warn?.('scheduler: could not persist deadline expiry', { scheduleId: schedule.id, error: String(err) });
    }
    return true;
  }

  private armExpireLateApply(
    scheduleId: string,
    update: Promise<Schedule | null>,
    generation: number,
    storage: ScheduleRowStorage,
    fallbackRead?: Promise<Schedule | null>,
  ): void {
    void update.then(
      (late) => {
        if (generation !== this.lifecycleGeneration) return;
        if (late) {
          if (this.isStaleExpireResult(late)) return;
          this.refreshAutomaticDispatchSchedules(late);
          if (late.status === 'active') this.activeSchedules.set(late.id, late);
          else {
            this.activeSchedules.delete(late.id);
            // 迟到收口同样是过期出口：执行体不放掉会孤儿悬挂（review r2 P1-3）。
            this.retireResident(late);
            if (this.consecutiveDeferrals.delete(late.id)) this.emitRuntimeState();
          }
          this.emitScheduleChanged(late.id, late);
          return;
        }
        const read = fallbackRead ?? this.getExpiryFallbackRead(scheduleId, storage);
        void read.then(
          (current) => {
            if (generation !== this.lifecycleGeneration) return;
            if (!current) return;
            if (this.isSupersededSnapshot(current)) return;
            this.refreshAutomaticDispatchSchedules(current);
            if (current.status === 'active') this.activeSchedules.set(current.id, current);
            else {
              this.activeSchedules.delete(current.id);
              // CAS 败者回读到 expired：同一收口（review r2 P1-3）。
              this.retireResident(current);
              if (this.consecutiveDeferrals.delete(current.id)) this.emitRuntimeState();
            }
          },
          () => undefined,
        );
      },
      () => undefined,
    );
  }

  private getExpiryFallbackRead(scheduleId: string, storage: ScheduleRowStorage): Promise<Schedule | null> {
    const existing = this.pendingExpireReads.get(scheduleId);
    if (existing && existing.generation >= this.listActiveGeneration) return existing.read;
    if (
      existing &&
      !this.mayIssueStorageRequest(expiryReadKey(scheduleId))
    ) {
      return existing.read;
    }
    const read = storage.get(scheduleId);
    this.pendingExpireReads.set(scheduleId, { read, generation: this.listActiveGeneration });
    this.trackOutstandingRequest(expiryReadKey(scheduleId), read);
    const clear = () => {
      const current = this.pendingExpireReads.get(scheduleId);
      if (current?.read === read) this.pendingExpireReads.delete(scheduleId);
    };
    void read.then(clear, clear);
    return read;
  }

  private getGuardFallbackRead(scheduleId: string): Promise<Schedule | null> {
    const existing = this.inFlightGuardReads.get(scheduleId);
    if (existing && existing.generation >= this.listActiveGeneration) return existing.read;
    if (
      existing &&
      !this.mayIssueStorageRequest(guardReadKey(scheduleId))
    ) {
      return existing.read;
    }
    const read = this.storage.get(scheduleId);
    this.guardReadIssueTokens.set(scheduleId, {});
    this.inFlightGuardReads.set(scheduleId, { read, generation: this.listActiveGeneration });
    this.trackOutstandingRequest(guardReadKey(scheduleId), read);
    const clear = () => {
      const current = this.inFlightGuardReads.get(scheduleId);
      if (current?.read === read) this.inFlightGuardReads.delete(scheduleId);
    };
    void read.then(clear, clear);
    return read;
  }

  private armGuardLateApply(runId: string, previous: Schedule, read: Promise<Schedule | null>): void {
    const token = this.guardReadIssueTokens.get(previous.id);
    void read.then(
      (value) => {
        if (!value) return;
        if (this.guardReadIssueTokens.get(previous.id) !== token) return;
        if (this.automaticDispatchSchedules.get(runId) !== previous) return;
        if (this.isSupersededSnapshot(value)) return;
        this.automaticDispatchSchedules.set(runId, value);
      },
      () => undefined,
    );
  }

  private isStaleExpireResult(late: Schedule): boolean {
    const cached = this.currentScheduleSnapshot(late.id);
    if (!cached) return false;
    if (cached.updatedAt > late.updatedAt) return true;
    return cached.expireAt !== late.expireAt;
  }

  private currentScheduleSnapshot(scheduleId: string): Schedule | undefined {
    const cached = this.activeSchedules.get(scheduleId);
    let newest = cached;
    for (const snapshot of this.automaticDispatchSchedules.values()) {
      if (snapshot.id !== scheduleId) continue;
      if (!newest || snapshot.updatedAt > newest.updatedAt) newest = snapshot;
    }
    return newest;
  }

  private isSupersededSnapshot(current: Schedule): boolean {
    const cached = this.currentScheduleSnapshot(current.id);
    return Boolean(cached && current.updatedAt < cached.updatedAt);
  }

  private outstandingRequestCount(key: string): number {
    return this.outstandingRequests.get(key)?.size ?? 0;
  }

  private trackOutstandingRequest(key: string, request: Promise<unknown>): boolean {
    if (this.outstandingRequestCount(key) >= MAX_OUTSTANDING_STORAGE_REQUESTS) return false;
    const token = { issuedAt: this.clock.now() };
    const live = this.outstandingRequests.get(key) ?? new Set<{ issuedAt: number }>();
    live.add(token);
    this.outstandingRequests.set(key, live);
    const clear = () => {
      const current = this.outstandingRequests.get(key);
      if (current?.has(token)) {
        current.delete(token);
        if (current.size === 0) this.outstandingRequests.delete(key);
      } else {
        const orphans = this.outstandingOrphans.get(key);
        if (!orphans?.has(token)) return;
        orphans.delete(token);
        if (orphans.size === 0) this.outstandingOrphans.delete(key);
      }
      this.lastStorageResponseAt = this.clock.now();
      this.outstandingProbes.delete(key);
    };
    void request.then(clear, clear);
    return true;
  }

  private mayIssueStorageRequest(key: string): boolean {
    const live = this.outstandingRequests.get(key);
    if ((live?.size ?? 0) < MAX_OUTSTANDING_STORAGE_REQUESTS) return true;
    const oldest = live?.values().next().value;
    if (!oldest) return true;
    const now = this.clock.now();
    if (now - oldest.issuedAt < OUTSTANDING_REQUEST_ORPHAN_MS) return false;
    const probe = this.outstandingProbes.get(key);
    if (probe && now < probe.nextProbeAt) return false;
    if ((this.outstandingOrphans.get(key)?.size ?? 0) >= MAX_OUTSTANDING_PROBES) return false;
    if (this.lastStorageResponseAt === 0 || now - this.lastStorageResponseAt > OUTSTANDING_PROBE_MAX_MS) {
      return false;
    }
    const backoffMs = probe?.backoffMs ?? OUTSTANDING_PROBE_BASE_MS;
    this.outstandingProbes.set(key, {
      nextProbeAt: now + backoffMs,
      backoffMs: Math.min(backoffMs * 2, OUTSTANDING_PROBE_MAX_MS),
    });
    live.delete(oldest);
    if (live.size === 0) this.outstandingRequests.delete(key);
    const orphans = this.outstandingOrphans.get(key) ?? new Set<{ issuedAt: number }>();
    orphans.add(oldest);
    this.outstandingOrphans.set(key, orphans);
    this.logger?.warn?.('scheduler: capped storage path probed for recovery', {
      key,
      oldestAgeMs: now - oldest.issuedAt,
      cap: MAX_OUTSTANDING_STORAGE_REQUESTS,
      orphans: orphans.size,
    });
    return true;
  }

  private trackPendingExpireWrite(
    scheduleId: string,
    version: number,
    update: Promise<Schedule | null>,
  ): void {
    this.pendingExpireWrites.set(scheduleId, { version, update });
    this.trackOutstandingRequest(expireWriteKey(scheduleId), update);
    const clear = () => {
      const tracked = this.pendingExpireWrites.get(scheduleId);
      if (tracked && tracked.update === update) this.pendingExpireWrites.delete(scheduleId);
    };
    void update.then(clear, clear);
  }

  private refreshAutomaticDispatchSchedules(schedule: Schedule): void {
    for (const [runId, previous] of this.automaticDispatchSchedules) {
      if (previous.id === schedule.id) this.automaticDispatchSchedules.set(runId, schedule);
    }
  }

  private async fireOne(schedule: Schedule, tickHandle: ReturnType<typeof setInterval> | null): Promise<void> {
    if (this.tickHandle !== tickHandle || this.canTick?.() === false) return;
    const runId = this.generateId();
    const now = this.clock.now();
    this.beginInflightAttempt({
      scheduleId: schedule.id,
      scheduleName: schedule.name,
      runId,
      source: 'automatic',
      executionMode: schedule.executionMode ?? 'agent',
      slotWaitMs: Math.max(0, now - (schedule.nextFireAt ?? now)),
      phase: 'claiming',
    });
    this.automaticDispatchSchedules.set(runId, schedule);
    try {
      await this.fireOneInner(schedule, runId, this.captureFireContext?.());
    } finally {
      this.automaticDispatchSchedules.delete(runId);
      this.finishInflightAttempt(runId);
    }
  }

  private async fireOneInner(schedule: Schedule, runId: string, assertFireContext?: () => void): Promise<void> {
    const plannedFireAt = schedule.nextFireAt;
    const scheduledIntervalMs = schedule.intervalMs;
    if (schedule.nextFireAt !== undefined) {
      let claimed: Schedule | null;
      try {
        const expectedUpdatedAt = this.canManageAutomaticSchedule ? schedule.updatedAt : undefined;
        claimed = await this.storage.claimDueFire(schedule.id, schedule.nextFireAt, expectedUpdatedAt);
      } catch (err) {
        this.logger?.warn?.('scheduler: claimDueFire errored, retry next tick', {
          scheduleId: schedule.id,
          error: String(err),
        });
        this.activeSchedules.set(schedule.id, schedule);
        return;
      }
      if (!claimed) {
        const fresh = await this.storage.get(schedule.id);
        if (fresh && fresh.status === 'active') this.activeSchedules.set(fresh.id, fresh);
        else this.activeSchedules.delete(schedule.id);
        this.logger?.info?.('scheduler: due fire already claimed elsewhere, skipped', {
          scheduleId: schedule.id,
        });
        return;
      }
      if (this.automaticDispatchSchedules.get(runId) === schedule) {
        this.automaticDispatchSchedules.set(runId, claimed);
      }
      schedule = claimed;
      if (await this.expireSchedule(schedule, this.clock.now())) return;
      try {
        computeNextFireAt(schedule, this.clock.now());
        this.invalidScheduleIds.delete(schedule.id);
      } catch (err) {
        this.invalidScheduleIds.add(schedule.id);
        this.logger?.warn?.('scheduler: quarantined invalid schedule after due-fire claim', {
          scheduleId: schedule.id,
          error: String(err),
        });
        return;
      }
    }
    this.updateInflightAttempt(runId, 'persisting');
    const firedAt = this.clock.now();
    const initialRun: ScheduleRun = {
      id: runId,
      scheduleId: schedule.id,
      firedAt,
      ...(schedule.prTrigger || schedulePrTriggers(schedule).length > 0
        ? { triggerSource: 'pr-check' as const }
        : {}),
      status: 'running',
      costAttribution: schedule.executionMode === 'script' ? 'zero' : 'unavailable',
      heartbeatAt: firedAt,
    };
    try {
      await this.storage.insertRun(initialRun);
    } catch (err) {
      this.logger?.error?.('insertRun failed', err);
      return;
    }
    // 拆除竞态守卫(review r4):claim 只锁触发槽位,不锁行。claim→registerInflight
    // 的 await 期间 pause/update(impacted)/delete 可落库,claim 快照感知不到,不
    // 复查就给已拆除的任务投递事件。拆除「进行中」由栅栏子句拦(行归属拆除方,
    // 不回填不动表);拆除「已完成」由 abortInflightAndWait 的 claim 阶段打标拦
    // (见该函数与下方停机守卫的合并判定)——管线内不读存储:派发链插存储读会
    // 改变重放脚本可见的调用序列,且读失败需要新的失败语义。
    if (this.residentTeardownFences.has(schedule.id)) {
      try {
        await this.storage.updateRun(runId, {
          status: 'aborted', finishedAt: this.clock.now(), readAt: this.clock.now(),
          errorMsg: 'schedule torn down before dispatch',
        });
      } catch (err) {
        this.logger?.warn?.('scheduler: failed to mark pre-dispatch run aborted', {
          runId, error: String(err),
        });
      }
      this.logger?.info?.('scheduler: due fire dropped, schedule torn down during claim->persist', {
        scheduleId: schedule.id,
        runId,
      });
      // 收尾 attempt 并清掉 claim 阶段残标:不收尾的话拆除方的 pendingCount 永不
      // 归零,只能等 5s 上限;finishInflightAttempt 幂等且让位强制收口。
      this.finishInflightAttempt(runId);
      return;
    }
    // stop() 竞态守卫(codex review P1):前置 await(claimDueFire/insertRun)期间
    // stop() 会清掉 attempt,且此时还没有 controller 可 abort 本 continuation。恢复后
    // attempt 已不在账就不得再登记 controller/索引——悬挂登记会让停机后同实例的每次
    // begin 都被不变量断言拦下。尚未派发的运行没有可恢复的 user turn，取消即可。
    const claimTeardownAborted = this.claimTeardownAbortedRunIds.delete(runId);
    if (!this.inflightAttempts.has(runId) || claimTeardownAborted) {
      if (!this.consumeAbandonedRun(runId)) {
        await this.storage.updateRun(runId, {
          status: 'aborted', finishedAt: this.clock.now(), readAt: this.clock.now(),
          errorMsg: claimTeardownAborted ? 'schedule teardown in progress' : 'scheduler stopped before dispatch',
        });
      }
      this.logger?.info?.('scheduler: attempt released during pre-register await (stopped); dropping fire', {
        schedulerInstanceId: this.schedulerInstanceId,
        processId: this.processId,
        runId,
        scheduleId: schedule.id,
      });
      return;
    }
    const controller = new AbortController();
    this.registerInflight(schedule.id, runId, controller);
    if (schedule.silentWhenIdle) {
      this.silencedRuns.add(runId);
    }
    this.emitEvent({
      type: 'fired',
      scheduleId: schedule.id,
      runId,
      ...(schedule.silentWhenIdle ? { silent: true } : {}),
    });

    let sessionId: string | undefined;
    let resultText: string | undefined;
    let runError: string | undefined;
    let queueInterrupted = false;
    let deferred = false;
    let deferRetryMs: number | undefined;
    let deferReason: string | undefined;
    let skipped = false;
    let residentQuiet = false;
    let preRunCheckSucceeded = false;
    let knownSessionId: string | undefined;
    this.updateInflightAttempt(runId, 'running');
    const assertAgentContext = schedule.executionMode === 'script' ? undefined : assertFireContext;
    try {
      assertAgentContext?.();
      // 持续运行：到点/手动/唤醒都是「投递事件」。投递前先保证执行体已就绪；
      // 钩子缺失或未在事件硬上限内就绪 → 本轮以「执行体未就绪」失败收尾
      // （spec「触发是投递」）。
      if (schedule.lifecycle === 'resident') {
        await this.ensureResidentExecutorForFire(schedule, controller.signal);
        // 等待执行体期间被中止（pause/delete/stop）：本轮直接以 aborted 收尾，
        // 不再把已中止的 signal 交给 runner——script runner 第一方接 signal，
        // 拿到已中止的 signal 会让 fire 永不返回，settlement 等待只能耗满超时。
        if (controller.signal.aborted) {
          throw new Error('resident executor wait aborted');
        }
      }
      if (schedule.targetSessionId) {
        await this.validateTargetSession?.(schedule.targetSessionId, 'fire', schedule);
      }
      assertAgentContext?.();
      const result = await this.runner.fire(schedule, {
        timed: true,
        runId,
        firedAt,
        assertFireContext: assertAgentContext,
        signal: controller.signal,
        canDispatch: () => !hasExpired(this.automaticDispatchSchedules.get(runId) ?? schedule, this.clock.now()),
        onSessionBound: this.buildOnSessionBound(schedule.id, runId),
        onPreRunHookCompleted: this.buildOnPreRunHookCompleted(schedule.id, runId, firedAt, (hook) => {
          preRunCheckSucceeded = hook.checkSucceeded === true;
        }),
        onTurnActive: this.buildOnTurnActive(runId),
        createChildRun: this.buildCreateChildRun(schedule.id, firedAt),
        onQueueWaitStart: this.buildOnQueueWaitStart(runId),
        endQueueWait: this.buildEndQueueWait(runId),
        onRunnerNotified: this.buildOnRunnerNotified(runId),
        onProgress: this.buildOnProgress(runId),
      });
      sessionId = result.sessionId;
      resultText = result.resultText;
      residentQuiet = result.quiet === true;
      deferred = result.deferred ?? false;
      deferRetryMs = result.deferRetryMs;
      deferReason = result.deferReason;
      skipped = result.skipped ?? false;
    } catch (err) {
      runError = err instanceof Error ? err.message : String(err);
      queueInterrupted = err instanceof ScheduleQueueInterruptedError;
      this.logger?.warn?.('schedule fire failed', { scheduleId: schedule.id, runId, error: runError });
    } finally {
      knownSessionId = this.resolveTerminalSessionId(runId, sessionId, schedule.targetSessionId);
      this.unregisterInflight(schedule.id, runId);
      this.updateInflightAttempt(runId, 'finalizing');
    }

    if (this.consumeAbandonedRun(runId)) {
      this.silencedRuns.delete(runId);
      this.quietFailedRuns.delete(runId);
      return;
    }

    const wasAborted = queueInterrupted || this.wasRunAborted(schedule, controller.signal, runError);
    const stallAborted = this.wasStallAborted(runId);

    const finishedAt = this.clock.now();

    if (deferred && !wasAborted) {
      try {
        await this.storage.deleteRun(runId);
      } catch (err) {
        this.logger?.warn?.('deleteRun on defer failed', { scheduleId: schedule.id, runId, error: String(err) });
      }
      this.silencedRuns.delete(runId);
      this.quietFailedRuns.delete(runId);
      const deferral = this.recordDeferral(schedule.id, runId, finishedAt, deferRetryMs ?? 60_000, deferReason);
      const retryAt = finishedAt + deferral.retryMs;
      const updated = await this.updateSchedulingSnapshot(schedule.id, (current) => ({
        ...(deferReason !== TASK_MOVING_DEFER_REASON || (plannedFireAt !== undefined &&
          current.status === 'active' && current.nextFireAt === undefined && current.manual === schedule.manual)
          ? { nextFireAt: beforeDeadline(current, retryAt) } : {}),
        ...(current.status === 'active' && hasExpired(current, finishedAt) ? { status: 'expired' as const } : {}),
      }));
      if (updated && updated.status === 'active') {
        this.activeSchedules.set(updated.id, updated);
      } else {
        this.activeSchedules.delete(schedule.id);
        // 顺延落库顺带把行标成 expired(到期/用尽):这条早退绕过了终态收口,必须
        // 就地放掉执行体,否则行已不在 activeSchedules、后续到期扫描也扫不到,
        // 在保执行体要一直挂到停机(统一收口见 retireResident;r29 codex P2)。
        this.retireResident(updated);
      }
      // 'deferred' 配对先前的 'fired',让 UI 清掉 ephemeral running 态(不留可见 run);
      // 'changed' 让列表 revalidate 新的 nextFireAt。
      this.emitEvent({
        type: 'deferred',
        scheduleId: schedule.id,
        runId,
        ...(deferReason ? { deferReason } : {}),
        consecutiveDeferrals: deferral.count,
      });
      this.emitScheduleChanged(schedule.id, updated?.status === 'expired' ? updated : undefined);
      return;
    }
    if (!controller.signal.aborted || stallAborted) {
      this.consecutiveDeferrals.delete(schedule.id);
    }

    let skippedPersisted = false;
    try {
      if (stallAborted) {
        const errorMsg = this.describeStallAbort(runError);
        try {
          await this.storage.updateRun(runId, {
            status: 'failed',
            finishedAt,
            errorMsg,
            ...(knownSessionId ? { sessionId: knownSessionId } : {}),
          });
          this.emitFailed(schedule.id, runId, errorMsg, knownSessionId);
        } finally {
          if (this.needsForcedFailureNotification(runId)) {
            void this.notifyForcedFailure(schedule.id, runId, errorMsg);
          }
        }
      } else if (wasAborted) {
        await this.storage.updateRun(runId, {
          status: 'aborted',
          finishedAt,
          errorMsg: queueInterrupted && !controller.signal.aborted
            ? runError
            : 'cancelled by user (schedule deleted or paused)',
          readAt: finishedAt,
          ...(knownSessionId ? { sessionId: knownSessionId } : {}),
        });
        this.emitFailed(schedule.id, runId, 'aborted', knownSessionId);
      } else if (runError !== undefined) {
        const quietFailure = this.quietFailedRuns.has(runId);
        await this.storage.updateRun(runId, {
          status: 'failed',
          finishedAt,
          errorMsg: runError,
          ...(quietFailure ? { readAt: finishedAt } : {}),
          ...(knownSessionId ? { sessionId: knownSessionId } : {}),
        });
        this.emitFailed(schedule.id, runId, runError, knownSessionId, quietFailure);
      } else if (skipped) {
        await this.storage.updateRun(runId, {
          status: 'skipped',
          sessionId: sessionId || undefined,
          finishedAt,
          costAttribution: 'zero',
          resultText,
          readAt: finishedAt,
        });
        skippedPersisted = true;
      } else {
        const finalSessionId = sessionId ?? '';
        // 静默 run(agent 经 silenceInflightRuns 声明"本轮无需关注")与持续运行的
        // 安静结局(runner 以 quiet=true 结束:本轮没有值得打扰用户的发现,spec
        // 「安静结局」)同样处理:落库生而已读,completed 事件带 silenced;失败与
        // 人工停止不豁免(异常必须可见)。
        const quietSuccess = residentQuiet || this.silencedRuns.has(runId);
        await this.storage.updateRun(runId, {
          status: 'success',
          sessionId: finalSessionId,
          finishedAt,
          resultText,
          ...(quietSuccess ? { readAt: finishedAt } : {}),
        });
        this.schedulesWithKnownCleanCheck.add(schedule.id);
        this.emitEvent({
          type: 'completed',
          scheduleId: schedule.id,
          runId,
          sessionId: finalSessionId,
          ...(quietSuccess ? { silenced: true } : {}),
        });
      }
    } catch (err) {
      this.logger?.error?.(
        'scheduler: run terminal persistence failed; continuing so the schedule still gets replanned',
        {
          schedulerInstanceId: this.schedulerInstanceId,
          processId: this.processId,
          scheduleId: schedule.id,
          runId,
          error: String(err),
        },
      );
    }
    this.silencedRuns.delete(runId);
    this.quietFailedRuns.delete(runId);

    const replanInterruptedQueue = queueInterrupted && !controller.signal.aborted;
    if (wasAborted && !stallAborted && !replanInterruptedQueue) return;

    const finish = () =>
      this.finishRunSchedule(schedule, firedAt, finishedAt, 'automatic', undefined, plannedFireAt, scheduledIntervalMs,
        replanInterruptedQueue && !stallAborted, runId);
    if (skippedPersisted) {
      await this.finishSkippedRun(schedule, runId, sessionId ?? '', preRunCheckSucceeded, finish);
    } else {
      const updated = await finish();
      this.emitScheduleChanged(schedule.id, updated?.status !== schedule.status ? updated : undefined);
    }
  }

  private async finishSkippedRun(
    schedule: Schedule,
    runId: string,
    sessionId: string,
    preRunCheckSucceeded: boolean,
    finish: () => Promise<Schedule | null>,
  ): Promise<void> {
    let updated: Schedule | null = null;
    try {
      updated = await finish();
    } finally {
      const recoversPotentialFailure =
        preRunCheckSucceeded && !this.schedulesWithKnownCleanCheck.has(schedule.id);
      if (preRunCheckSucceeded) this.schedulesWithKnownCleanCheck.add(schedule.id);
      this.emitEvent({
        type: 'skipped',
        scheduleId: schedule.id,
        runId,
        sessionId,
        ...(updated
          ? {
              lastFiredAt: updated.lastFiredAt,
              lastFinishedAt: updated.lastFinishedAt,
              nextFireAt: updated.nextFireAt,
            }
          : {}),
        ...(preRunCheckSucceeded ? { preRunCheckSucceeded: true } : {}),
      });
      const statusChanged = updated?.status !== schedule.status;
      if (statusChanged || recoversPotentialFailure) {
        this.emitScheduleChanged(schedule.id, statusChanged ? updated : undefined);
      }
    }
  }

  private async updateSchedulingSnapshot(
    id: string,
    buildPatch: (current: Schedule) => Partial<Schedule>,
  ): Promise<Schedule | null> {
    for (;;) {
      const current = await this.storage.get(id);
      if (!current) return null;
      const updated = await this.storage.update(id, buildPatch(current), current);
      if (updated) return updated;
    }
  }

  private async finishRunSchedule(
    schedule: Schedule,
    firedAt: number,
    finishedAt: number,
    source: 'automatic' | 'pr-watch' | 'run-now' | 'recovery',
    watchTrigger?: ScheduleRunTrigger,
    plannedFireAt?: number,
    scheduledIntervalMs?: number,
    interruptedAutomaticRun = false,
    settlingRunId?: string,
  ): Promise<Schedule | null> {
    const updated = await this.updateSchedulingSnapshot(schedule.id, (current) => {
      if (interruptedAutomaticRun && (current.status !== 'active' || !current.recurring || current.manual ||
          current.nextFireAt !== undefined)) return {};
      const ownsSchedule = source === 'automatic' || (source === 'recovery' &&
        !current.manual && (current.lastFiredAt === undefined || current.lastFiredAt < firedAt));
      const patch: Partial<Schedule> = { lastFinishedAt: finishedAt };
      if (ownsSchedule) {
        patch.lastFiredAt = interruptedAutomaticRun
          ? Math.max(current.lastFiredAt ?? firedAt, firedAt)
          : firedAt;
        if (current.recurring) {
          let nextAt: number;
          if (current.intervalMs !== undefined) {
            const intervalMs = current.intervalMs;
            const delayedByBacklog =
              source === 'automatic' &&
              plannedFireAt !== undefined &&
              scheduledIntervalMs === intervalMs &&
              firedAt - plannedFireAt >= OVERDUE_PHASE_PRESERVE_MS &&
              finishedAt - firedAt < intervalMs / 2;
            nextAt = delayedByBacklog
              ? nextIntervalFire(
                  current.createdAt <= finishedAt ? current.createdAt : plannedFireAt,
                  intervalMs,
                  finishedAt + Math.floor(intervalMs / 2),
                )
              : finishedAt + intervalMs;
          } else {
            nextAt = nextCronOrMonthlyFire(current.cronExpr, finishedAt, current.timezone);
          }
          patch.nextFireAt = beforeDeadline(current, nextAt);
        } else if (current.status !== 'paused') {
          patch.status = 'expired';
          patch.nextFireAt = undefined;
        }
      } else if (
        source === 'pr-watch' &&
        current.status === 'active' &&
        current.recurring &&
        !current.manual &&
        current.nextFireAt !== undefined &&
        sameSingleWatchedPr(current, watchTrigger)
      ) {
        if (current.intervalMs !== undefined) {
          patch.nextFireAt = beforeDeadline(current, finishedAt + current.intervalMs);
        } else if (current.nextFireAt <= finishedAt) {
          patch.nextFireAt = beforeDeadline(
            current,
            nextCronOrMonthlyFire(current.cronExpr, finishedAt, current.timezone),
          );
        }
      }
      if (current.status === 'expired' || (current.status === 'active' && hasExpired(current, finishedAt))) {
        patch.status = 'expired';
        patch.nextFireAt = undefined;
      }
      return patch;
    });
    if (updated?.status === 'active') this.activeSchedules.set(updated.id, updated);
    else {
      this.activeSchedules.delete(schedule.id);
      // 到期/用尽而结束的持续运行：放掉执行体（过期悬挂是 review P1-4 的工程
      // 决定，spec 原文未列；统一收口见 retireResident）。
      this.retireResident(updated, settlingRunId);
    }
    return updated;
  }

  async runNow(id: string, options?: RunNowOptions): Promise<{ runId: string; deferred?: boolean; silenced?: boolean }> {
    const runId = this.generateId();
    const automaticRunNow = Boolean(
      options?.webhook || (options?.deferToCaller && options?.trigger?.source === 'pr-status'),
    );
    if (this.stopRequested) {
      if (automaticRunNow) return { runId, deferred: true };
      throw new Error(`scheduler stopped; refusing runNow (scheduleId=${id})`);
    }
    if (automaticRunNow && (this.inflightByschedule.has(id)
      || this.countSlotsInUse() >= this.maxConcurrentRuns)) return { runId, deferred: true };
    this.beginInflightAttempt({
      scheduleId: id,
      runId,
      source: 'run-now',
      phase: 'loading',
    });
    try {
      return await this.runNowInner(id, runId, options);
    } finally {
      this.finishInflightAttempt(runId);
    }
  }

  async resumeInterruptedRun(
    sessionId: string,
    runner: ScheduleRunner = this.runner,
  ): Promise<{ completion: Promise<{ runId: string; deferred?: boolean }> } | null> {
    if (!this.storage.claimInterruptedRun || !this.started) return null;
    if (this.manualContinuations.has(sessionId)) {
      throw new Error('Interrupted scheduled run is already continuing');
    }
    this.manualContinuations.add(sessionId);
    try {
      const assertFireContext = this.captureFireContext?.();
      const run = await this.storage.claimInterruptedRun(sessionId, this.clock.now());
      if (!run) {
        this.manualContinuations.delete(sessionId);
        return null;
      }
      if (!this.started) {
        await this.storage.updateRun(run.id, { status: 'interrupted', errorMsg: 'app restarted' });
        throw new Error('scheduler stopped while resuming interrupted run');
      }
      this.beginInflightAttempt({ scheduleId: run.scheduleId, runId: run.id, source: 'run-now', phase: 'loading' });
      this.buildOnTurnActive(run.id)(sessionId);
      const completion = this.runNowInner(run.scheduleId, run.id, undefined, run, runner, assertFireContext)
        .finally(() => {
          this.finishInflightAttempt(run.id);
          this.manualContinuations.delete(sessionId);
        });
      return { completion };
    } catch (error) {
      this.manualContinuations.delete(sessionId);
      throw error;
    }
  }

  /** 内存派发可见性：activeSchedules 在册，或该任务有自动派发轮在途（tick 摘行
   * 窗口）。用于手动投递的拆除复查与非活跃结算判定，避免把 tick 自摘行误判
   * 为拆除。 */
  private isScheduleDispatchableInMemory(id: string): boolean {
    if (this.activeSchedules.has(id)) return true;
    for (const s of this.automaticDispatchSchedules.values()) {
      if (s.id === id) return true;
    }
    return false;
  }

  /** 本调度器是否还有别的在飞使用者占用该任务的执行体。
   *
   * `isScheduleDispatchableInMemory` 只看得见「自动派发」那半边：手动 runNow 的
   * 并发重入不受 automaticRunNow 闸门约束（用户显式动作要即时响应），也从不进入
   * automaticDispatchSchedules。因此两次手动 run 重叠时，先结算那次会以为执行体
   * 无人使用而放掉，把兄弟 run 正在用的事件打断（codex r27 P2）。
   *
   * inflightAttempts 是全局在飞登记表（含手动 run），是这里唯一完整的视野。
   * 调用方传入自己的 runId：当前 run 的 attempt 由外层 finally 注销，不豁免会
   * 永远判为「还有人用」。 */
  private hasOtherInflightUses(scheduleId: string, exceptRunId?: string): boolean {
    for (const attempt of this.inflightAttempts.values()) {
      if (attempt.scheduleId !== scheduleId) continue;
      if (attempt.runId !== exceptRunId) return true;
    }
    return false;
  }

  /** 过期收口放掉执行体前的手动使用者判据（review r32 Codex P2）：`runNow` 对
   * expired 行是受支持的流程（列表显式提供「立即运行」，`runNowInner` 不做状态
   * 门控），而它的整个生命周期都登记在 inflightAttempts 里。但
   * abortInflightAndWait 只扫 automatic 源、刻意跳过 run-now（见该函数注释），
   * 收口因此看不见正握着执行体的手动 run。
   *
   * 只认 run-now 源：automatic 源的 run 由 abortInflightAndWait 中止并等待，超时
   * 也该放掉（否则执行体永久悬挂）；run-now 不被收口中止，放掉会打断调用方自己
   * 的事件（spec「触发是投递」）。手动结算路径自带 releaseUnownedPausedHolderFor
   * 兜底放掉，所以这里放过不会留下孤儿。 */
  private hasInflightManualUse(scheduleId: string): boolean {
    for (const attempt of this.inflightAttempts.values()) {
      if (attempt.scheduleId === scheduleId && attempt.source === 'run-now') return true;
    }
    return false;
  }

  private async runNowInner(id: string, runId: string, options?: RunNowOptions, recovery?: ScheduleRun, runner: ScheduleRunner = this.runner, assertFireContext = this.captureFireContext?.()): Promise<{ runId: string; deferred?: boolean; silenced?: boolean }> {
    let continuationAccepted = false;
    // 非活跃行手动结算放掉执行体（review r5 A3 / r9 Codex P2）：任务列表允许强投
    // 暂停行；结算时行仍非在册且无自动派发在途 → 本次持有无归属，放掉（release
    // 幂等且安静；expired 已由 retireResident 放过，二次放掉无害）。声明在 try 外
    // 并显式传参：终局写失败的 catch 兜底也要调它，那时 runNowInner 块内的局部
    // 变量均已出栈，只能经 settledSchedule/settledWasAborted 捕获。
    const releaseUnownedPausedHolderFor = async (
      schedule: Schedule,
      wasAborted: boolean,
    ): Promise<void> => {
      if (
        schedule.lifecycle === 'resident' &&
        !wasAborted &&
        !this.isScheduleDispatchableInMemory(schedule.id)
      ) {
        // 判据与放掉必须同处一条 lane（review r36 Codex P2）：释放钩子挂在这个保留态
        // 之外时，用户点恢复可以先落库并 ensure 出替代执行体，随后旧放掉把替代者停掉，
        // 留下没有执行体的活动行。把「复查 + 放掉」整体排进 per-schedule lane 后，复活
        // 要么在复查之前落库（这里看到 active，放手不动），要么排在放掉之后（替代者由
        // 它自己拉起）。临界区只跨这一次钩子，不跨 abortInflightAndWait —— 跨后者会与
        // 在飞 run 的结算形成等待环（review r27/r4 的形态）。
        const releaseCurrentHolder = async (): Promise<void> => {
          const fresh = await this.storage.get(schedule.id).catch(() => undefined);
          if (
            fresh &&
            fresh.status !== 'active' &&
            // 判据取在最后一个 await 之后（codex r27 P2）：`isScheduleDispatchableInMemory`
            // 只看得见自动派发那半边，手动 runNow 从不入册也不去重，兄弟手动 run 与
            // 在飞 ensure 都是这个执行体的真实使用者；放掉会打断它们的事件。仓库存取
            // 期间在飞者可能已自行结算，所以只在放掉前的最后一刻下判断。
            !this.hasOtherInflightUses(schedule.id, runId) &&
            !this.hasResidentEnsure(schedule.id)
          ) {
            await this.releaseResidentExecutorQuiet(fresh);
          }
        };
        await this.serializeScheduleMutation(schedule.id, releaseCurrentHolder);
      }
    };
    let settledSchedule: Schedule | null = null;
    let settledWasAborted = false;
    try {
    const schedule = await this.storage.get(id);
    settledSchedule = schedule;
    if (!schedule || (schedule.source === 'bot' && !options?.internalRoutine))
      throw new Error(`Schedule not found: ${id}`);
    assertScheduleMutationGuard(options?.expectedSchedule, schedule);
    this.assertScheduleAvailable?.(schedule);
    const assertAgentContext = schedule.executionMode === 'script' ? undefined : assertFireContext;
    if (recovery && schedule.status !== 'active') {
      await this.storage.updateRun(runId, { status: 'interrupted', errorMsg: 'app restarted' });
      return { runId, deferred: true };
    }
    this.updateInflightAttempt(runId, 'persisting', schedule);
    // 入窗快照（review r5 A1）：后续 lastFiredAt 落库等 await 窗口内 pause/
    // delete 可整体完成且手动 run 未登记（abortInflightAndWait 不可见），
    // 需要在最后一个等待后以「是否仍在册」复查。
    const dispatchableAtEntry = !recovery && this.isScheduleDispatchableInMemory(schedule.id);
    const firedAt = recovery?.firedAt ?? this.clock.now();
    const initialRun: ScheduleRun = {
      id: runId,
      scheduleId: schedule.id,
      firedAt,
      status: 'running',
      costAttribution: schedule.executionMode === 'script' ? 'zero' : 'unavailable',
      heartbeatAt: firedAt,
      ...(options?.webhook ? { triggerSource: 'webhook' as const } : options?.trigger?.source === 'pr-status' ? { triggerSource: 'pr-status' as const } : {}),
    };
    if (initialRun.triggerSource === 'pr-status' && options?.mrObservation) {
      initialRun.mrObservation = options.mrObservation;
    }
    if (!recovery) await this.storage.insertRun(initialRun);
    if (!recovery && options?.onRunCreated) {
      try {
        await options.onRunCreated();
      } catch (error) {
        await this.storage.deleteRun(runId).catch(() => undefined);
        throw error;
      }
    }
    // 拆除竞态守卫(review r4):runNow 未与 pause/delete 串行化(serializeSchedule
    // Mutation 只盖 CRUD),insertRun 的 await 窗口内拆除可开栅栏。以内存栅栏单
    // 子句复查(不读存储,理由同 fireOneInner):手工强投本身是用户主动行为,对
    // 已 paused/expired 行放行(r3 恢复路径语义);只拦「拆除进行中」,避免给
    // 正在拆除的任务落一笔新 run。fail-closed 时 run 已标记 aborted,调用方拿
    // 到 runId 而不抛错,"跑了但没有事件"即可见结果。
    if (!recovery) {
      if (this.residentTeardownFences.has(schedule.id)) {
        try {
          await this.storage.updateRun(runId, {
            status: 'aborted', finishedAt: this.clock.now(), readAt: this.clock.now(),
            errorMsg: 'schedule torn down before dispatch',
          });
        } catch (err) {
          this.logger?.warn?.('scheduler: failed to mark pre-dispatch runNow aborted', {
            runId, error: String(err),
          });
        }
        this.logger?.info?.('scheduler: manual run dropped, schedule teardown in progress', {
          scheduleId: schedule.id,
          runId,
        });
        return { runId };
      }
    }
    // 立刻把 lastFiredAt 落到 schedule row —— 不等 finished，让 UI 列表立刻反映
    // "刚跑了一次"。同时若 activeSchedules 里有这条，同步内存副本。
    // 捕获返回值（review r9 Codex P1）：预登记 await 窗口内 delete 可整体完成
    // （排水看不见未登记的 run，r9 起 delete 改栅栏先行也关不住「删除先于
    // 恢复」的变体），update 对已删行返回 null（内存与 Drizzle 存储同语义），
    // 以此识别行已删，不再为已删任务拉起执行体/投递。无 expected → 无 CAS，
    // null 只可能意味着行不存在。
    const updatedSchedule = !recovery
      ? await this.storage.update(schedule.id, { lastFiredAt: firedAt })
      : null;
    const cached = this.activeSchedules.get(schedule.id);
    if (cached && !recovery && updatedSchedule) this.activeSchedules.set(schedule.id, { ...cached, lastFiredAt: firedAt });
    // stop() 竞态守卫,与 fireOneInner 同款(codex review P1):storage.get/insertRun/
    // update 期间 stop() 清掉 attempt 后不得再登记 controller/索引。runNow 契约上
    // 以抛错收场(调用方显式动作,静默吞掉会让"没跑"看起来像"跑了")。
    if (!this.inflightAttempts.has(runId)) {
      if (!this.consumeAbandonedRun(runId)) {
        await this.storage.updateRun(runId, {
          status: 'aborted', finishedAt: this.clock.now(), readAt: this.clock.now(),
          errorMsg: 'scheduler stopped before dispatch',
        });
      }
      this.logger?.info?.('scheduler: attempt released during pre-register await (stopped); dropping runNow', {
        schedulerInstanceId: this.schedulerInstanceId,
        processId: this.processId,
        runId,
        scheduleId: schedule.id,
      });
      throw new Error(`scheduler stopped while starting runNow (scheduleId=${schedule.id})`);
    }
    // 拆除/定义复查（review r5 A1 + r25 Greptile P1）：storage.update(lastFiredAt)
    // 的 await 窗口内可能发生两件事——① pause/delete 整体完成（栅栏已退场，仅
    // 重查栅栏不够）：以入窗快照判定「在册→离册」，离册且无自动派发轮在途即
    // 拆除已完成；② 一次改命令/能力清单/工作目录/阈值的编辑整体完成：任务被
    // 重新入册（故「仍在册」为真）、旧执行体已被拆除释放，此时若拿旧快照拉起
    // 并投递，就会在旧配置已停用后再按旧身份拉起执行体。判定源用 update 已
    // 返回的整行（无额外存储读，符合派发链不读存储的约束）；比较只限执行体
    // 身份字段，lastFiredAt/updatedAt/scheduleRevision 等本次写自身推进的易
    // 变字段不参与。
    if (!recovery && schedule.lifecycle === 'resident') {
      const fenceHeld = this.residentTeardownFences.has(schedule.id);
      const leftRegistry = dispatchableAtEntry && !this.isScheduleDispatchableInMemory(schedule.id);
      // update 返回 null = 行已在窗口内被删（review r9 Codex P1 的「删除先于
      // 恢复」变体：删除整体完成后 fence 已退场，栅栏/离册复查都拦不住）。
      const deletedMidWindow = updatedSchedule === null;
      const definitionChanged =
        updatedSchedule !== null && !residentExecutorIdentityEquals(schedule, updatedSchedule);
      if (fenceHeld || leftRegistry || deletedMidWindow || definitionChanged) {
        try {
          await this.storage.updateRun(runId, {
            status: 'aborted', finishedAt: this.clock.now(), readAt: this.clock.now(),
            errorMsg: fenceHeld
              ? 'schedule torn down before dispatch'
              : deletedMidWindow
                ? 'schedule deleted before dispatch'
                : definitionChanged
                  ? 'schedule changed before dispatch'
                  : 'schedule no longer active before dispatch',
          });
        } catch (err) {
          this.logger?.warn?.('scheduler: failed to mark runNow dropped after teardown window', {
            runId, error: String(err),
          });
        }
        this.logger?.info?.('scheduler: manual run dropped, schedule torn down before dispatch', {
          scheduleId: schedule.id,
          runId,
          fenceHeld,
          deletedMidWindow,
          definitionChanged,
        });
        return { runId };
      }
    }
    const controller = new AbortController();
    this.registerInflight(schedule.id, runId, controller);
    if (schedule.silentWhenIdle) {
      this.silencedRuns.add(runId);
    }
    this.emitEvent({
      type: 'fired',
      scheduleId: schedule.id,
      runId,
      ...(schedule.silentWhenIdle ? { silent: true } : {}),
    });

    let finishedAt = firedAt;
    let runError: string | undefined;
    let queueInterrupted = false;
    let runSessionId: string | undefined;
    let runResultText: string | undefined;
    let deferred = false;
    let deferRetryMs: number | undefined;
    let deferReason: string | undefined;
    let skipped = false;
    let residentQuiet = false;
    let preRunCheckSucceeded = false;
    let knownSessionId: string | undefined;
    // 非活跃行手动结算放掉执行体的助手 releaseUnownedPausedHolderFor 声明在
    // try 外（continuationAccepted 前，r9 Codex P2）：catch 的终局写失败兜底也要调它。
    this.updateInflightAttempt(runId, 'running');
    try {
      assertAgentContext?.();
      const targetSessionId = recovery?.sessionId ?? schedule.targetSessionId;
      if (targetSessionId) {
        await this.validateTargetSession?.(targetSessionId, 'fire', schedule);
      }
      assertAgentContext?.();
      // 持续运行：手动「立即运行」同样是投递事件（spec「触发是投递」）。
      if (schedule.lifecycle === 'resident') {
        await this.ensureResidentExecutorForFire(schedule, controller.signal);
        // 同 fireOneInner：ensure 等待期间被中止就不再投递。
        if (controller.signal.aborted) {
          throw new Error('resident executor wait aborted');
        }
      }
      const result = await runner.fire(schedule, {
        runId,
        firedAt,
        assertFireContext: assertAgentContext,
        deferToCaller: options?.deferToCaller,
        webhook: options?.webhook,
        resumeSessionId: recovery?.sessionId,
        canDispatch: options?.canDispatch,
        ...(options?.trigger ? { trigger: options.trigger } : {}),
        ...(options?.expectedSchedule?.effectiveWorkingDir
          ? { expectedPreRunWorkingDir: options.expectedSchedule.effectiveWorkingDir } : {}),
        signal: controller.signal,
        onSessionBound: this.buildOnSessionBound(schedule.id, runId),
        onPreRunHookCompleted: this.buildOnPreRunHookCompleted(schedule.id, runId, firedAt, (hook) => {
          preRunCheckSucceeded = hook.checkSucceeded === true;
        }),
        onTurnActive: (sessionId) => {
          continuationAccepted = true;
          this.buildOnTurnActive(runId)(sessionId);
        },
        createChildRun: this.buildCreateChildRun(schedule.id, firedAt),
        onQueueWaitStart: this.buildOnQueueWaitStart(runId),
        endQueueWait: this.buildEndQueueWait(runId),
        onRunnerNotified: this.buildOnRunnerNotified(runId),
        onProgress: this.buildOnProgress(runId),
      });
      runSessionId = result.sessionId;
      runResultText = result.resultText;
      residentQuiet = result.quiet === true;
      deferred = result.deferred ?? false;
      deferRetryMs = result.deferRetryMs;
      deferReason = result.deferReason;
      skipped = result.skipped ?? false;
    } catch (err) {
      if (recovery && !continuationAccepted && !this.abandonedRuns.has(runId)) throw err;
      runError = err instanceof Error ? err.message : String(err);
      queueInterrupted = err instanceof ScheduleQueueInterruptedError;
    } finally {
      knownSessionId = this.resolveTerminalSessionId(runId, runSessionId, schedule.targetSessionId);
      this.unregisterInflight(schedule.id, runId);
      this.updateInflightAttempt(runId, 'finalizing');
    }
    finishedAt = this.clock.now();

    if (this.consumeAbandonedRun(runId)) {
      this.silencedRuns.delete(runId);
      this.quietFailedRuns.delete(runId);
      return { runId };
    }

    const wasAborted = queueInterrupted || this.wasRunAborted(schedule, controller.signal, runError);
    settledWasAborted = wasAborted;
    const stallAborted = this.wasStallAborted(runId);

    if (deferred && !wasAborted) {
      if (recovery) {
        this.consecutiveDeferrals.delete(schedule.id);
        await this.storage.updateRun(runId, {
          status: 'interrupted', finishedAt, errorMsg: 'app restarted',
        });
        this.silencedRuns.delete(runId);
        this.quietFailedRuns.delete(runId);
        this.emitEvent({ type: 'changed', scheduleId: schedule.id });
        return { runId, deferred: true };
      }
      try {
        await this.storage.deleteRun(runId);
      } catch (err) {
        this.logger?.warn?.('deleteRun on defer failed', { scheduleId: schedule.id, runId, error: String(err) });
      }
      this.silencedRuns.delete(runId);
      this.quietFailedRuns.delete(runId);
      const keepTiming = options?.deferToCaller || deferReason === TASK_MOVING_DEFER_REASON;
      const deferral = keepTiming
        ? null
        : this.recordDeferral(schedule.id, runId, finishedAt, deferRetryMs ?? 60_000, deferReason);
      const retryAt = finishedAt + (deferral?.retryMs ?? (deferRetryMs ?? 60_000));
      const updated = await this.updateSchedulingSnapshot(schedule.id, (current) => ({
        ...(keepTiming ? {} : { nextFireAt: beforeDeadline(current, retryAt) }),
        ...(current.status === 'active' && hasExpired(current, finishedAt) ? { status: 'expired' as const } : {}),
        ...(current.lastFiredAt === firedAt ? { lastFiredAt: schedule.lastFiredAt } : {}),
      }));
      if (updated && updated.status === 'active') {
        this.activeSchedules.set(updated.id, updated);
      } else {
        this.activeSchedules.delete(schedule.id);
        // 同 fireOneInner 的顺延早退:顺延落库顺带过期时在这里收口放掉执行体,
        // 否则没有后续扫描会再认领这条行(r29 codex P2)。
        this.retireResident(updated);
      }
      // 'deferred' 配对先前的 'fired'(清 UI running 态、不留可见 run);'changed' revalidate。
      this.emitEvent({
        type: 'deferred',
        scheduleId: schedule.id,
        runId,
        ...(deferReason ? { deferReason } : {}),
        ...(deferral ? { consecutiveDeferrals: deferral.count } : {}),
      });
      this.emitScheduleChanged(schedule.id, updated?.status !== schedule.status ? updated : undefined);
      // 手动强投被顺延时同样要放掉本次持有的执行体（review r36 Codex P2）：本分支是
      // runNow 自己的出口，不走下面的终局段，漏掉这步会在暂停行上留下没人使用的执行体。
      // 与终局段共用同一判据（判据与钩子同处一条 lane，见该函数内注释）。
      await releaseUnownedPausedHolderFor(schedule, wasAborted);
      return { runId, deferred: true };
    }
    if (!controller.signal.aborted || stallAborted) {
      this.consecutiveDeferrals.delete(schedule.id);
    }

    // 静默汇总在分支链前统一声明：success 分支与函数级 return 都要用（作用域修复）。
    const quietSuccess = residentQuiet || this.silencedRuns.has(runId);

    if (stallAborted) {
      const errorMsg = this.describeStallAbort(runError);
      try {
        await this.storage.updateRun(runId, {
          status: 'failed',
          finishedAt,
          errorMsg,
          ...(knownSessionId ? { sessionId: knownSessionId } : {}),
        });
        this.emitFailed(schedule.id, runId, errorMsg, knownSessionId);
      } finally {
        if (this.needsForcedFailureNotification(runId)) {
          void this.notifyForcedFailure(schedule.id, runId, errorMsg);
        }
      }
    } else if (wasAborted) {
      await this.storage.updateRun(runId, {
        status: 'aborted',
        finishedAt,
        errorMsg: queueInterrupted && !controller.signal.aborted
          ? runError
          : 'cancelled by user (schedule deleted or paused)',
        readAt: finishedAt,
        ...(knownSessionId ? { sessionId: knownSessionId } : {}),
      });
      this.emitFailed(schedule.id, runId, 'aborted', knownSessionId);
    } else if (runError !== undefined) {
      const quietFailure = this.quietFailedRuns.has(runId);
      await this.storage.updateRun(runId, {
        status: 'failed',
        finishedAt,
        errorMsg: runError,
        ...(quietFailure ? { readAt: finishedAt } : {}),
        ...(knownSessionId ? { sessionId: knownSessionId } : {}),
      });
      this.emitFailed(schedule.id, runId, runError, knownSessionId, quietFailure);
    } else if (skipped) {
      await this.storage.updateRun(runId, {
        status: 'skipped',
        sessionId: runSessionId || undefined,
        finishedAt,
        costAttribution: 'zero',
        resultText: runResultText,
        readAt: finishedAt,
      });
    } else {
      // 静默语义与 fireOne 一致:success 落库带 readAt,失败路径不豁免。
      // 持续运行的安静结局（result.quiet）同样生效（spec「安静结局」）。
      // （quietSuccess 声明已上提到分支链前。）
      await this.storage.updateRun(runId, {
        status: 'success',
        ...(recovery ? { errorMsg: undefined } : {}),
        sessionId: runSessionId,
        finishedAt,
        resultText: runResultText,
        ...(quietSuccess ? { readAt: finishedAt } : {}),
      });
      this.schedulesWithKnownCleanCheck.add(schedule.id);
      this.emitEvent({
        type: 'completed',
        scheduleId: schedule.id,
        runId,
        sessionId: runSessionId ?? '',
        ...(quietSuccess ? { silenced: true } : {}),
      });
    }
    const silenced = this.silencedRuns.has(runId) || quietSuccess;
    this.silencedRuns.delete(runId);
    this.quietFailedRuns.delete(runId);

    const finishSource = recovery
      ? 'recovery'
      : !options?.webhook && options?.trigger?.source === 'pr-status'
        ? 'pr-watch'
        : 'run-now';
    const finish = () =>
      this.finishRunSchedule(schedule, firedAt, finishedAt, finishSource, options?.trigger, undefined, undefined, false, runId);
    if (skipped && !wasAborted && !stallAborted && runError === undefined) {
      await this.finishSkippedRun(schedule, runId, runSessionId ?? '', preRunCheckSucceeded, finish);
    } else {
      const updated = !wasAborted || stallAborted ? await finish() : undefined;
      this.emitScheduleChanged(schedule.id, updated?.status !== schedule.status ? updated : undefined);
    }
    // 非活跃行手动结算放掉执行体（助手声明在 try 外，见 continuationAccepted 前注释）。
    await releaseUnownedPausedHolderFor(schedule, wasAborted);
    return { runId, ...(silenced ? { silenced: true } : {}) };
    } catch (error) {
      // 终局写失败（updateRun/finishRunSchedule 拒绝）也必须放掉无归属持有
      // （review r9 Codex P2）：否则强投暂停行时执行体留到 stop()。
      // 放掉自身失败安静吞掉，不遮蔽原始错误。
      if (settledSchedule) {
        try {
          await releaseUnownedPausedHolderFor(settledSchedule, settledWasAborted);
        } catch {
          // releaseQuiet 不 reject；防御性兜底。
        }
      }
      // Stop/forced settlement already owns an abandoned or removed attempt.
      // Accepted turns retain their success/failure even if finalization rejects.
      if (recovery && !continuationAccepted && this.inflightAttempts.has(runId) && !this.abandonedRuns.has(runId)) {
        await this.storage.updateRun(runId, {
          status: 'interrupted', finishedAt: this.clock.now(), errorMsg: 'app restarted',
        });
        this.emitEvent({ type: 'changed', scheduleId: id });
      }
      throw error;
    }
  }

  async list(filter?: ListFilter): Promise<Schedule[]> {
    return (await this.storage.list(filter)).filter((schedule) => schedule.source !== 'bot');
  }

  async get(id: string): Promise<Schedule | null> {
    const schedule = await this.storage.get(id);
    return schedule?.source === 'bot' ? null : schedule;
  }

  async listRuns(scheduleId: string, limit?: number): Promise<ScheduleRun[]> {
    if ((await this.storage.get(scheduleId))?.source === 'bot')
      throw new Error(`Schedule not found: ${scheduleId}`);
    return this.storage.listRuns(scheduleId, limit);
  }

  async deleteRun(runId: string): Promise<void> {
    const target = await this.storage.deleteRun(runId, { excludeBotSchedules: true });
    if (!target) throw new Error(`Schedule run not found: ${runId}`);
    if (target.status === 'running') {
      this.logger?.warn?.('deleteRun removed a running row', { runId, scheduleId: target.scheduleId });
    }
    this.emitEvent({ type: 'changed', scheduleId: target.scheduleId });
  }

  async create(input: CreateScheduleInput): Promise<Schedule> {
    return this.createSchedule(input);
  }

  async restoreMovedSchedule(
    input: CreateScheduleInput,
    move: { id: string; paused: boolean; pendingFireAt?: number },
  ): Promise<Schedule> {
    if (!input.targetSessionId) throw new Error('Invalid moved schedule target');
    // 与 create 同一条尺子：代次在入口处取样，早于 storage.get 的等待。搬家期间
    // stop() 换代时，续体不得按新代次插回这一行并拉起执行体（r23 同族漏点）。
    const generation = this.lifecycleGeneration;
    return this.serializeScheduleMutation(move.id, async () => {
      const existing = await this.storage.get(move.id);
      if (!existing) return this.createSchedule(input, move, generation);
      if (existing.targetSessionId !== input.targetSessionId || existing.source === 'bot') {
        throw new Error('Invalid moved schedule identity');
      }
      return existing;
    });
  }

  private async createSchedule(
    input: CreateScheduleInput,
    move?: Parameters<Scheduler['restoreMovedSchedule']>[1],
    // 代次默认在**本函数入口**取，早于下面的每一条 await：校验等待期间宿主可能
    // stop() 换代，那时再取已是新代次，这段续体会通过代次校验、回表并拉起一个
    // 没人再扫的执行体（codex r23 P2；与 r18 的 create 落点、r20 的 update 拆除
    // 等待同一把尺子）。搬家入口另需在 storage.get 之前取样，见 restoreMovedSchedule。
    generation = this.lifecycleGeneration,
  ): Promise<Schedule> {
    if ((input as Partial<Schedule>).source === 'bot') throw new Error('invalid schedule source');
    if (input.primaryHostKey !== undefined && (typeof input.primaryHostKey !== 'string' ||
        !/^(?:public|local|org\.[a-z0-9](?:[a-z0-9-]{0,126}[a-z0-9])?)\/[a-z0-9][a-z0-9-]{0,31}$/.test(input.primaryHostKey))) {
      throw new Error('Invalid plugin primary host key');
    }
    const prompt = input.prompt;
    if (input.primaryHostKey === undefined && (input.executionMode ?? 'agent') === 'agent' &&
        prompt?.startsWith('整理我的通讯录（cindy-contacts 插件）。') &&
        ['maintenance', 'begin', 'run_id'].every(part => prompt.includes(part)) &&
        !prompt.includes('不要传 namespace')) {
      const namespace = prompt.match(/namespace 传「([a-z0-9](?:[a-z0-9-]{0,126}[a-z0-9])?)」。$/)?.[1];
      if (namespace || !prompt.includes('namespace 传「')) {
        const channel = !namespace ? 'public' : namespace === 'local' ? 'local' : 'org.' + namespace;
        input = { ...input, primaryHostKey: channel + '/cindy-contacts' };
      }
    }
    input = this.normalizeManagedWorkingDir(input);
    const now = this.clock.now();
    const id = move?.id ?? this.generateId();
    const manual = input.manual ?? false;
    nextCronOrMonthlyFire(input.cronExpr, now, input.timezone);
    let firstFireAt: number | undefined;
    if (!manual) {
      const pendingFireAt = input.recurring ? undefined : move?.pendingFireAt;
      firstFireAt = pendingFireAt ?? (
        input.intervalMs !== undefined
          ? now + input.intervalMs
          : nextCronOrMonthlyFire(input.cronExpr, now, input.timezone));
    }
    const inferredWorkspaceKind: Schedule['workspaceKind'] =
      input.workspaceKind ??
      (!input.targetSessionId && !input.useWorktree && !(input.workingDir ?? '').trim()
        ? 'dialogue'
        : 'project');
    const status = move?.paused ? 'paused' : hasExpired(input, now) ? 'expired' : 'active';
    const schedule: Schedule = {
      ...input,
      id,
      prompt: prompt ?? '',
      prTrigger: input.prTrigger ? normalizePrTrigger(input.prTrigger) : input.prTrigger,
      webhookTrigger: normalizeWebhookTrigger(input.webhookTrigger, undefined, this.generateId),
      workspaceKind: inferredWorkspaceKind,
      preRunHook: input.preRunHook ?? undefined,
      preRunPlugin: this.resolveNewPreRunPlugin(normalizePreRunPlugin(input.preRunPlugin) ?? undefined),
      groupDelivery: normalizeScheduleGroupDelivery(input.groupDelivery) ?? undefined,
      agentDeviceId: input.agentDeviceId ?? undefined,
      modelGroup: normalizeScheduleModelGroup(input.modelGroup),
      executionMode: input.executionMode ?? 'agent',
      lifecycle: normalizeScheduleLifecycle(input.lifecycle),
      residentConfig: normalizeScheduleResidentConfig(input.residentConfig) ?? null,
      scriptConfig: normalizeScriptConfig(input.scriptConfig),
      manual,
      persistentSession: input.persistentSession ?? false,
      silentWhenIdle: input.silentWhenIdle ?? false,
      expireAt: normalizeExpireAt(input.expireAt),
      status,
      createdAt: now,
      updatedAt: now,
      nextFireAt: status === 'active' ? beforeDeadline(input, firstFireAt) : undefined,
    };
    validateScheduleExecutionShape(schedule, {
      checkAgentPrompt: true,
      residentSupported: typeof this.runner.ensureResidentExecutor === 'function',
      residentReleaseSupported: typeof this.runner.releaseResidentExecutor === 'function',
    });
    if (schedule.targetSessionId) {
      await this.validateTargetSession?.(schedule.targetSessionId, 'create', schedule);
    }
    this.assertScheduleAvailable?.(schedule);
    await this.validateModelSelection?.(schedule);
    // 插入在「发起」时的生命周期里成立;返回时若 stop() 已换代,这段续体不得回表
    // 也不得拉起——清理后启动的执行体没人再扫(codex r18 P1 同族落点)。
    const inserted = await this.storage.insert(schedule);
    this.schedulesWithKnownCleanCheck.add(id);
    if (this.outlivedSchedulerGeneration(generation, 'create', id)) return inserted;
    if (inserted.status === 'active') {
      this.activeSchedules.set(id, inserted);
      if (inserted.lifecycle === 'resident' && this.canManageAutomaticSchedule?.(inserted) !== false) {
        // 启用即拉起（spec「新建、启用与启动恢复时保证已启动」）；失败只记日志，
        // 不阻断创建。无保活资格的实例不拉起（spec 同章，review P1-3）。等待期
        // 按 startTimeoutMs 预算，不占 eventHardCapMs（review r2 P2-4 的同类
        // 落点：create，review r3 P1-A 一并指出）。
        void this.ensureResidentExecutorQuiet(inserted, {
          budgetMs: resolveResidentConfig(inserted.residentConfig).startTimeoutMs,
        });
      }
    }
    this.emitScheduleChanged(id, inserted);
    return inserted;
  }

  async update(id: string, patch: UpdateScheduleInput, expected?: ScheduleMutationGuard): Promise<Schedule> {
    // 代次在**入队前**取：serializeScheduleMutation 会把这次编辑排在别的 CRUD 之后，
    // 排队期间 stop() 换代时，队内再取到的已是新代次，写库后照样回表拉起
    // （codex r23 P2：队列等待也是一条发起等待）。
    const generation = this.lifecycleGeneration;
    return this.serializeScheduleMutation(id, () =>
      this.updateUnlocked(id, patch, expected, { originGeneration: generation }));
  }

  async updateFromCurrent(
    id: string,
    buildPatch: (current: Schedule) => Promise<UpdateScheduleInput>,
    expected?: ScheduleMutationGuard,
  ): Promise<Schedule> {
    // 同上：入队前取代次，排队与 patch 生成期间换代都不能当成新发起（codex r23 P2）。
    const generation = this.lifecycleGeneration;
    return this.serializeScheduleMutation(id, async () => {
      const current = await this.get(id);
      if (!current) throw new Error(`Schedule not found: ${id}`);
      assertScheduleMutationGuard(expected, current);
      return this.updateUnlocked(id, await buildPatch(current), expected, { originGeneration: generation });
    });
  }

  private resolveNewPreRunPlugin(plugin: PreRunPluginConfig | undefined): PreRunPluginConfig | undefined {
    if (!plugin) return undefined;
    if (!this.resolvePreRunPlugin) throw new Error('Plugin pre-run checks are not available');
    return { ...plugin, pluginId: this.resolvePreRunPlugin(plugin.pluginId) };
  }

  /** 拆除后回滚（review r2 P2-2 / r4 Codex P2-D / r7 Codex P2）：行仍在库里且
   * active 时把缓存行放回调度表；已放掉执行体的还要按行上配置补拉。在飞拉起
   * 或持有已在册时不重复拉起——回滚 catch 串联（递归轮自身写库拒绝已回滚、
   * 外轮再回滚）时不会二次调钩子。 */
  // shouldEnsure 传 boolean | undefined（undefined 视为不拉起）：updateUnlocked
  // 的调用点把 internal?.residentReleased 与 residentImpacted 相或，desktop/
  // mobile / host 的严格 tsconfig 不接受 boolean | undefined 实参（review r9 CI）。
  private rollbackResidentTeardown(row: Schedule, now: number, shouldEnsure?: boolean): void {
    if (row.status === 'active' && !this.activeSchedules.has(row.id)) {
      this.activeSchedules.set(row.id, this.keepInvalidScheduleQuarantined(row, now));
    }
    if (
      shouldEnsure && row.lifecycle === 'resident' && row.status === 'active' &&
      this.canManageAutomaticSchedule?.(row) !== false &&
      !this.residentExecutorHolders.has(row.id)
    ) {
      if (!this.hasResidentEnsure(row.id)) {
        void this.ensureResidentExecutorQuiet(row, {
          budgetMs: resolveResidentConfig(row.residentConfig).startTimeoutMs,
        });
      }
    }
  }

  private async updateUnlocked(
    id: string,
    patch: UpdateScheduleInput,
    expected?: ScheduleMutationGuard,
    internal?: { residentReleased?: boolean; originGeneration?: number },
  ): Promise<Schedule> {
    if ((patch as Partial<Schedule>).source === 'bot') throw new Error('invalid schedule source');
    // 生命周期代次必须在**发起**这次编辑时取，且必须早于本函数里的任何 await
    // （含拆除阶段的 abortInflightAndWait / releaseResidentExecutorQuiet）：等待期间
    // 宿主可能 stop() 换代（切账号 / 重启），那时取到的已经是换代后的代次，这一段
    // 续体会通过代次校验，回表并拉起一个没人再扫的执行体。（codex r20 P1；与过期
    // 写入「Codex P1 on #11577」、resume「r17 P1」同一把尺子。）公开入口在入队前
    // 取代次并透传（originGeneration），排队等待同属发起等待（codex r23 P2）。
    // 递归重试轮继承外层发起时的代次（originGeneration），否则重试轮自己「发起」于
    // 换代之后，门卫会判绿并照常回表拉起。
    const generation = internal?.originGeneration ?? this.lifecycleGeneration;
    patch = this.normalizeManagedWorkingDir(patch);
    if (
      patch.workspaceKind === undefined &&
      typeof patch.workingDir === 'string' &&
      patch.workingDir.trim() !== ''
    ) {
      patch = { ...patch, workspaceKind: 'project' };
    }
    const now = this.clock.now();
    const updates = { ...patch, updatedAt: now } as Partial<Schedule>;
    if (patch.prTrigger) updates.prTrigger = normalizePrTrigger(patch.prTrigger);
    const expiryChanged = Object.prototype.hasOwnProperty.call(patch, 'expireAt');
    if (expiryChanged) updates.expireAt = normalizeExpireAt(patch.expireAt);
    if (Object.prototype.hasOwnProperty.call(patch, 'scriptConfig')) {
      updates.scriptConfig = normalizeScriptConfig(patch.scriptConfig);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'lifecycle')) {
      updates.lifecycle = normalizeScheduleLifecycle(patch.lifecycle);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'residentConfig')) {
      // 带 key 的 undefined/null（JSON 边界"清空"）→ null 列；非法值直接拒绝。
      updates.residentConfig = normalizeScheduleResidentConfig(patch.residentConfig) ?? null;
    }
    // preRunHook 显式传 null(JSON 边界的"清空"表达)→ 归一成 undefined,
    // 但保留 key(storage patch 按 hasOwnProperty 判定,key 在且 undefined = 双列清 NULL)。
    if (Object.prototype.hasOwnProperty.call(patch, 'preRunHook') && patch.preRunHook === null) {
      updates.preRunHook = undefined;
    }
    const existing = await this.get(id);
    if (!existing) throw new Error(`Schedule not found: ${id}`);
    if (Object.prototype.hasOwnProperty.call(patch, 'primaryHostKey') && patch.primaryHostKey !== existing.primaryHostKey) {
      throw new Error('The automation binding cannot be changed');
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'webhookTrigger')) {
      updates.webhookTrigger = normalizeWebhookTrigger(patch.webhookTrigger, existing.webhookTrigger, this.generateId);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'preRunPlugin')) {
      const next = normalizePreRunPlugin(patch.preRunPlugin) ?? undefined;
      updates.preRunPlugin = next && next.pluginId !== existing.preRunPlugin?.pluginId
        ? this.resolveNewPreRunPlugin(next)
        : next;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'groupDelivery')) {
      updates.groupDelivery = normalizeScheduleGroupDelivery(patch.groupDelivery) ?? undefined;
    }
    assertScheduleMutationGuard(expected, existing);
    if (existing.modelAgentDeviceId !== undefined && patch.modelAgentDeviceId === undefined &&
      !Object.prototype.hasOwnProperty.call(patch, 'modelAgentDeviceId') &&
      (['agentKind', 'modelAgentKind', 'model', 'providerId', 'agentDeviceId'] as const).some(
        (key) => Object.prototype.hasOwnProperty.call(patch, key) && patch[key] !== existing[key],
      )) throw new Error('Editing this scheduled model route requires a newer client');
    if (patch.executionMode === 'script' && existing.executionMode !== 'script'
      && patch.silentWhenIdle === undefined) {
      updates.silentWhenIdle = false;
    }
    if (patch.agentKind !== undefined && patch.agentKind !== existing.agentKind) {
      for (const key of ['model', 'providerId', 'effort'] as const) {
        if (!Object.prototype.hasOwnProperty.call(patch, key)) updates[key] = undefined;
      }
      if (!Object.prototype.hasOwnProperty.call(patch, 'fastMode')) updates.fastMode = false;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'modelGroup')) {
      updates.modelGroup = normalizeScheduleModelGroup(patch.modelGroup);
    } else if (existing.modelGroup && (
      (['agentKind', 'modelAgentKind', 'model', 'providerId', 'agentDeviceId'] as const).some((key) =>
        Object.prototype.hasOwnProperty.call(patch, key) &&
        (patch[key] || undefined) !== (existing[key] || undefined))
      || (Object.prototype.hasOwnProperty.call(patch, 'modelAgentDeviceId') &&
        (patch.modelAgentDeviceId ?? undefined) !== (existing.modelAgentDeviceId ?? undefined)))) {
      updates.modelGroup = undefined;
    }
    if (
      !Object.prototype.hasOwnProperty.call(patch, 'agentDeviceId') &&
      (['agentKind', 'modelAgentKind', 'model', 'providerId'] as const).some((key) =>
        Object.prototype.hasOwnProperty.call(patch, key) &&
        (patch[key] || undefined) !== (existing[key] || undefined))
    ) {
      updates.agentDeviceId = undefined;
    } else if ((patch as { agentDeviceId?: string | null }).agentDeviceId === null) {
      updates.agentDeviceId = undefined;
    }
    const routeFields = ['modelAgentKind', 'model', 'providerId', 'effort', 'fastMode',
      'modelAgentDeviceId', 'agentDeviceId', 'modelGroup'] as const;
    const hasRoutePatch = routeFields.some(key => Object.prototype.hasOwnProperty.call(patch, key));
    if (existing.modelAgentKind === 'acp' && !existing.targetSessionId && !existing.persistentSession
      && patch.targetSessionId && !patch.persistentSession
      && !hasRoutePatch
      && (patch.agentKind === undefined || patch.agentKind === existing.agentKind)) {
      for (const key of routeFields) updates[key] = undefined;
      updates.fastMode = false;
    }
    if (existing.agentKind === 'acp' && existing.targetSessionId && !existing.persistentSession
      && Object.prototype.hasOwnProperty.call(patch, 'targetSessionId') && patch.targetSessionId == null
      && patch.agentKind === undefined && !hasRoutePatch
      && (existing.modelAgentKind || (!existing.model && !existing.providerId))) {
      updates.agentKind = existing.modelAgentKind ?? 'claude-code';
    }
    const candidate: Schedule = { ...existing, ...updates };
    validateScheduleExecutionShape(
      candidate,
      {
        checkAgentPrompt:
          Object.prototype.hasOwnProperty.call(patch, 'executionMode') ||
          Object.prototype.hasOwnProperty.call(patch, 'prompt'),
        // 只在「进入 resident」时判：已经是 resident 的行（比如降级后的旧库）仍可
        // 改名/改 cadence/切回一次性，不因宿主缺钩子而锁死编辑。
        residentSupported:
          typeof this.runner.ensureResidentExecutor === 'function' || existing.lifecycle === 'resident',
        residentReleaseSupported:
          typeof this.runner.releaseResidentExecutor === 'function' || existing.lifecycle === 'resident',
      },
    );
    if (candidate.targetSessionId) {
      await this.validateTargetSession?.(candidate.targetSessionId, 'update', candidate);
    }
    this.assertScheduleAvailable?.(candidate);
    await this.validateModelSelection?.(candidate, existing);
    const shouldReactivateExpired =
      existing.status === 'expired' && !candidate.manual && !hasExpired(candidate, now) &&
      (candidate.recurring || (expiryChanged && existing.expireAt !== undefined && existing.lastFiredAt === undefined));
    if (shouldReactivateExpired) {
      updates.status = 'active';
    }
    const intervalKeyPresent = Object.prototype.hasOwnProperty.call(patch, 'intervalMs');
    if (
      patch.cronExpr !== undefined ||
      patch.timezone !== undefined ||
      patch.manual === false ||
      intervalKeyPresent ||
      shouldReactivateExpired
    ) {
      nextCronOrMonthlyFire(candidate.cronExpr, now, candidate.timezone);
    }
    const needsRecompute =
      (expiryChanged && existing.nextFireAt === undefined && !this.inflightByschedule.has(id)) ||
      patch.cronExpr !== undefined ||
      patch.timezone !== undefined ||
      patch.manual !== undefined ||
      intervalKeyPresent ||
      shouldReactivateExpired;
    let recomputeFromTo: { from: number | undefined; to: number | undefined } | null = null;
    if (needsRecompute) {
      const merged: Schedule = { ...existing, ...updates };
      if (merged.manual) {
        updates.nextFireAt = undefined;
      } else if (
        patch.cronExpr !== undefined ||
        patch.timezone !== undefined ||
        patch.manual === false ||
        intervalKeyPresent ||
        shouldReactivateExpired || expiryChanged
      ) {
        updates.nextFireAt =
          merged.intervalMs !== undefined
            ? now + merged.intervalMs
            : nextCronOrMonthlyFire(merged.cronExpr, now, merged.timezone);
      }
      recomputeFromTo = { from: existing.nextFireAt, to: updates.nextFireAt };
    }
    const nextSchedule = { ...existing, ...updates };
    if (needsRecompute || expiryChanged) {
      updates.nextFireAt = beforeDeadline(nextSchedule, nextSchedule.nextFireAt);
    }
    if (nextSchedule.status === 'expired' || hasExpired(nextSchedule, now)) {
      updates.nextFireAt = undefined;
      if (nextSchedule.status === 'active') updates.status = 'expired';
    }
    // 持续运行：命令、工作目录或阈值任一变化（或退出持续运行）都让在保执行体
    // 失效 —— 落库前先中止在飞投递并放掉旧执行体（spec「修改与配置变更」）；
    // 放掉失败不阻断保存，残留执行体由监督器心跳超时兜底（变更 3）。
    const residentImpacted =
      existing.lifecycle === 'resident' &&
      !residentExecutorIdentityEquals(existing, nextSchedule);
    if (residentImpacted) {
      // 摘出调度表必须最先做：abortInflightAndWait 最长等 5s，摘出晚了 tick 的
      // claimDueFire 仍能用旧快照认领并放行（review r2 P2-2）。
      this.activeSchedules.delete(id);
      // 拆除栅栏：放掉等待与落库期间行在库里还是 active，reload 回表会让下个
      // tick 重新认领旧版（review r3 Codex P2）。重试轮递归沿用同一栅栏
      // （深度 +1）；出口收敛到下方成功出口与 finally 兜底（review r4）。
      this.enterResidentTeardownFence(id);
      // 先中止在飞 ensure 再放掉：迟到的拉起不得复活旧执行体（review P2-1）。
      this.abortResidentEnsure(id);
      await this.abortInflightAndWait(id, new Set());
      await this.releaseResidentExecutorQuiet(existing);
    }
    let updated: Schedule | null | undefined;
    // 落库后复核出的「并发定义漂移」（review r28 Codex P2）：写入成功但返回行的
    // 执行体身份已经不等于本次读到的行——这只能来自别的实例在本次读与写之间改掉
    // 了定义（我们的 patch 若有意改定义，residentImpacted 已为 true）。漂移同样要
    // 走拆除收口，所以它和 residentImpacted 一起并入下面两处判断。
    let residentDrifted = false;
    try {
      try {
        updated = await this.storage.update(id, updates, existing);
      } catch (err) {
        // 摘出后写库失败：把旧行放回调度表，否则该任务最长 30s 无执行体也无调度
        // （review r2 P2-2）。已放掉的还要按旧配置补拉执行体——回滚的是「这次
        // 编辑」，不是「已放掉」这个事实（review r4 Codex P2-D）。统一走
        // rollbackResidentTeardown（review r7 Codex P2）。
        if (!this.outlivedSchedulerGeneration(generation, 'update-rollback', id)) {
          this.rollbackResidentTeardown(existing, now, residentImpacted || internal?.residentReleased);
        }
        throw err;
      }
      // Do not reuse scheduling or validation decisions after a concurrent write.
      // A deleted row or stale approval guard is rejected by the fresh read.
      if (!updated) {
        // 重试轮递归：守卫 throw 会穿过外层 finally 退栅栏（review r4）；栅栏
        // 深度让内外两轮安全共用同一栅栏。
        // 递归轮在自身写库之前抛出（fresh read 守卫不匹配 / 校验拒绝 / 行已删）
        // 不经过它自己的写库 catch：外轮已摘表放掉执行体，这里若行仍在库里且
        // active 就按回滚语义恢复缓存行与执行体；行已删则保持收尾态
        // （review r7 Codex P2）。递归轮自身的写库拒绝已由它自己的 catch 回滚，
        // rollbackResidentTeardown 靠持有/在飞拉起在册检查去重，不会二次调钩子。
        try {
          return await this.updateUnlocked(id, patch, expected, {
            residentReleased: (internal?.residentReleased ?? false) || residentImpacted,
            originGeneration: generation,
          });
        } catch (retryErr) {
          const fresh = await this.get(id);
          if (fresh && !this.outlivedSchedulerGeneration(generation, 'update-retry-rollback', id)) {
            this.rollbackResidentTeardown(fresh, now, (internal?.residentReleased ?? false) || residentImpacted);
          }
          throw retryErr;
        }
      }
      // 落库成功但已换代：行留在库里，由下一段生命周期启动时的读恢复；本段不得
      // 回表、不得拉起（codex r18 P1）。
      if (this.outlivedSchedulerGeneration(generation, 'update', id)) return updated;
      // 落库后按**返回行**复核执行体身份（review r28 Codex P2）：storage.update 的
      // CAS 只覆盖排期字段，lifecycle / residentConfig / scriptConfig 不在其中——另一个
      // 实例可能在本次读与写之间改掉持续运行定义，本次元数据编辑照样成功并返回对方
      // 那一版。只比「读到的行 vs 想写的行」看不见这种漂移：residentImpacted 保持
      // false，于是既不放掉也不按新定义补拉，执行体留在旧配置上，而库里已是新定义。
      // 行在本次读之前就是 resident 才有本实例的执行体要收，所以判据挂在
      // existing.lifecycle 上；「本次才变成 resident」由下方补拉条件
      // (existing.lifecycle !== 'resident') 覆盖，不重复收一次不存在的执行体。
      residentDrifted =
        !residentImpacted &&
        existing.lifecycle === 'resident' &&
        !residentExecutorIdentityEquals(existing, updated);
      if (residentDrifted) {
        // 与落库前拆除同一把尺子，只是顺序相反：行已按新定义落库，此刻要收的是
        // 旧执行体。摘表与栅栏同上——收回期间不得被 tick 用旧快照认领。
        this.activeSchedules.delete(id);
        this.enterResidentTeardownFence(id);
        this.abortResidentEnsure(id);
        await this.abortInflightAndWait(id, new Set());
        await this.releaseResidentExecutorQuiet(existing);
      }
      this.refreshAutomaticDispatchSchedules(updated);
      if (updated.status === 'active') {
        this.activeSchedules.set(id, this.keepInvalidScheduleQuarantined(updated, now));
      } else {
        this.invalidScheduleIds.delete(id);
        this.activeSchedules.delete(id);
        // 编辑把截止时间改进过去 → 直接 expired：同样按过期出口收口（review r2 P2-3）。
        this.retireResident(updated);
      }
      // 落库已定、缓存已对齐：解除拆除栅栏（成功出口；finally 里的再退是无害的
      // 空操作）。
      this.exitResidentTeardownFence(id);
    } finally {
      // 一切抛出路径（守卫不匹配、新增 await 路径）统一兜底退栅栏，不再逐出口
      // 手写（review r4 Greptile P1-A / Codex P2-E）。
      this.exitResidentTeardownFence(id);
    }
    if (
      updated.status === 'active' && updated.lifecycle === 'resident' &&
      this.canManageAutomaticSchedule?.(updated) !== false &&
      (residentImpacted || residentDrifted || internal?.residentReleased ||
        existing.lifecycle !== 'resident' || existing.status !== 'active')
    ) {
      // 启用/恢复/配置变更后按新配置拉起（spec「修改与配置变更」「生命周期」）；
      // 未触及这些的普通编辑不重新拉起，避免重启抖动；非归属实例不拉起
      // （review P1-3）；重试轮按「本轮已放掉过」无条件补拉（review P2-4）。
      // 用户操作点等待期按 startTimeoutMs 预算，不占 eventHardCapMs（review P2-1）。
      // 递归成功轮的外层栅栏还压着，放掉登记的执行体注册不查栅栏——这里按的
      // 是刚落库的新配置，不是孤儿场景（review r4 Codex P2-C，扼流收口在
      // 派发路径的 claim→persist 复查，见 fireOneInner）。
      await this.ensureResidentExecutorQuiet(updated, {
        budgetMs: resolveResidentConfig(updated.residentConfig).startTimeoutMs,
      });
    }
    if (replanWriteIdentity(updated) !== replanWriteIdentity(existing)) {
      this.invalidateReplanWriteReceipts(id);
    }
    if (recomputeFromTo) {
      this.logger?.info?.('scheduler: update recomputed nextFireAt', {
        scheduleId: id,
        from: recomputeFromTo.from,
        to: recomputeFromTo.to,
        fromIso: recomputeFromTo.from ? new Date(recomputeFromTo.from).toISOString() : null,
        toIso: recomputeFromTo.to ? new Date(recomputeFromTo.to).toISOString() : null,
      });
    }
    if (this.consecutiveDeferrals.delete(id)) this.emitRuntimeState();
    this.emitScheduleChanged(id, existing, updated);
    return updated;
  }

  private recordDeferral(
    scheduleId: string,
    runId: string,
    finishedAt: number,
    baseRetryMs: number,
    deferReason?: string,
  ): { retryMs: number; count: number } {
    const prev = this.consecutiveDeferrals.get(scheduleId);
    const count = (prev?.count ?? 0) + 1;
    const firstAt = prev?.firstAt ?? finishedAt;
    this.consecutiveDeferrals.set(scheduleId, { count, firstAt, lastReason: deferReason });
    const retryMs = computeDeferredRetryMs(baseRetryMs, count);
    if (count === DEFER_WARN_FIRST_COUNT || (count > DEFER_WARN_FIRST_COUNT && count % DEFER_WARN_EVERY_COUNT === 0)) {
      this.logger?.warn?.('schedule repeatedly deferred without running', {
        scheduleId,
        runId,
        consecutiveDeferrals: count,
        deferredForMs: Math.max(0, finishedAt - firstAt),
        ...(deferReason ? { deferReason } : {}),
        nextRetryMs: retryMs,
      });
    }
    return { retryMs, count };
  }

  async pause(id: string, opts?: { exemptRunId?: string; exemptRunIds?: readonly string[]; internalRoutine?: true }): Promise<Schedule> {
    return this.serializeScheduleMutation(id, () => this.pauseUnlocked(id, opts));
  }

  private async pauseUnlocked(
    id: string,
    opts?: { exemptRunId?: string; exemptRunIds?: readonly string[]; internalRoutine?: true },
  ): Promise<Schedule> {
    const schedule = await this.storage.get(id);
    if (!schedule || (schedule.source === 'bot' && !opts?.internalRoutine))
      throw new Error(`Schedule not found: ${id}`);
    this.assertMutationAdmitted?.();
    const updated = await this.persistPaused(id);
    this.noteMutationCommitted?.();
    // 先中断这条 schedule 名下所有 in-flight run。pause 语义 = 立刻停 + 不再触发,
    // in-flight 跑完才算停就跟用户预期不符(且老行为还会更新 lastFinishedAt 把 schedule
    // 数据弄脏)。abort 触发后 fireOne 的 wasAborted 分支会自己把 run 标 'aborted'。
    // exemptRunId(s):调用方自己所在的 run(agent 或插件代调在任务内 pause 自己的 schedule)不 abort,
    // 让它自然跑完 —— 语义与豁免理由见 abortInflightAndWait。
    // 持续运行拆除栅栏：先中止在飞的拉起（含 create/编辑刚发出的静默 ensure），
    // 迟到的拉起不得在暂停后启动执行体——暂停后的任务不在 activeSchedules，
    // stop() 扫不到，孤儿执行体只能靠心跳超时兜底（review r2 P1-1）。
    //
    // 与上游「先落库、后撤销」合并后的口径：`persistPaused` 已经摘掉调度表并
    // 广播，写库失败/连接断开时根本还没撤销任何运行，计划与在跑 run 都保持原状，
    // 最小代价重试即可——原先「拆除后写库失败再回滚补拉」（review r6 Codex P2）
    // 因此整体作废，栅栏只需守「落库成功之后、放掉完成之前」这一段。
    // 出口收敛到成功出口与 finally 兜底，不再逐 catch 手写（review r4）。
    // 拆除目标以**落库后**的行为准（review r26 Codex P2）：persistPaused 之前
    // 读到的快照可能已被另一实例把 lifecycle 从 oneshot 改成 resident，拿旧快照
    // 判断会跳过栅栏与放掉，让那次并发更新拉起的执行体在暂停之后继续挂着——
    // 行已 paused 且不在调度表，stop() 也扫不到。持久化行才是这次暂停真正要拆的
    // 对象，放掉钩子同样按它派发。
    const fenced = updated.lifecycle === 'resident';
    if (fenced) {
      this.enterResidentTeardownFence(id);
      this.abortResidentEnsure(id);
    }
    try {
      const updated = await this.persistPaused(id);
      // Durable from here: settling the cancelled runs must not depend on whether
      // this caller is still connected.
      this.noteMutationCommitted?.();
      // 先中断这条 schedule 名下所有 in-flight run。pause 语义 = 立刻停 + 不再触发,
      // in-flight 跑完才算停就跟用户预期不符(且老行为还会更新 lastFinishedAt 把 schedule
      // 数据弄脏)。abort 触发后 fireOne 的 wasAborted 分支会自己把 run 标 'aborted'。
      // exemptRunId(s):调用方自己所在的 run(agent 或插件代调在任务内 pause 自己的 schedule)不 abort,
      // 让它自然跑完 —— 语义与豁免理由见 abortInflightAndWait。
      await this.abortInflightAndWait(id, collectExemptRunIds(opts));
      // 停用放掉执行体（spec「停用与恢复」）；放不掉的由监督器兜底。
      if (fenced) await this.releaseResidentExecutorQuiet(updated);
      return updated;
    } finally {
      // 取消/放掉路径抛出时统一兜底退栅栏（review r4，同 update）。
      // 此时行已落库 paused：不再恢复缓存行，也不再补拉执行体。
      if (fenced) this.exitResidentTeardownFence(id);
    }
  }

  private async persistPaused(id: string): Promise<Schedule> {
    const updated = await this.storage.update(id, { status: 'paused', updatedAt: this.clock.now() });
    if (!updated) throw new Error(`Schedule not found: ${id}`);
    this.invalidateReplanWriteReceipts(id);
    this.invalidScheduleIds.delete(id);
    const deferralCleared = this.consecutiveDeferrals.delete(id);
    this.activeSchedules.delete(id);
    if (deferralCleared) this.emitRuntimeState();
    this.emitScheduleChanged(id, updated);
    return updated;
  }

  async resume(id: string, expected?: ScheduleMutationGuard): Promise<Schedule> {
    // 代次在入队前取，排队期间 stop() 换代不得被当成新发起（codex r23 P2）。
    const generation = this.lifecycleGeneration;
    return this.serializeScheduleMutation(id, () => this.resumeUnlocked(id, expected, generation));
  }

  private async resumeUnlocked(
    id: string,
    expected?: ScheduleMutationGuard,
    originGeneration?: number,
  ): Promise<Schedule> {
    // 与 update 同一把尺子：公开入口已透传发起时代次，本函数内的读取/校验/排期
    // 计算都在「发起」之后，不能再采样（codex r17 P1 / r23 P2）。
    const generation = originGeneration ?? this.lifecycleGeneration;
    const existing = await this.get(id);
    if (!existing) throw new Error(`Schedule not found: ${id}`);
    assertScheduleMutationGuard(expected, existing);
    if (this.canManageAutomaticSchedule?.(existing) !== false) this.assertScheduleAvailable?.(existing);
    const now = this.clock.now();
    nextCronOrMonthlyFire(existing.cronExpr, now, existing.timezone);
    const next = existing.manual
      ? undefined
      : existing.intervalMs !== undefined
        ? now + existing.intervalMs
        : nextCronOrMonthlyFire(existing.cronExpr, now, existing.timezone);
    // 生命周期代次必须在**发起**写入时取（与过期写入同一把尺子）：等待期间宿主
    // 可能 stop() 换代（切账号 / 重启）。stop() 不等待 CRUD 串行队列，也不等待
    // 这条在途写入，所以它既不在 stop 的释放目标快照里（行仍是 paused，缺席
    // activeSchedules/持有登记/在飞拉起），也不是 stop 能中止的 in-flight ——
    // 写入返回后若照常回表并拉起，就会在清理完成之后启动一个无人再扫的执行体
    // （codex r17 P1）。换代即认作上一段生命周期的恢复：不再回表、不再拉起。
    const updated = await this.storage.update(id, {
      status: hasExpired(existing, now) ? 'expired' : 'active',
      updatedAt: now,
      nextFireAt: hasExpired(existing, now) ? undefined : beforeDeadline(existing, next),
    });
    if (!updated) throw new Error(`Schedule not found: ${id}`);
    if (this.outlivedSchedulerGeneration(generation, 'resume', id)) return updated;
    // resume 同样是**排期语义**的改动(这一版的排期由用户重新起算),作废该任务名下
    // 的补排收据 —— 与 pause 同一把尺子:pause → resume 之后行回到 active 且
    // nextFireAt 可能与暂停前逐项相同,不动作废的话收据会把用户恢复出来的那一版
    // 认成退役写入,恢复时刻的补排把它顶到下一个槽位,用户恢复的那次触发被静默
    // 跳过(Codex P1 on #12087 的第十一轮复评)。
    this.invalidateReplanWriteReceipts(id);
    this.invalidScheduleIds.delete(id);
    const deferralCleared = this.consecutiveDeferrals.delete(id);
    if (updated.status === 'active') this.activeSchedules.set(id, updated);
    else this.activeSchedules.delete(id);
    if (
      updated.status === 'active' && updated.lifecycle === 'resident' &&
      this.canManageAutomaticSchedule?.(updated) !== false
    ) {
      // 恢复启用即拉起（spec「停用与恢复」）；非归属实例不拉起。用户操作点
      // 等待期按 startTimeoutMs 预算，不占 eventHardCapMs（review P2-1）。
      await this.ensureResidentExecutorQuiet(
        updated,
        { budgetMs: resolveResidentConfig(updated.residentConfig).startTimeoutMs },
      );
    }
    if (deferralCleared) this.emitRuntimeState();
    this.emitScheduleChanged(id, updated);
    return updated;
  }

  async delete(id: string): Promise<void>;
  async delete(id: string, opts: { exemptRunId?: string; exemptRunIds?: readonly string[]; internalRoutine?: true } | undefined): Promise<ScheduleClosureFailure | undefined>;
  async delete(id: string, opts?: { exemptRunId?: string; exemptRunIds?: readonly string[]; internalRoutine?: true }): Promise<ScheduleClosureFailure | void> {
    return this.serializeScheduleMutation(id, () => this.deleteUnlocked(id, opts));
  }

  private keepInvalidScheduleQuarantined(
    schedule: Schedule,
    now: number,
    validate = false,
  ): Schedule {
    const wasKnownInvalid = this.invalidScheduleIds.has(schedule.id);
    if (!validate && !wasKnownInvalid) return schedule;
    try {
      computeNextFireAt(schedule, now);
      this.invalidScheduleIds.delete(schedule.id);
      return schedule;
    } catch (err) {
      this.invalidScheduleIds.add(schedule.id);
      if (!wasKnownInvalid) {
        this.logger?.warn?.('scheduler: quarantined invalid active schedule during DB sync', {
          scheduleId: schedule.id,
          error: String(err),
        });
      }
      return { ...schedule, nextFireAt: undefined };
    }
  }

  private async deleteUnlocked(id: string, opts?: { exemptRunId?: string; exemptRunIds?: readonly string[]; internalRoutine?: true }): Promise<ScheduleClosureFailure | undefined> {
    const schedule = await this.storage.get(id);
    if (!schedule || (schedule.source === 'bot' && !opts?.internalRoutine))
      throw new Error(`Schedule not found: ${id}`);
    this.assertMutationAdmitted?.();
    // 落库行留作拆除判据：见 pauseUnlocked 里同一条（review r26 Codex P2）。
    const paused = await this.persistPaused(id);
    // 先中断 in-flight,等它们 settle,再删 schedule 行。否则被删 schedule 名下的
    // in-flight run 会继续跑到底(原行为),用户点删除后看到的是"还在跑"。
    // abort + 等待逻辑见 abortInflightAndWait。
    //
    // exemptRunId(s):调用方自己所在的 run 不 abort。典型场景是心跳任务收口 ——
    // agent 或插件代调在任务 run 内调 schedule_delete 删除自己的 schedule,若不豁免,
    // delete 会 abort 发起删除的这轮 run 自己:turn 被强杀(收尾汇报被掐断、
    // in-flight 的 delete 工具调用被 SDK 以 rejection 收场,尽管删除已成功)、
    // run 被记 aborted 而非 success。豁免后该 run 自然跑完;它的 run 行随
    // schedule 级联删除,结束时 updateRun 落在已删行上是 no-op(storage 容错),
    // fireOne 尾部对 schedule 行的重排 update 同样 no-op —— 均无副作用。
    const exempt = collectExemptRunIds(opts);
    // 栅栏先于排水（review r9 Codex P1，与 pause/update 的先栅栏后排水对齐）：
    // runNow 可能还挂在首次 storage.get 等预登记 await 里，对排水不可见；先
    // 排水再立栅栏时，这类 run 会在删除全程越过自身栅栏/离册复查，删除完成后
    // 仍按旧配置拉起执行体并投递。先立栅栏+摘表：迟到的 run 一律被自己的复查
    // 拦下（fenceHeld → torn down；见 runNowInner 两处复查），已登记的在途仍
    // 由排水正常中止，豁免 run 照常结算。
    const fenced = paused.lifecycle === 'resident';
    try {
      if (fenced) {
        this.enterResidentTeardownFence(id);
        this.activeSchedules.delete(id);
        this.abortResidentEnsure(id);
      }
      await this.abortInflightAndWait(id, exempt);
      const inflight = this.inflightByschedule.get(id);
      let matchedRunId: string | undefined;
      if (inflight && exempt.size > 0) {
        for (const runId of exempt) {
          if (inflight.has(runId)) {
            matchedRunId = runId;
            break;
          }
        }
      }
      const ownSession = matchedRunId ? this.runIdToSessionId.get(matchedRunId) : undefined;
      // Only the task ending its own follow-up gets a receipt. An ordinary delete
      // retains no run history. A diagnostic read must never prevent cleanup.
      const previousFailure = ownSession
        ? await this.storage.latestClosureFailure?.(id, ownSession).catch(() => undefined)
        : undefined;
      // 删除顺序 = 中止 → 放掉 → 才落库（spec「生命周期」明文，review P1-2）；
      // 行级联删除后租约随行消失，无需单独清理。
      // 放掉执行体在排水之后：卸载等待期间行已摘出调度表且栅栏在持，reload
      // 回表会让下个 tick 重新认领一个即将删除的任务（review r3 Codex P2）。
      // 出口收敛到成功出口与 finally 兜底（review r4，同 pause/update）。
      if (fenced) {
        await this.releaseResidentExecutorQuiet(paused);
      }
      // 删除失败不恢复缓存行、不补拉执行体：上游「先落库再撤销」已经把这行写成
      // paused（persistPaused 摘表 + 广播），此刻恢复 active 缓存行并拉起执行体
      // 会让一条已落库暂停的计划在内存里复活。用户重试删除即可，行保持 paused
      // （原先「拆除后删除失败再回滚补拉」因此作废，review r6 Codex P2）。
      await this.storage.delete(id);
      this.invalidScheduleIds.delete(id);
      const deferralCleared = this.consecutiveDeferrals.delete(id);
      this.pendingReplans.delete(id);
      this.replanLatestIssue.delete(id);
      this.replanWriteReceipts.delete(id);
      this.activeSchedules.delete(id);
      if (deferralCleared) this.emitRuntimeState();
      this.emitScheduleChanged(id, schedule);
      return previousFailure;
    } finally {
      // 一切抛出路径统一退栅栏：persistPaused 失败（行未改）与末步删除失败
      // （行停在 paused）都不该把栅栏留在表里，否则后续 ensure 一律自撤。
      if (fenced) this.exitResidentTeardownFence(id);
    }
    const ownSession = matchedRunId ? this.runIdToSessionId.get(matchedRunId) : undefined;
    const previousFailure = ownSession
      ? await this.storage.latestClosureFailure?.(id, ownSession).catch(() => undefined)
      : undefined;
    await this.storage.delete(id);
    this.invalidScheduleIds.delete(id);
    const deferralCleared = this.consecutiveDeferrals.delete(id);
    this.pendingReplans.delete(id);
    this.replanLatestIssue.delete(id);
    this.replanWriteReceipts.delete(id);
    this.activeSchedules.delete(id);
    if (deferralCleared) this.emitRuntimeState();
    this.emitScheduleChanged(id, schedule);
    return previousFailure;
  }

  private async serializeScheduleMutation<T>(id: string, mutation: () => Promise<T>): Promise<T> {
    const previous = this.scheduleMutationTails.get(id) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate);
    this.scheduleMutationTails.set(id, tail);

    await previous;
    try {
      return await mutation();
    } finally {
      release();
      if (this.scheduleMutationTails.get(id) === tail) {
        this.scheduleMutationTails.delete(id);
      }
    }
  }

  getRuntimeSnapshot(): SchedulerRuntimeSnapshot {
    return {
      schedulerInstanceId: this.schedulerInstanceId,
      ...(this.processId !== undefined ? { processId: this.processId } : {}),
      inFlight: this.inflightAttempts.size,
      slotsInUse: this.countSlotsInUse(),
      maxConcurrentRuns: this.maxConcurrentRuns,
      inFlightRuns: [...this.inflightAttempts.values()].map((attempt) => ({
        scheduleId: attempt.scheduleId,
        scheduleName: attempt.scheduleName,
        runId: attempt.runId,
        source: attempt.source,
        executionMode: attempt.executionMode,
        startedAt: attempt.startedAt,
        slotWaitMs: attempt.slotWaitMs,
        phase: attempt.phase,
        lastProgressAt: attempt.lastProgressAt,
      })),
      waitingSchedules: [...this.waitingSchedules.values()].map((waiting) => ({ ...waiting })),
      deferredSchedules: [...this.consecutiveDeferrals.entries()].map(([scheduleId, deferral]) => {
        const active = this.activeSchedules.get(scheduleId);
        return {
          scheduleId,
          scheduleName: active?.name ?? scheduleId,
          ...(active?.targetSessionId ? { targetSessionId: active.targetSessionId } : {}),
          count: deferral.count,
          firstAt: deferral.firstAt,
          ...(deferral.lastReason ? { lastReason: deferral.lastReason } : {}),
        };
      }),
    };
  }

  isPassive(): boolean {
    return this.passive;
  }

  isStopping(): boolean {
    return this.stopRequested;
  }

  hasFreeSlot(): boolean {
    return this.countSlotsInUse() < this.maxConcurrentRuns;
  }

  getInflightCount(id: string): number {
    return this.inflightByschedule.get(id)?.size ?? 0;
  }

  listInflightRunIds(): string[] {
    return [...this.inflightControllers.keys()];
  }

  listInflightRunPolicies(): SchedulerInflightRunPolicy[] {
    return [...this.inflightControllers.keys()].map((runId) => ({
      runId,
      sessionId: this.runIdToSessionId.get(runId) ?? this.runIdToBoundSessionId.get(runId),
      silenced: this.silencedRuns.has(runId),
    }));
  }

  silenceRun(runId: string): boolean {
    if (!this.inflightControllers.has(runId)) return false;
    const scheduleId = this.findInflightScheduleId(runId);
    if (!scheduleId) return false;
    this.silencedRuns.add(runId);
    const attempt = this.inflightAttempts.get(runId);
    if (attempt) attempt.completionNotificationRequested = false;
    const sessionId = this.runIdToSessionId.get(runId) ?? this.runIdToBoundSessionId.get(runId);
    if (sessionId) this.emitEvent({ type: 'silenced', scheduleId, runId, sessionId });
    return true;
  }

  notifyRun(runId: string, options?: { overrideProjectMute?: boolean }): boolean {
    if (!this.inflightControllers.has(runId)) return false;
    const scheduleId = this.findInflightScheduleId(runId);
    if (!scheduleId) return false;
    const wasSilenced = this.silencedRuns.delete(runId);
    const attempt = this.inflightAttempts.get(runId);
    if (attempt && options?.overrideProjectMute) attempt.completionNotificationRequested = true;
    if (wasSilenced) {
      const sessionId = this.runIdToSessionId.get(runId) ?? this.runIdToBoundSessionId.get(runId);
      if (sessionId) this.emitEvent({ type: 'notified', scheduleId, runId, sessionId });
    }
    return true;
  }

  isRunAbandoned(runId: string): boolean {
    return this.abandonedRuns.has(runId);
  }

  isRunSilenced(runId: string): boolean {
    return this.silencedRuns.has(runId);
  }

  isRunCompletionNotificationRequested(runId: string): boolean {
    return this.inflightAttempts.get(runId)?.completionNotificationRequested === true;
  }

  isRunQuietFailure(runId: string): boolean {
    return this.quietFailedRuns.has(runId);
  }

  private runSweepSingleFlight(now: number): Promise<void> {
    const existing = this.inFlightSweep;
    if (existing && existing.generation >= this.listActiveGeneration) return Promise.resolve();
    if (
      existing &&
      !this.mayIssueStorageRequest(SWEEP_REQUEST_KEY)
    ) {
      return Promise.resolve();
    }
    const sweep = this.sweepStaleRunningRuns(now);
    this.inFlightSweep = { sweep, generation: this.listActiveGeneration };
    this.trackOutstandingRequest(SWEEP_REQUEST_KEY, sweep);
    const clear = () => {
      if (this.inFlightSweep?.sweep === sweep) this.inFlightSweep = undefined;
    };
    void sweep.then(clear, clear);
    return sweep;
  }

  private async sweepStaleRunningRuns(now: number): Promise<void> {
    if (now < this.sweepBlockedUntil) return;
    try {
      const affected = await this.storage.markRunningAsInterrupted(
        now - RUN_HEARTBEAT_STALE_MS,
        [...this.inflightControllers.keys()],
        { legacyStaleBefore: now - RUN_LEGACY_STALE_MS },
      );
      if (affected.length === 0) return;
      this.logger?.info?.(
        `scheduler: swept ${affected.length} stale running run(s) as interrupted`,
      );
      for (const scheduleId of new Set(affected)) {
        this.schedulesWithKnownCleanCheck.delete(scheduleId);
        await this.rescheduleAfterSweep(scheduleId, now);
        this.emitEvent({ type: 'changed', scheduleId });
      }
    } catch (err) {
      this.logger?.warn?.('scheduler: stale running-run sweep failed', err);
    }
  }

  private async rescheduleAfterSweep(scheduleId: string, now: number): Promise<void> {
    try {
      const schedule = await this.storage.get(scheduleId);
      if (!schedule || schedule.status !== 'active' || this.canManageAutomaticSchedule?.(schedule) === false) return;
      if (await this.expireSchedule(schedule, now)) return;
      if (schedule.nextFireAt !== undefined) return;
      if (await this.storage.hasRunningRuns(scheduleId)) return;
      if (await this.hasUnfinishedOnceClaim(schedule)) return;
      const next = computeNextFireAt(schedule, now);
      if (next === undefined) return;
      const updated = await this.storage.update(scheduleId, { nextFireAt: next });
      if (updated && updated.status === 'active') {
        this.activeSchedules.set(scheduleId, updated);
      }
      this.logger?.info?.('scheduler: rescheduled orphaned claim after sweep', {
        scheduleId,
        nextFireAt: next,
      });
    } catch (err) {
      this.logger?.warn?.('scheduler: reschedule after sweep failed', { scheduleId, error: String(err) });
    }
  }

  private startHeartbeatLoopIfNeeded(): void {
    if (this.heartbeatHandle !== null) return;
    this.lastHeartbeatAt = this.clock.now();
    this.heartbeatHandle = this.createBackgroundInterval(() => {
      const runIds = [...this.inflightControllers.keys()];
      const now = this.clock.now();
      this.absorbSuspendGap(now);
      this.logLongRunningAttempts(now);
      this.enforceStallGuard(now);
      if (runIds.length > 0) {
        void this.storage.touchRunHeartbeats(runIds, now).catch((err) => {
          this.logger?.warn?.('scheduler: touchRunHeartbeats failed', err);
        });
      }
    }, RUN_HEARTBEAT_INTERVAL_MS);
    (this.heartbeatHandle as unknown as { unref?: () => void }).unref?.();
  }

  private stopHeartbeatLoopIfIdle(): void {
    if (
      this.inflightAttempts.size === 0 &&
      this.inflightControllers.size === 0 &&
      this.heartbeatHandle !== null
    ) {
      clearInterval(this.heartbeatHandle);
      this.heartbeatHandle = null;
    }
  }

  private transitionAttempt(
    attempt: InflightAttempt,
    next: ScheduleRunPhase,
    via: string,
  ): boolean {
    const from = attempt.phase;
    if (from === next) return false;
    if (!isLegalPhaseTransition(from, next)) {
      throw new Error(
        `scheduler: illegal attempt phase transition ${from} -> ${next} ` +
          `(via ${via}, runId=${attempt.runId}, scheduleId=${attempt.scheduleId})`,
      );
    }
    attempt.phase = next;
    if (next === 'finalizing' && attempt.finalizingSince === undefined) {
      attempt.finalizingSince = this.clock.now();
    }
    return true;
  }

  private reapAttemptResiduals(runId: string, scheduleId: string): void {
    const residuals: string[] = [];
    if (this.inflightControllers.delete(runId)) residuals.push('controller');
    const set = this.inflightByschedule.get(scheduleId);
    if (set?.delete(runId)) {
      residuals.push('scheduleIndex');
      if (set.size === 0) this.inflightByschedule.delete(scheduleId);
    }
    const sessionId = this.runIdToSessionId.get(runId);
    if (sessionId !== undefined) {
      if (this.sessionIdToRunId.get(sessionId) === runId) this.sessionIdToRunId.delete(sessionId);
      this.runIdToSessionId.delete(runId);
      residuals.push('sessionMap');
    }
    if (this.runIdToBoundSessionId.delete(runId)) residuals.push('boundSessionMap');
    if (this.silencedRuns.delete(runId)) residuals.push('silencedRuns');
    if (this.quietFailedRuns.delete(runId)) residuals.push('quietFailedRuns');
    if (residuals.length > 0) {
      this.logger?.warn?.(
        'scheduler: attempt exit found unreaped registrations (cleaned; a lifecycle path skipped its cleanup)',
        {
          schedulerInstanceId: this.schedulerInstanceId,
          processId: this.processId,
          runId,
          scheduleId,
          residuals,
        },
      );
    }
  }

  private assertAttemptRegistryInvariants(): void {
    for (const runId of this.inflightControllers.keys()) {
      if (!this.inflightAttempts.has(runId)) {
        throw new Error(`scheduler invariant violated: controller without attempt (runId=${runId})`);
      }
    }
    for (const [scheduleId, runIds] of this.inflightByschedule) {
      for (const runId of runIds) {
        if (!this.inflightAttempts.has(runId)) {
          throw new Error(
            `scheduler invariant violated: schedule index entry without attempt (runId=${runId}, scheduleId=${scheduleId})`,
          );
        }
      }
    }
    for (const runId of this.runIdToSessionId.keys()) {
      if (!this.inflightAttempts.has(runId)) {
        throw new Error(`scheduler invariant violated: session map entry without attempt (runId=${runId})`);
      }
    }
    for (const runId of this.runIdToBoundSessionId.keys()) {
      if (!this.inflightAttempts.has(runId)) {
        throw new Error(
          `scheduler invariant violated: bound-session map entry without attempt (runId=${runId})`,
        );
      }
    }
    for (const runId of this.silencedRuns) {
      if (!this.inflightAttempts.has(runId)) {
        throw new Error(`scheduler invariant violated: silenced mark without attempt (runId=${runId})`);
      }
    }
    for (const runId of this.quietFailedRuns) {
      if (!this.inflightAttempts.has(runId)) {
        throw new Error(`scheduler invariant violated: quiet-failed mark without attempt (runId=${runId})`);
      }
    }
  }

  private beginInflightAttempt(
    input: Omit<SchedulerInflightRun, 'startedAt' | 'lastProgressAt'>,
  ): void {
    if (this.inflightAttempts.has(input.runId)) {
      throw new Error(`duplicate scheduler run id: ${input.runId}`);
    }
    const before = this.inflightAttempts.size;
    this.assertAttemptRegistryInvariants();
    const startedAt = this.clock.now();
    const attempt: InflightAttempt = { ...input, startedAt, lastProgressAt: startedAt };
    this.inflightAttempts.set(input.runId, attempt);
    this.startHeartbeatLoopIfNeeded();
    this.logger?.info?.('scheduler: in-flight run registered', {
      schedulerInstanceId: this.schedulerInstanceId,
      processId: this.processId,
      ...this.describeInflightRun(attempt, attempt.startedAt),
      inFlightBefore: before,
      inFlightAfter: this.inflightAttempts.size,
      maxConcurrentRuns: this.maxConcurrentRuns,
    });
    this.emitRuntimeState();
  }

  private updateInflightAttempt(
    runId: string,
    phase: ScheduleRunPhase,
    schedule?: Schedule,
  ): void {
    const current = this.inflightAttempts.get(runId);
    if (!current) return;
    this.transitionAttempt(current, phase, 'updateInflightAttempt');
    if (schedule) {
      current.scheduleName = schedule.name;
      current.executionMode = schedule.executionMode ?? 'agent';
    }
  }

  private finishInflightAttempt(runId: string): void {
    // 残标清理:打标后管线若不经停机守卫 settle(如 claim 失败提前 return),
    // 标记随 attempt 收尾一起清掉;runId 全局唯一,泄漏只浪费内存不影响正确性。
    this.claimTeardownAbortedRunIds.delete(runId);
    const attempt = this.inflightAttempts.get(runId);
    if (!attempt) return;
    if (attempt.forceReleaseOwnsCleanup) {
      this.logger?.info?.('scheduler: deferring attempt cleanup to the in-progress force release', {
        schedulerInstanceId: this.schedulerInstanceId,
        processId: this.processId,
        runId,
        scheduleId: attempt.scheduleId,
      });
      return;
    }
    const before = this.inflightAttempts.size;
    this.inflightAttempts.delete(runId);
    this.reapAttemptResiduals(runId, attempt.scheduleId);
    const now = this.clock.now();
    this.logger?.info?.('scheduler: in-flight run released', {
      schedulerInstanceId: this.schedulerInstanceId,
      processId: this.processId,
      ...this.describeInflightRun(attempt, now),
      inFlightBefore: before,
      inFlightAfter: this.inflightAttempts.size,
      maxConcurrentRuns: this.maxConcurrentRuns,
    });
    this.stopHeartbeatLoopIfIdle();
    this.emitRuntimeState();
  }

  private syncWaitingSchedules(schedules: Schedule[]): void {
    const next = new Map<string, SchedulerWaitingSchedule>();
    const now = this.clock.now();
    for (const schedule of schedules) {
      next.set(schedule.id, {
        scheduleId: schedule.id,
        scheduleName: schedule.name,
        waitingSince: schedule.nextFireAt ?? now,
      });
    }
    const unchanged =
      next.size === this.waitingSchedules.size &&
      [...next].every(([id, value]) => {
        const previous = this.waitingSchedules.get(id);
        return (
          previous?.scheduleName === value.scheduleName &&
          previous.waitingSince === value.waitingSince
        );
      });
    if (unchanged) return;
    this.waitingSchedules.clear();
    for (const [id, value] of next) this.waitingSchedules.set(id, value);
    this.emitRuntimeState();
  }

  private logLongRunningAttempts(now: number): void {
    const due: InflightRunDiagnostic[] = [];
    for (const attempt of this.inflightAttempts.values()) {
      const durationMs = Math.max(0, now - attempt.startedAt);
      if (durationMs < LONG_RUNNING_DIAGNOSTIC_MS) continue;
      if (
        attempt.lastLongRunningLogAt !== undefined &&
        now - attempt.lastLongRunningLogAt < LONG_RUNNING_DIAGNOSTIC_MS
      ) {
        continue;
      }
      attempt.lastLongRunningLogAt = now;
      due.push(this.describeInflightRun(attempt, now));
    }
    if (due.length === 0) return;
    this.logger?.warn?.('scheduler: long-running in-flight runs detected', {
      schedulerInstanceId: this.schedulerInstanceId,
      processId: this.processId,
      thresholdMs: LONG_RUNNING_DIAGNOSTIC_MS,
      runs: due,
    });
  }

  private describeInflightRun(
    attempt: SchedulerInflightRun,
    now: number,
  ): InflightRunDiagnostic {
    return {
      scheduleId: attempt.scheduleId,
      scheduleName: attempt.scheduleName,
      runId: attempt.runId,
      source: attempt.source,
      executionMode: attempt.executionMode,
      phase: attempt.phase,
      startedAt: attempt.startedAt,
      slotWaitMs: attempt.slotWaitMs,
      lastProgressAt: attempt.lastProgressAt,
      durationMs: Math.max(0, now - attempt.startedAt),
    };
  }

  private describeInflightRuns(now: number): InflightRunDiagnostic[] {
    return [...this.inflightAttempts.values()].map((attempt) =>
      this.describeInflightRun(attempt, now),
    );
  }

  private emitRuntimeState(): void {
    this.emitEvent({ type: 'runtime-state', snapshot: this.getRuntimeSnapshot() });
  }

  private wasStallAborted(runId: string): boolean {
    return this.inflightAttempts.get(runId)?.stallAbortedAt !== undefined;
  }

  private wasRunAborted(schedule: Schedule, signal: AbortSignal, runError: string | undefined): boolean {
    if (signal.aborted) return true;
    if ((schedule.executionMode ?? 'agent') === 'script') return false;
    return runError !== undefined && /abort/i.test(runError);
  }

  private registerInflight(scheduleId: string, runId: string, controller: AbortController): void {
    this.inflightControllers.set(runId, controller);
    const attempt = this.inflightAttempts.get(runId);
    if (attempt) attempt.controllerRegistered = true;
    let set = this.inflightByschedule.get(scheduleId);
    if (!set) {
      set = new Set();
      this.inflightByschedule.set(scheduleId, set);
    }
    set.add(runId);
    this.startHeartbeatLoopIfNeeded();
  }

  private unregisterInflight(scheduleId: string, runId: string): void {
    this.inflightControllers.delete(runId);
    const set = this.inflightByschedule.get(scheduleId);
    if (set) {
      set.delete(runId);
      if (set.size === 0) this.inflightByschedule.delete(scheduleId);
    }
    const sessionId = this.runIdToSessionId.get(runId);
    if (sessionId !== undefined) {
      if (this.sessionIdToRunId.get(sessionId) === runId) {
        this.sessionIdToRunId.delete(sessionId);
      }
      this.runIdToSessionId.delete(runId);
    }
    this.runIdToBoundSessionId.delete(runId);
    this.stopHeartbeatLoopIfIdle();
  }

  resolveInflightRunForSession(sessionId: string): string | undefined {
    return this.sessionIdToRunId.get(sessionId);
  }

  private async abortInflightAndWait(scheduleId: string, exempt?: ReadonlySet<string>): Promise<void> {
    const set = this.inflightByschedule.get(scheduleId);

    // 复制 runIds 防迭代中 set 被 fireOne finally 改写。
    // claim 阶段 attempt(已登记、尚未 registerInflight)没有 controller 可 abort:
    // 打标,由派发端 insertRun 之后的停机守卫按 aborted 收尾(review r4)。豁免
    // 口径与 in-flight run 一致——caller-ownership 的 run 不得被自家拆除动作打断。
    // 只扫 automatic 源:run-now 的加载期 attempt 属调用方自身管线
    // (runNowInner 自带栅栏/停机守卫收尾),sweep 打标会把它误判成
    // 「认领阶段」并让每次过期收口空等一个轮询周期(用尽放掉回归)。
    const claimRunIds: string[] = [];
    for (const [runId, attempt] of this.inflightAttempts) {
      if (attempt.source === 'run-now') continue;
      if (attempt.scheduleId !== scheduleId || exempt?.has(runId)) continue;
      if (set?.has(runId)) continue;
      claimRunIds.push(runId);
      this.claimTeardownAbortedRunIds.add(runId);
    }
    if ((!set || set.size === 0) && claimRunIds.length === 0) return;
    const runIds = Array.from(set ?? []).filter((runId) => !exempt?.has(runId));
    if (runIds.length === 0 && claimRunIds.length === 0) return;
    for (const runId of runIds) {
      this.inflightControllers.get(runId)?.abort();
    }
    const pendingCount = (): number => {
      const current = this.inflightByschedule.get(scheduleId);
      let n = 0;
      for (const runId of current ?? []) {
        if (!exempt?.has(runId)) n += 1;
      }
      // claim 阶段 attempt 同样计入等待:打标只是请求中止,管线要真正 settle
      // (updateRun aborted + finishInflightAttempt)之后 pause/delete 才继续。
      for (const runId of claimRunIds) {
        if (this.inflightAttempts.has(runId)) n += 1;
      }
      return n;
    };
    const remaining = await this.waitForRunSettlement(pendingCount);
    if (remaining > 0) {
      this.logger?.warn?.(
        `scheduler: abortInflightAndWait timed out, ${remaining} run(s) still in-flight for schedule ${scheduleId}`,
      );
    }
  }

  private async waitForRunSettlement(pendingCount: () => number): Promise<number> {
    const deadline = this.clock.now() + 5000;
    while (pendingCount() > 0 && this.clock.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return pendingCount();
  }

  /** 停机等在飞放掉落地；预算同其余排水窗口。钩子不响应时不拖死退出，
   * 返回仍未结算的数量，供调用方留 warn（review r28 Codex P2）。 */
  private async waitForResidentReleaseSettlement(): Promise<number> {
    if (this.residentReleaseSettlements.size === 0) return 0;
    const pending = [...this.residentReleaseSettlements];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const budgetExceeded = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, 5000);
    });
    await Promise.race([Promise.allSettled(pending), budgetExceeded]);
    if (timer) clearTimeout(timer);
    return this.residentReleaseSettlements.size;
  }

  /** 等在飞的执行体拉起结算（含钩子迟到成功后的放掉），预算同其余排水窗口。
   * 用真实的 5s 计时而非轮询：钩子不响应中止时不拖死退出。返回仍未结算的
   * 数量，供调用方留 warn（review r21 Codex P2）。 */
  private async waitForResidentEnsureSettlement(): Promise<number> {
    const pending = [...this.residentEnsures.values()].map((record) => record.settlement);
    if (pending.length === 0) return 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const budgetExceeded = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, 5000);
    });
    await Promise.race([Promise.allSettled(pending), budgetExceeded]);
    if (timer) clearTimeout(timer);
    return this.residentEnsures.size;
  }

  // ---------- typed event API ----------

  on(event: 'fired', listener: (e: Extract<SchedulerEvent, { type: 'fired' }>) => void): this;
  on(event: 'completed', listener: (e: Extract<SchedulerEvent, { type: 'completed' }>) => void): this;
  on(event: 'failed', listener: (e: Extract<SchedulerEvent, { type: 'failed' }>) => void): this;
  on(event: 'silenced', listener: (e: Extract<SchedulerEvent, { type: 'silenced' }>) => void): this;
  on(event: 'notified', listener: (e: Extract<SchedulerEvent, { type: 'notified' }>) => void): this;
  on(event: 'deferred', listener: (e: Extract<SchedulerEvent, { type: 'deferred' }>) => void): this;
  on(event: 'skipped', listener: (e: Extract<SchedulerEvent, { type: 'skipped' }>) => void): this;
  on(event: 'session-bound', listener: (e: Extract<SchedulerEvent, { type: 'session-bound' }>) => void): this;
  on(event: 'changed', listener: (
    event: Extract<SchedulerEvent, { type: 'changed' }>, projectDirs?: readonly string[],
  ) => void): this;
  on(event: 'runtime-state', listener: (e: Extract<SchedulerEvent, { type: 'runtime-state' }>) => void): this;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(event: string | symbol, listener: (...args: any[]) => void): this {
    return super.on(event, listener);
  }

  private emitScheduleChanged(id: string, ...snapshots: (Schedule | null | undefined)[]): void {
    const event = { type: 'changed' as const, scheduleId: id };
    const dirs = new Set<string>();
    for (const row of snapshots) {
      if (row?.source === 'project' && row.workingDir) dirs.add(row.workingDir);
    }
    if (dirs.size) this.emit(event.type, event, [...dirs]);
    else this.emitEvent(event);
  }

  private emitEvent(e: SchedulerEvent): void {
    this.emit(e.type, e);
  }

  private resolveTerminalSessionId(
    runId: string,
    resultSessionId?: string,
    targetSessionId?: string,
  ): string | undefined {
    return (
      resultSessionId ||
      this.runIdToSessionId.get(runId) ||
      this.runIdToBoundSessionId.get(runId) ||
      targetSessionId ||
      undefined
    );
  }

  private emitFailed(
    scheduleId: string,
    runId: string,
    error: string,
    sessionId?: string,
    silenced?: boolean,
  ): void {
    this.schedulesWithKnownCleanCheck.delete(scheduleId);
    this.emitEvent({
      type: 'failed',
      scheduleId,
      runId,
      error,
      ...(sessionId ? { sessionId } : {}),
      ...(silenced ? { silenced: true } : {}),
    });
  }

  private findInflightScheduleId(runId: string): string | undefined {
    for (const [scheduleId, runIds] of this.inflightByschedule) {
      if (runIds.has(runId)) return scheduleId;
    }
    return undefined;
  }

  private buildCreateChildRun(scheduleId: string, firedAt: number): (input: ChildRunInput) => Promise<string> {
    return async (input: ChildRunInput) => {
      const childRunId = this.generateId();
      const childRun: ScheduleRun = {
        id: childRunId,
        scheduleId,
        sessionId: input.sessionId,
        firedAt,
        finishedAt: this.clock.now(),
        status: input.status,
        costAttribution: input.status === 'skipped' ? 'zero' : 'unavailable',
        resultText: input.resultText,
        errorMsg: input.errorMsg,
      };
      await this.storage.insertRun(childRun);
      if (input.sessionId) {
        this.emitEvent({ type: 'session-bound', scheduleId, runId: childRunId, sessionId: input.sessionId });
      }
      this.emitEvent({ type: 'completed', scheduleId, runId: childRunId, sessionId: input.sessionId ?? '' });
      return childRunId;
    };
  }

  private buildOnSessionBound(scheduleId: string, runId: string): (sessionId: string) => Promise<void> {
    return async (sessionId: string) => {
      if (!sessionId) return;
      const attempt = this.inflightAttempts.get(runId);
      if (!attempt || attempt.phase === 'finalizing') return;
      try {
        this.runIdToBoundSessionId.set(runId, sessionId);
        await this.storage.updateRun(runId, { sessionId });
        this.emitEvent({ type: 'session-bound', scheduleId, runId, sessionId });
        if (this.silencedRuns.has(runId)) {
          this.emitEvent({ type: 'silenced', scheduleId, runId, sessionId });
        }
      } catch (err) {
        this.logger?.warn?.('updateRun(sessionId) failed', err);
      }
    };
  }

  private buildOnPreRunHookCompleted(
    scheduleId: string,
    runId: string,
    firedAt: number,
    onResult?: (result: PreRunHookRunResult) => void,
  ): (result: PreRunHookRunResult) => Promise<PreRunHookCompletionOutcome> {
    return async (result: PreRunHookRunResult) => {
      onResult?.(result);
      let quietFailure = false;
      if (isTransientPrecheckHookFailure(result)) {
        try {
          const outage = this.storage.getTransientPrecheckOutageState
            ? await this.storage.getTransientPrecheckOutageState(scheduleId, runId)
            : { firstUnrecoveredFiredAt: null, lastEscalatedFiredAt: null };
          quietFailure = !shouldEscalateTransientPrecheckFailure(outage, firedAt);
        } catch (err) {
          this.logger?.warn?.('lookup transient precheck outage state failed', {
            scheduleId,
            runId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      if (quietFailure && !this.inflightAttempts.has(runId)) {
        quietFailure = false;
      }
      const persistedResult: PreRunHookRunResult = quietFailure
        ? { ...result, transientQuiet: true }
        : result;
      if (quietFailure) {
        this.quietFailedRuns.add(runId);
      }
      try {
        await this.storage.updateRun(runId, { preRunHookResult: persistedResult });
      } catch (err) {
        this.logger?.warn?.('persist pre-run hook result failed', {
          runId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return { quietFailure };
    };
  }

  private buildOnTurnActive(runId: string): (sessionId: string) => void {
    return (sessionId: string) => {
      if (!sessionId) return;
      const attempt = this.inflightAttempts.get(runId);
      if (!attempt || attempt.phase === 'finalizing') return;
      this.sessionIdToRunId.set(sessionId, runId);
      this.runIdToSessionId.set(runId, sessionId);
    };
  }

  private buildOnQueueWaitStart(runId: string): () => void {
    return () => {
      const attempt = this.inflightAttempts.get(runId);
      if (!attempt || attempt.phase === 'finalizing') return;
      if (!this.transitionAttempt(attempt, 'queued', 'onQueueWaitStart')) return;
      attempt.lastProgressAt = this.clock.now();
      this.logger?.info?.('scheduler: in-flight run entered pure queue wait (slot released)', {
        schedulerInstanceId: this.schedulerInstanceId,
        processId: this.processId,
        ...this.describeInflightRun(attempt, attempt.lastProgressAt),
        slotsInUse: this.countSlotsInUse(),
        maxConcurrentRuns: this.maxConcurrentRuns,
      });
      this.emitRuntimeState();
    };
  }

  private buildEndQueueWait(runId: string): (reclaimSlot: boolean) => boolean {
    return (reclaimSlot: boolean) => {
      const attempt = this.inflightAttempts.get(runId);
      if (!attempt) return true;
      if (attempt.phase !== 'queued') return true;
      if (!reclaimSlot) {
        this.transitionAttempt(attempt, 'cancelling', 'endQueueWait');
        attempt.lastProgressAt = this.clock.now();
        this.emitRuntimeState();
        return true;
      }
      if (this.countSlotsInUse() >= this.maxConcurrentRuns) {
        this.logger?.info?.('scheduler: queued run cannot reclaim a slot, caller must stand down', {
          schedulerInstanceId: this.schedulerInstanceId,
          processId: this.processId,
          runId,
          scheduleId: attempt.scheduleId,
          slotsInUse: this.countSlotsInUse(),
          maxConcurrentRuns: this.maxConcurrentRuns,
        });
        return false;
      }
      this.transitionAttempt(attempt, 'running', 'endQueueWait-reclaim');
      attempt.lastProgressAt = this.clock.now();
      this.logger?.info?.('scheduler: queued run reclaimed a slot', {
        schedulerInstanceId: this.schedulerInstanceId,
        processId: this.processId,
        ...this.describeInflightRun(attempt, attempt.lastProgressAt),
        slotsInUse: this.countSlotsInUse(),
        maxConcurrentRuns: this.maxConcurrentRuns,
      });
      this.emitRuntimeState();
      return true;
    };
  }

  private buildOnProgress(runId: string): () => void {
    return () => {
      const attempt = this.inflightAttempts.get(runId);
      if (!attempt) return;
      attempt.lastProgressAt = this.clock.now();
    };
  }

  private buildOnRunnerNotified(runId: string): (kind: 'success' | 'failure') => void {
    return (kind) => {
      if (kind !== 'failure') return;
      const attempt = this.inflightAttempts.get(runId);
      if (attempt) attempt.runnerNotifiedFailure = true;
    };
  }

  private needsForcedFailureNotification(runId: string): boolean {
    return this.inflightAttempts.get(runId)?.runnerNotifiedFailure !== true;
  }

  private absorbSuspendGap(now: number): void {
    const last = this.lastHeartbeatAt;
    this.lastHeartbeatAt = now;
    if (last === 0) return;
    if (this.suspendGapMs <= 0) return;
    const gap = now - last - RUN_HEARTBEAT_INTERVAL_MS;
    if (gap <= this.suspendGapMs) return;
    let shifted = 0;
    for (const attempt of this.inflightAttempts.values()) {
      attempt.lastProgressAt += gap;
      if (attempt.stallAbortedAt !== undefined) attempt.stallAbortedAt += gap;
      if (attempt.finalizingSince !== undefined) attempt.finalizingSince += gap;
      if (attempt.storageStallLoggedAt !== undefined) attempt.storageStallLoggedAt += gap;
      if (attempt.lastLongRunningLogAt !== undefined) attempt.lastLongRunningLogAt += gap;
      attempt.startedAt += gap;
      shifted += 1;
    }
    this.logger?.info?.('scheduler: absorbed system-suspend gap into stall accounting', {
      schedulerInstanceId: this.schedulerInstanceId,
      processId: this.processId,
      gapMs: gap,
      shiftedRuns: shifted,
    });
  }

  private countSlotsInUse(): number {
    let n = 0;
    for (const attempt of this.inflightAttempts.values()) {
      if (attempt.phase !== 'queued' && attempt.phase !== 'cancelling') n += 1;
    }
    return n;
  }

  private enforceStallGuard(now: number): void {
    if (this.runStallMs <= 0) return;
    for (const attempt of [...this.inflightAttempts.values()]) {
      if (attempt.phase === 'queued') continue;
      if ((attempt.executionMode ?? 'agent') === 'script') continue;
      if (!attempt.controllerRegistered || attempt.phase === 'finalizing') {
        const wedgedSince =
          attempt.phase === 'finalizing'
            ? attempt.finalizingSince ?? attempt.lastProgressAt
            : attempt.lastProgressAt;
        if (now - wedgedSince < this.runStallMs) continue;
        this.logStorageStall(attempt, now, now - wedgedSince);
        continue;
      }
      if (attempt.stallAbortedAt === undefined) {
        if (now - attempt.lastProgressAt < this.runStallMs) continue;
        attempt.stallAbortedAt = now;
        this.logger?.warn?.('scheduler: run stalled with no progress, aborting', {
          schedulerInstanceId: this.schedulerInstanceId,
          processId: this.processId,
          ...this.describeInflightRun(attempt, now),
          noProgressMs: now - attempt.lastProgressAt,
          runStallMs: this.runStallMs,
        });
        try {
          this.inflightControllers.get(attempt.runId)?.abort();
        } catch (err) {
          this.logger?.warn?.('scheduler: stall abort threw', err);
        }
        continue;
      }
      if (now - attempt.stallAbortedAt < this.runStallAbortGraceMs) continue;
      void this.forceReleaseStalledRun(attempt, now).catch((err) => {
        this.logger?.error?.('scheduler: forceReleaseStalledRun threw', {
          schedulerInstanceId: this.schedulerInstanceId,
          processId: this.processId,
          runId: attempt.runId,
          scheduleId: attempt.scheduleId,
          error: String(err),
        });
      });
    }
  }

  private logStorageStall(attempt: InflightAttempt, now: number, wedgedMs: number): void {
    const last = attempt.storageStallLoggedAt;
    if (last !== undefined && now - last < this.runStallMs) return;
    attempt.storageStallLoggedAt = now;
    this.logger?.error?.(
      attempt.controllerRegistered
        ? 'scheduler: run stalled while persisting its terminal state — storage await appears wedged'
        : 'scheduler: run stalled before its abort controller was registered — storage await appears wedged',
      {
        schedulerInstanceId: this.schedulerInstanceId,
        processId: this.processId,
        ...this.describeInflightRun(attempt, now),
        wedgedMs,
        runStallMs: this.runStallMs,
        slotsInUse: this.countSlotsInUse(),
        maxConcurrentRuns: this.maxConcurrentRuns,
      },
    );
  }

  private async forceReleaseStalledRun(attempt: InflightAttempt, now: number): Promise<void> {
    const { runId, scheduleId } = attempt;
    if (!this.inflightControllers.has(runId)) return;
    this.abandonedRuns.add(runId);
    this.inflightControllers.delete(runId);
    this.transitionAttempt(attempt, 'finalizing', 'force-release');
    const set = this.inflightByschedule.get(scheduleId);
    if (set) {
      set.delete(runId);
      if (set.size === 0) this.inflightByschedule.delete(scheduleId);
    }
    const sessionId = this.resolveTerminalSessionId(
      runId,
      undefined,
      this.activeSchedules.get(scheduleId)?.targetSessionId,
    );
    if (sessionId !== undefined) {
      if (this.sessionIdToRunId.get(sessionId) === runId) this.sessionIdToRunId.delete(sessionId);
      this.runIdToSessionId.delete(runId);
    }
    this.runIdToBoundSessionId.delete(runId);
    this.silencedRuns.delete(runId);
    this.quietFailedRuns.delete(runId);
    this.consecutiveDeferrals.delete(scheduleId);
    const noProgressMs = now - attempt.lastProgressAt;
    this.logger?.error?.('scheduler: force-releasing stalled run slot (runner never settled)', {
      schedulerInstanceId: this.schedulerInstanceId,
      processId: this.processId,
      ...this.describeInflightRun(attempt, now),
      noProgressMs,
      abortGraceMs: this.runStallAbortGraceMs,
      slotsInUse: this.countSlotsInUse(),
      slotReleasePending: true,
      maxConcurrentRuns: this.maxConcurrentRuns,
    });
    this.emitRuntimeState();
    attempt.forceReleaseOwnsCleanup = true;
    try {
      await this.finishForceReleasedRun(attempt, now, noProgressMs, sessionId);
    } finally {
      attempt.forceReleaseOwnsCleanup = false;
      this.finishInflightAttempt(runId);
    }
  }

  private async finishForceReleasedRun(
    attempt: InflightAttempt,
    now: number,
    noProgressMs: number,
    sessionId?: string,
  ): Promise<void> {
    const { runId, scheduleId } = attempt;
    const errorMsg =
      `run stalled: no progress for ${Math.round(noProgressMs / 60_000)}min ` +
      `and did not stop within ${Math.round(this.runStallAbortGraceMs / 1000)}s of abort`;
    let persisted = false;
    try {
      persisted = (await this.storage.updateRun(runId, {
        status: 'failed',
        finishedAt: now,
        errorMsg,
        ...(sessionId ? { sessionId } : {}),
      })) !== null;
    } catch (err) {
      this.logger?.warn?.('scheduler: stalled run updateRun failed', { runId, error: String(err) });
    }
    if (!persisted) {
      this.logger?.error?.(
        'scheduler: stalled run terminal state not persisted; leaving row to the stale-run sweep',
        { schedulerInstanceId: this.schedulerInstanceId, processId: this.processId, runId, scheduleId },
      );
      await this.replanAfterStalledClaim(attempt, now);
      this.emitEvent({ type: 'changed', scheduleId });
      if (this.needsForcedFailureNotification(runId)) {
        void this.notifyForcedFailure(scheduleId, runId, errorMsg);
      }
      return;
    }
    this.emitFailed(scheduleId, runId, errorMsg, sessionId);
    if (this.needsForcedFailureNotification(runId)) {
      void this.notifyForcedFailure(scheduleId, runId, errorMsg);
    }
    await this.replanAfterStalledClaim(attempt, now);
    this.emitEvent({ type: 'changed', scheduleId });
  }

  private async replanAfterStalledClaim(plan: StalledClaimPlan, now: number): Promise<void> {
    const { scheduleId } = plan;
    const attempt: ReplanAttempt = {
      ...plan,
      issueSeq: (this.replanIssueSeq += 1),
      generation: this.listActiveGeneration,
    };
    this.replanLatestIssue.set(scheduleId, attempt.issueSeq);
    try {
      const settled = await this.applyStalledClaimReplan(attempt, now);
      if (this.isSupersededReplanAttempt(scheduleId, attempt)) return;
      if (settled && attempt.generation === this.listActiveGeneration) {
        this.pendingReplans.delete(scheduleId);
        return;
      }
      this.pendingReplans.set(scheduleId, {
        scheduleId,
        runId: attempt.runId,
        startedAt: attempt.startedAt,
        source: attempt.source,
      });
    } catch (err) {
      if (!this.isSupersededReplanAttempt(scheduleId, attempt)) {
        this.pendingReplans.set(scheduleId, {
          scheduleId,
          runId: attempt.runId,
          startedAt: attempt.startedAt,
          source: attempt.source,
        });
      }
      this.logger?.warn?.('scheduler: replan after stalled run failed — queued for retry', {
        scheduleId,
        runId: attempt.runId,
        error: String(err),
      });
    }
  }

  private isSupersededReplanAttempt(scheduleId: string, attempt: ReplanAttempt): boolean {
    const tracked = this.pendingReplans.get(scheduleId);
    if (tracked && tracked.startedAt > attempt.startedAt) return true;
    const latest = this.replanLatestIssue.get(scheduleId);
    return latest !== undefined && latest > attempt.issueSeq;
  }

  private isRetiredReplanWrite(scheduleId: string, row: Schedule | undefined): boolean {
    if (!row || row.nextFireAt === undefined) return false;
    const receipt = this.replanWriteReceipts
      .get(scheduleId)
      ?.find((r) => r.identity === replanWriteIdentity(row));
    if (!receipt) return false;
    const latest = this.replanLatestIssue.get(scheduleId);
    const superseded = latest !== undefined && receipt.issueSeq < latest;
    const olderGeneration = receipt.generation < this.listActiveGeneration;
    return superseded || olderGeneration;
  }

  private recordReplanWrite(
    scheduleId: string,
    value: number,
    issueSeq: number,
    base: Schedule,
  ): ReplanWriteReceipt {
    const receipts = this.replanWriteReceipts.get(scheduleId) ?? [];
    const receipt: ReplanWriteReceipt = {
      value,
      issueSeq,
      generation: this.listActiveGeneration,
      identity: replanWriteIdentity({ ...base, nextFireAt: value }),
    };
    receipts.push(receipt);
    this.replanWriteReceipts.set(scheduleId, receipts);
    return receipt;
  }

  private refreshReplanWriteReceipt(
    scheduleId: string,
    receipt: ReplanWriteReceipt,
    persisted: Schedule,
  ): void {
    if (!this.replanWriteReceipts.get(scheduleId)?.includes(receipt)) return;
    receipt.identity = replanWriteIdentity(persisted);
  }

  private dropReplanWrite(scheduleId: string, value: number, issueSeq: number): void {
    const receipts = this.replanWriteReceipts.get(scheduleId);
    if (!receipts) return;
    const rest = receipts.filter((r) => !(r.value === value && r.issueSeq === issueSeq));
    if (rest.length === 0) this.replanWriteReceipts.delete(scheduleId);
    else this.replanWriteReceipts.set(scheduleId, rest);
  }

  private settleReplanWrite(scheduleId: string, value: number, issueSeq: number): void {
    const receipts = this.replanWriteReceipts.get(scheduleId);
    if (!receipts) return;
    const rest = receipts.filter((r) => r.issueSeq >= issueSeq);
    if (rest.length === 0) this.replanWriteReceipts.delete(scheduleId);
    else this.replanWriteReceipts.set(scheduleId, rest);
  }

  private invalidateReplanWriteReceipts(scheduleId: string): void {
    if (this.replanWriteReceipts.delete(scheduleId)) {
      this.logger?.info?.('scheduler: invalidated replan write receipts after a scheduling edit', {
        scheduleId,
      });
    }
  }

  private async applyStalledClaimReplan(attempt: ReplanAttempt, now: number): Promise<boolean> {
    const { scheduleId } = attempt;
    if (attempt.source !== 'automatic') {
      this.logger?.info?.('scheduler: skipping replan for stalled non-automatic run', {
        schedulerInstanceId: this.schedulerInstanceId,
        processId: this.processId,
        scheduleId,
        runId: attempt.runId,
        source: attempt.source,
      });
      return true;
    }
    {
      const generation = this.listActiveGeneration;
      const current = await this.replanStorage.get(scheduleId);
      if (!current) return true;
      if (current.status !== 'active') return true;
      if (await this.expireSchedule(current, now, undefined, this.replanStorage)) return true;
      if (this.listActiveGeneration !== generation) {
        this.logger?.info?.('scheduler: retired replan skipped before writing', {
          schedulerInstanceId: this.schedulerInstanceId,
          processId: this.processId,
          scheduleId,
          runId: attempt.runId,
        });
        return false;
      }
      const retiredWrite = this.isRetiredReplanWrite(scheduleId, current);
      if (current.nextFireAt !== undefined && !retiredWrite) return true;
      if (!current.recurring && !current.manual) {
        const updated = await this.expireStalledOneShot(scheduleId, current, attempt, now);
        if (updated) return true;
        const fresh = await this.replanStorage.get(scheduleId);
        if (
          fresh &&
          fresh.status === 'active' &&
          fresh.recurring &&
          !fresh.manual &&
          fresh.nextFireAt === undefined
        ) {
          const settled = await this.replanRecurringSchedule(scheduleId, fresh, attempt, now);
          return settled;
        }
        return true;
      }
      const settled = await this.replanRecurringSchedule(scheduleId, current, attempt, now);
      return settled;
    }
  }

  private async expireStalledOneShot(
    scheduleId: string,
    row: Schedule,
    attempt: ReplanAttempt,
    now: number,
  ): Promise<Schedule | null> {
    const updated = await this.replanStorage.update(scheduleId, {
      lastFiredAt: attempt.startedAt,
      lastFinishedAt: now,
      status: 'expired',
      nextFireAt: undefined,
    }, row);
    if (updated?.status === 'expired') this.activeSchedules.delete(scheduleId);
    this.logger?.info?.('scheduler: expired one-shot schedule after stalled run', {
      schedulerInstanceId: this.schedulerInstanceId,
      processId: this.processId,
      scheduleId,
      runId: attempt.runId,
      persisted: updated !== null,
    });
    return updated;
  }

  private writeReplanNextFireAt(
    scheduleId: string,
    fresh: Schedule,
    freshNext: number,
    attempt: ReplanAttempt,
  ): Promise<Schedule | null> {
    const write = this.replanStorage.update(scheduleId, { nextFireAt: freshNext }, fresh, 'replan');
    const receipt = this.recordReplanWrite(scheduleId, freshNext, attempt.issueSeq, fresh);
    void write.then(
      (row) => {
        if (row) {
          this.refreshReplanWriteReceipt(scheduleId, receipt, row);
          this.settleReplanWrite(scheduleId, freshNext, attempt.issueSeq);
        } else this.dropReplanWrite(scheduleId, freshNext, attempt.issueSeq);
      },
      () => this.dropReplanWrite(scheduleId, freshNext, attempt.issueSeq),
    );
    return write;
  }

  private async replanRecurringSchedule(
    scheduleId: string,
    current: Schedule,
    attempt: ReplanAttempt,
    now: number,
  ): Promise<boolean> {
    const next = computeNextFireAt(current, now, { ignorePersistedNextFireAt: true });
    if (next === undefined) return true;
    const write = this.writeReplanNextFireAt(scheduleId, current, next, attempt);
    let updated = await write;
    if (!updated) {
      const fresh = await this.replanStorage.get(scheduleId);
      if (
        fresh &&
        fresh.status === 'active' &&
        this.isRetiredReplanWrite(scheduleId, fresh)
      ) {
        const freshNext = computeNextFireAt(fresh, now, { ignorePersistedNextFireAt: true });
        if (freshNext !== undefined) {
          updated = await this.writeReplanNextFireAt(scheduleId, fresh, freshNext, attempt);
          if (!updated) return false;
        }
      } else if (
        fresh &&
        fresh.status === 'active' &&
        !fresh.manual &&
        fresh.nextFireAt === undefined
      ) {
        if (fresh.recurring) {
          const freshNext = computeNextFireAt(fresh, now, { ignorePersistedNextFireAt: true });
          if (freshNext !== undefined) {
            updated = await this.writeReplanNextFireAt(scheduleId, fresh, freshNext, attempt);
            if (!updated) return false;
          }
        } else {
          const expired = await this.expireStalledOneShot(scheduleId, fresh, attempt, now);
          return expired !== null;
        }
      }
    }
    if (updated && updated.status === 'active') {
      this.activeSchedules.set(scheduleId, updated);
    }
    this.logger?.info?.('scheduler: replanned schedule after stalled run', {
      schedulerInstanceId: this.schedulerInstanceId,
      processId: this.processId,
      scheduleId,
      runId: attempt.runId,
      nextFireAt: next,
      persisted: updated !== null,
    });
    return true;
  }

  private async retryPendingReplans(now: number): Promise<void> {
    if (this.pendingReplans.size === 0) return;
    for (const pending of [...this.pendingReplans.values()]) {
      const inFlight = this.inFlightReplans.get(pending.scheduleId);
      if (
        inFlight &&
        inFlight.startedAt >= pending.startedAt &&
        inFlight.generation >= this.listActiveGeneration
      ) continue;
      if (!this.mayIssueStorageRequest(replanKey(pending.scheduleId))) {
        continue;
      }
      const attempt = this.replanAfterStalledClaim(pending, now);
      this.inFlightReplans.set(pending.scheduleId, {
        startedAt: pending.startedAt,
        attempt,
        generation: this.listActiveGeneration,
      });
      this.trackOutstandingRequest(replanKey(pending.scheduleId), attempt);
      try {
        await attempt;
      } finally {
        const tracked = this.inFlightReplans.get(pending.scheduleId);
        if (tracked && tracked.attempt === attempt) {
          this.inFlightReplans.delete(pending.scheduleId);
        }
      }
    }
  }

  private describeStallAbort(runError: string | undefined): string {
    const base =
      `run aborted by stall guard: no progress for over ` +
      `${Math.round(this.runStallMs / 60_000)}min`;
    return runError ? `${base} (${runError})` : base;
  }

  private async notifyForcedFailure(
    scheduleId: string,
    runId: string,
    errorMsg: string,
  ): Promise<void> {
    if (!this.notifyForcedFailureHook) return;
    try {
      await this.notifyForcedFailureHook({ scheduleId, runId, errorMsg });
    } catch (err) {
      this.logger?.warn?.('scheduler: notifyForcedFailure hook threw', {
        scheduleId,
        runId,
        error: String(err),
      });
    }
  }

  private consumeAbandonedRun(runId: string): boolean {
    if (!this.abandonedRuns.has(runId)) return false;
    this.abandonedRuns.delete(runId);
    this.logger?.warn?.('scheduler: discarding late settle of force-released run', {
      schedulerInstanceId: this.schedulerInstanceId,
      processId: this.processId,
      runId,
    });
    return true;
  }
}

function replanWriteIdentity(row: Schedule): string {
  return JSON.stringify([
    row.scheduleRevision ?? 0,
    row.lastFiredAt ?? null,
    row.nextFireAt ?? null,
    row.status,
    row.recurring,
    row.manual ?? false,
    row.cronExpr ?? null,
    row.timezone ?? null,
    row.intervalMs ?? null,
    row.expireAt ?? null,
  ]);
}

function computeNextFireAt(
  schedule: Schedule,
  fromMs: number,
  options?: { ignorePersistedNextFireAt?: boolean; preserveRecentMisfire?: boolean },
): number | undefined {
  if (hasExpired(schedule, fromMs)) return undefined;
  if (schedule.manual) return undefined;
  if (!schedule.recurring && schedule.lastFiredAt !== undefined) return undefined;
  nextCronOrMonthlyFire(schedule.cronExpr, fromMs, schedule.timezone);
  if (schedule.intervalMs !== undefined) {
    const intervalMs = schedule.intervalMs;
    const maxPreservedNextFireAt = fromMs + intervalMs + Math.floor(intervalMs / 2);
    if (
      !options?.ignorePersistedNextFireAt &&
      schedule.nextFireAt !== undefined &&
      schedule.nextFireAt > fromMs &&
      schedule.nextFireAt <= maxPreservedNextFireAt
    ) {
      return beforeDeadline(schedule, schedule.nextFireAt);
    }
    const hasOverduePersistedNext =
      !options?.ignorePersistedNextFireAt &&
      schedule.nextFireAt !== undefined &&
      schedule.nextFireAt <= fromMs;
    if (!hasOverduePersistedNext) {
      const planned = (schedule.lastFinishedAt ?? schedule.createdAt) + intervalMs;
      if (planned > fromMs && planned <= fromMs + intervalMs) {
        return beforeDeadline(schedule, planned);
      }
    }
    const phaseAnchor =
      schedule.createdAt <= fromMs
        ? schedule.createdAt
        : (schedule.lastFinishedAt ?? schedule.createdAt);
    return beforeDeadline(schedule, nextIntervalFire(phaseAnchor, intervalMs, fromMs));
  }
  if (
    options?.preserveRecentMisfire &&
    !options?.ignorePersistedNextFireAt &&
    schedule.nextFireAt !== undefined &&
    Number.isFinite(schedule.nextFireAt) &&
    schedule.nextFireAt > 0 &&
    schedule.nextFireAt <= fromMs &&
    fromMs - schedule.nextFireAt <= STARTUP_MISFIRE_GRACE_MS &&
    (schedule.lastFiredAt === undefined || schedule.lastFiredAt < schedule.nextFireAt) &&
    nextCronOrMonthlyFire(schedule.cronExpr, schedule.nextFireAt - 1, schedule.timezone) === schedule.nextFireAt
  ) {
    return beforeDeadline(schedule, schedule.nextFireAt);
  }
  return beforeDeadline(schedule, nextCronOrMonthlyFire(schedule.cronExpr, fromMs, schedule.timezone));
}

function normalizeExpireAt(value: number | null | undefined): number | undefined {
  if (value == null) return undefined;
  if (!Number.isSafeInteger(value) || !Number.isFinite(new Date(value).getTime())) {
    throw new Error('expireAt must be a valid Unix millisecond timestamp');
  }
  return value;
}

/**
 * 持续运行的「执行体身份」：决定保活成哪一个执行体的定义字段——运行方式、执行
 * 模式、命令、能力清单、工作目录与阈值配置。修改路径据此拆除旧执行体（身份一
 * 变即换代，见 updateUnlocked）；投递路径据此判断等待窗口内身份是否已换代
 * （review r25 Greptile P1：只查「是否仍在册」会漏掉一次编辑整体完成——栅栏已
 * 退场、行按新配置重新入册——之后仍拿旧快照投递的窗口）。
 * 身份不含排期与易变字段（lastFiredAt / nextFireAt / updatedAt /
 * scheduleRevision / lastFinishedAt），投递前的 lastFiredAt 落库本身会推进后两者。
 */
function residentExecutorIdentityEquals(
  a: Pick<Schedule, 'lifecycle' | 'executionMode' | 'scriptConfig' | 'workingDir' | 'residentConfig'>,
  b: Pick<Schedule, 'lifecycle' | 'executionMode' | 'scriptConfig' | 'workingDir' | 'residentConfig'>,
): boolean {
  return (
    a.lifecycle === b.lifecycle &&
    a.executionMode === b.executionMode &&
    (a.scriptConfig?.command ?? '') === (b.scriptConfig?.command ?? '') &&
    scriptCapabilitiesEquals(a.scriptConfig?.capabilities, b.scriptConfig?.capabilities) &&
    (a.workingDir ?? '') === (b.workingDir ?? '') &&
    residentConfigEquals(resolveResidentConfig(a.residentConfig), resolveResidentConfig(b.residentConfig))
  );
}

/** 能力清单按集合比较（顺序无关）；单边缺失视为不同。 */
function scriptCapabilitiesEquals(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  if (a === undefined && b === undefined) return true;
  if (a === undefined || b === undefined) return false;
  if (a.length !== b.length) return false;
  const sortedA = [...a].sort();
  const sortedB = [...b].sort();
  return sortedA.every((v, i) => v === sortedB[i]);
}

function hasExpired(schedule: { expireAt?: number | null }, now: number): boolean {
  return schedule.expireAt != null && now >= schedule.expireAt;
}

function beforeDeadline(schedule: { expireAt?: number | null }, next: number | undefined): number | undefined {
  return next !== undefined && schedule.expireAt != null && next >= schedule.expireAt ? undefined : next;
}

function defaultGenerateId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}
