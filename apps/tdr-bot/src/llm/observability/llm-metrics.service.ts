import { Injectable } from '@nestjs/common'
import { Counter, Gauge, Histogram, register } from '@prometheus-io/client'

import { MODEL_CATALOG } from 'src/llm/models/catalog'

type CallStatus = 'success' | 'error' | 'timeout' | 'schema_failure'
type RetryReason = 'timeout' | 'rate_limit' | 'server_error' | 'other'
type RouterSource = 'fastpath' | 'llm' | 'followup' | 'fallback'

const TOKEN_TYPES = ['input', 'output', 'cached'] as const
const RETRY_REASONS: readonly RetryReason[] = [
  'timeout',
  'rate_limit',
  'server_error',
  'other',
]
/**
 * Every `operation` label passed to the LLM client; add new call sites here
 * (a test fails if a call site's operation is missing).
 */
export const OPERATIONS = [
  'router.classify',
  'chat.respond',
  'math.latex',
  'math.respond',
  'media.intent',
  'media.movieReply',
  'media.tvReply',
  'media.tvDeleteReply',
  'tldr.summarize',
  'tldr.answer',
  'emoji.describe',
  'emoji.describe.batch',
  'response.shorten',
  'christmas.greet',
  'playground.chat',
  'reminder.extract',
  'reminder.confirm',
  'reminder.askMissing',
  'reminder.deliver',
  'reminder.deliverMath',
  'reminder.deliverSearch',
  'reminder.resolveCancel',
  'reminder.topicSwitch',
  'media.classifyType',
  'media.browse',
  'media.downloadStatus',
  'media.downloadStatusEmpty',
  'media.downloadStatusError',
  'media.extractQuery',
  'media.extractTvQuery',
  'media.parseSelection',
  'media.parseTvSelection',
  'media.topicSwitch',
  'media.wrongPick',
  'generation.plan',
  'generation.fill',
  'generation.ambiguous',
  'generation.balance',
  'generation.balanceUnavailable',
  'generation.cancelled',
  'generation.catalogUnavailable',
  'generation.detailsUnavailable',
  'generation.error',
  'generation.incapable',
  'generation.invalid',
  'generation.listing',
  'generation.missingMedia',
  'generation.modelNotFound',
  'generation.noMatch',
  'generation.noModels',
  'generation.notCancellable',
  'generation.nothingWaiting',
  'generation.preparing',
  'generation.prepared',
  'generation.preparedPrice',
  'generation.preparedStopped',
  'generation.downloadFailed',
  'generation.priceAsk',
  'generation.refusal',
  'generation.status',
  'generation.submitted',
  'generation.result',
  'generation.stepResult',
  'generation.stepFailed',
  'generation.stepBlocked',
  'generation.tooManySteps',
  'generation.failure',
  'generation.undelivered',
  'generation.lost',
  'generation.timeout',
] as const

// Registered at module scope against the default registry; module caching
// makes re-imports safe, and getSingleMetric guards against duplicate loads
// (e.g. jest.resetModules) throwing on re-registration.
function getOrCreate<T>(name: string, create: () => T): T {
  return (register.getSingleMetric(name) as T | undefined) ?? create()
}

const callsTotal = getOrCreate(
  'tdr_bot_llm_calls_total',
  () =>
    new Counter({
      name: 'tdr_bot_llm_calls_total',
      help: 'Total LLM calls by operation, model, role and status',
      labelNames: ['operation', 'model', 'role', 'status'],
      registers: [register],
    }),
)

const callDurationSeconds = getOrCreate(
  'tdr_bot_llm_call_duration_seconds',
  () =>
    new Histogram({
      name: 'tdr_bot_llm_call_duration_seconds',
      help: 'Duration of LLM calls by operation and model',
      labelNames: ['operation', 'model'],
      buckets: [0.25, 0.5, 1, 2.5, 5, 10, 20, 30, 45, 60],
      registers: [register],
    }),
)

const tokensByModelTotal = getOrCreate(
  'tdr_bot_llm_tokens_by_model_total',
  () =>
    new Counter({
      name: 'tdr_bot_llm_tokens_by_model_total',
      help: 'Tokens consumed by model and type',
      labelNames: ['model', 'type'],
      registers: [register],
    }),
)

const costUsdTotal = getOrCreate(
  'tdr_bot_llm_cost_usd_total',
  () =>
    new Counter({
      name: 'tdr_bot_llm_cost_usd_total',
      help: 'Estimated LLM spend in USD by model',
      labelNames: ['model'],
      registers: [register],
    }),
)

const retriesTotal = getOrCreate(
  'tdr_bot_llm_retries_total',
  () =>
    new Counter({
      name: 'tdr_bot_llm_retries_total',
      help: 'LLM call retries by operation and reason',
      labelNames: ['operation', 'reason'],
      registers: [register],
    }),
)

const inflight = getOrCreate(
  'tdr_bot_llm_inflight',
  () =>
    new Gauge({
      name: 'tdr_bot_llm_inflight',
      help: 'LLM calls currently in flight by model',
      labelNames: ['model'],
      registers: [register],
    }),
)

const schemaFailuresTotal = getOrCreate(
  'tdr_bot_llm_schema_failures_total',
  () =>
    new Counter({
      name: 'tdr_bot_llm_schema_failures_total',
      help: 'Structured-output schema failures by operation',
      labelNames: ['operation'],
      registers: [register],
    }),
)

const routerDecisionsTotal = getOrCreate(
  'tdr_bot_router_decisions_total',
  () =>
    new Counter({
      name: 'tdr_bot_router_decisions_total',
      help: 'Router decisions by skill and decision source',
      labelNames: ['skill', 'source'],
      registers: [register],
    }),
)

/** Prometheus metrics for the LLM client and router (default registry). */
@Injectable()
export class LlmMetricsService {
  /**
   * prom-client creates a labelled series on its first `inc`, so a series that
   * first appears at 1 is invisible to `increase()` (the first call's cost or
   * retry is dropped after every restart). Known label sets start at 0 here.
   */
  constructor() {
    for (const { id: model } of MODEL_CATALOG) {
      costUsdTotal.inc({ model }, 0)
      for (const type of TOKEN_TYPES) {
        tokensByModelTotal.inc({ model, type }, 0)
      }
    }
    for (const operation of OPERATIONS) {
      schemaFailuresTotal.inc({ operation }, 0)
      for (const reason of RETRY_REASONS) {
        retriesTotal.inc({ operation, reason }, 0)
      }
    }
  }

  /** Increments inflight; the returned `done()` decrements it (idempotent). */
  callStarted(labels: { operation: string; model: string }): () => void {
    inflight.inc({ model: labels.model })
    let finished = false
    return () => {
      if (finished) return
      finished = true
      inflight.dec({ model: labels.model })
    }
  }

  callFinished(l: {
    operation: string
    model: string
    role: string
    status: CallStatus
    durationMs: number
    retries: number
  }): void {
    callsTotal.inc({
      operation: l.operation,
      model: l.model,
      role: l.role,
      status: l.status,
    })
    callDurationSeconds.observe(
      { operation: l.operation, model: l.model },
      l.durationMs / 1000,
    )
    if (l.status === 'schema_failure') {
      schemaFailuresTotal.inc({ operation: l.operation })
    }
  }

  tokens(l: {
    model: string
    input: number
    output: number
    cached?: number
  }): void {
    tokensByModelTotal.inc({ model: l.model, type: 'input' }, l.input)
    tokensByModelTotal.inc({ model: l.model, type: 'output' }, l.output)
    if (l.cached) {
      tokensByModelTotal.inc({ model: l.model, type: 'cached' }, l.cached)
    }
  }

  cost(model: string, usd: number): void {
    if (usd > 0) costUsdTotal.inc({ model }, usd)
  }

  retry(l: { operation: string; reason: RetryReason }): void {
    retriesTotal.inc({ operation: l.operation, reason: l.reason })
  }

  routerDecision(l: { skill: string; source: RouterSource }): void {
    routerDecisionsTotal.inc({ skill: l.skill, source: l.source })
  }
}
