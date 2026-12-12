import { Injectable, Logger, Optional } from '@nestjs/common'

import {
  MUAPI_CATEGORY,
  TASK_TYPES,
  TaskType,
} from 'src/generation/generation.types'
import { MuapiClient } from 'src/generation/muapi/muapi.client'
import {
  MuapiModel,
  MuapiModelDetail,
} from 'src/generation/muapi/muapi.schemas'

export interface CatalogModel extends MuapiModel {
  taskType: TaskType
}

export type Resolution =
  | { kind: 'exact'; model: CatalogModel }
  | { kind: 'ambiguous'; candidates: CatalogModel[] } // 2 to 5, best first
  | { kind: 'none'; suggestions: CatalogModel[] } // up to 3, may be empty

export interface CatalogFilter {
  taskType?: TaskType
  family?: string
  query?: string
}

export interface MuapiCatalogOptions {
  /** Milliseconds since the epoch; tests move it. Defaults to `Date.now`. */
  now?: () => number
}

export const CATALOG_TTL_MS = 6 * 60 * 60 * 1000
export const DETAIL_TTL_MS = 60 * 60 * 1000
/** After a failed refresh, the stale value is served for at least this long. */
export const REFRESH_RETRY_MS = 60 * 1000

const MAX_CANDIDATES = 5
const MAX_SUGGESTIONS = 3

// Resolve scoring, in tenths of a point so the arithmetic stays integral.
const FULL_MATCH = 10
const PARTIAL_MATCH = 5
const EXTRA_TOKEN = 1
const TASK_TYPE_BONUS = 3
/** Models this close to the best score are not clearly worse. */
const AMBIGUITY_MARGIN = 5
/** Shortest query token that may match inside a longer name token. */
const MIN_PARTIAL_LENGTH = 3

const TASK_TYPE_BY_CATEGORY = new Map<string, TaskType>(
  TASK_TYPES.map(taskType => [MUAPI_CATEGORY[taskType], taskType]),
)

const normalise = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, '')

/** Words and version numbers: "wan2.7-video-edit" is wan, 2.7, video, edit. */
const tokenise = (text: string): string[] =>
  text.toLowerCase().match(/\d+(?:\.\d+)*|[a-z]+/g) ?? []

const byFamilyThenPrice = (a: CatalogModel, b: CatalogModel) =>
  a.family.localeCompare(b.family) ||
  a.costUsd - b.costUsd ||
  a.name.localeCompare(b.name)

const byPriceThenName = (a: CatalogModel, b: CatalogModel) =>
  a.costUsd - b.costUsd || a.name.localeCompare(b.name)

/**
 * One value kept for `ttlMs`. Past that, readers still get the old value while
 * one background fetch replaces it; a failed fetch is not retried for
 * `REFRESH_RETRY_MS`. With no value yet, the fetch's failure reaches callers.
 */
class TtlCache<T> {
  private value: T | undefined
  private loaded = false
  private loadedAt = 0
  private retryAt = 0
  private inflight: Promise<T> | null = null

  constructor(
    private readonly fetch: () => Promise<T>,
    private readonly ttlMs: number,
    private readonly now: () => number,
    private readonly onRefreshError: (error: unknown) => void,
  ) {}

  get hasValue() {
    return this.loaded
  }

  peek(): T | undefined {
    return this.value
  }

  async get(): Promise<T> {
    if (!this.loaded) return this.load()

    const now = this.now()
    if (now - this.loadedAt >= this.ttlMs && now >= this.retryAt) {
      this.refresh()
    }

    return this.value as T
  }

  private load(): Promise<T> {
    this.inflight ??= this.fetch()
      .then(value => {
        this.value = value
        this.loaded = true
        this.loadedAt = this.now()
        return value
      })
      .finally(() => {
        this.inflight = null
      })

    return this.inflight
  }

  private refresh() {
    if (this.inflight) return

    this.load().catch((error: unknown) => {
      this.retryAt = this.now() + REFRESH_RETRY_MS
      this.onRefreshError(error)
    })
  }
}

/**
 * MuAPI's catalog (about 920 models, 710 KB), held in memory and read through
 * here. It never goes into a prompt: callers ask for a few models at a time.
 */
@Injectable()
export class MuapiCatalogService {
  private readonly logger = new Logger(MuapiCatalogService.name)
  private readonly now: () => number
  private readonly catalog: TtlCache<CatalogModel[]>
  private readonly details = new Map<string, TtlCache<MuapiModelDetail>>()

  constructor(
    private readonly client: MuapiClient,
    @Optional() options?: MuapiCatalogOptions,
  ) {
    this.now = options?.now ?? Date.now
    this.catalog = new TtlCache(
      () => this.fetchCatalog(),
      CATALOG_TTL_MS,
      this.now,
      error => this.logRefreshFailure('catalog', error),
    )
  }

  /** Models of the five task types that are enabled and not coming soon. */
  async list(filter?: CatalogFilter): Promise<CatalogModel[]> {
    const family = filter?.family ? normalise(filter.family) : null
    const words = filter?.query ? tokenise(filter.query) : []

    return (await this.catalog.get())
      .filter(model => !filter?.taskType || model.taskType === filter.taskType)
      .filter(model => family === null || normalise(model.family) === family)
      .filter(model => {
        if (words.length === 0) return true

        const haystack = `${model.name} ${model.family} ${model.description}`
        const haystackWords = tokenise(haystack)

        return words.every(word =>
          haystackWords.some(candidate => candidate.includes(word)),
        )
      })
      .sort(byFamilyThenPrice)
  }

  async get(name: string): Promise<CatalogModel | null> {
    const models = await this.catalog.get()
    const lower = name.toLowerCase()

    return (
      models.find(model => model.name === name) ??
      models.find(model => model.name.toLowerCase() === lower) ??
      null
    )
  }

  /** The model's schema; cached per model. */
  async detail(name: string): Promise<MuapiModelDetail> {
    let cache = this.details.get(name)

    if (!cache) {
      cache = new TtlCache(
        () => this.client.getModel(name),
        DETAIL_TTL_MS,
        this.now,
        error => this.logRefreshFailure(`detail ${name}`, error),
      )
      this.details.set(name, cache)
    }

    try {
      return await cache.get()
    } catch (error) {
      // Nothing cached: drop the entry so unknown names do not pile up.
      if (!cache.hasValue) this.details.delete(name)
      throw error
    }
  }

  async resolve(query: string, taskType?: TaskType): Promise<Resolution> {
    const models = await this.catalog.get()
    const normalised = normalise(query)

    if (normalised) {
      const equal = models.filter(model => normalise(model.name) === normalised)

      if (equal.length > 0) {
        const best =
          equal.find(model => model.name === query.trim()) ??
          equal.find(model => model.taskType === taskType) ??
          [...equal].sort(byPriceThenName)[0]

        return { kind: 'exact', model: best }
      }
    }

    const queryTokens = [...new Set(tokenise(query))]
    const scored = models
      .map(model => ({ model, ...this.score(model, queryTokens, taskType) }))
      .filter(entry => entry.matched > 0)
      .sort(
        (a, b) =>
          b.score - a.score ||
          a.model.costUsd - b.model.costUsd ||
          a.model.name.localeCompare(b.model.name),
      )

    if (scored.length === 0) {
      return {
        kind: 'none',
        suggestions: models
          .filter(model => !taskType || model.taskType === taskType)
          .sort(byPriceThenName)
          .slice(0, MAX_SUGGESTIONS),
      }
    }

    const close = scored
      .filter(entry => entry.score >= scored[0].score - AMBIGUITY_MARGIN)
      .slice(0, MAX_CANDIDATES)

    if (close.length === 1) return { kind: 'exact', model: close[0].model }

    return { kind: 'ambiguous', candidates: close.map(entry => entry.model) }
  }

  async families(
    taskType?: TaskType,
  ): Promise<{ family: string; count: number; fromUsd: number }[]> {
    const byFamily = new Map<string, { count: number; fromUsd: number }>()

    for (const model of await this.list({ taskType })) {
      const entry = byFamily.get(model.family)

      if (entry) {
        entry.count += 1
        entry.fromUsd = Math.min(entry.fromUsd, model.costUsd)
      } else {
        byFamily.set(model.family, { count: 1, fromUsd: model.costUsd })
      }
    }

    return [...byFamily]
      .map(([family, entry]) => ({ family, ...entry }))
      .sort((a, b) => a.family.localeCompare(b.family))
  }

  /** Number of models held; 0 before the first load. */
  size(): number {
    return this.catalog.peek()?.length ?? 0
  }

  /**
   * How well `model` fits the query tokens. `matched` counts only query
   * tokens found in the name or family; the task-type bonus and the penalty
   * for name tokens the query never mentioned only reorder.
   */
  private score(
    model: CatalogModel,
    queryTokens: string[],
    taskType: TaskType | undefined,
  ) {
    const nameTokens = tokenise(model.name)
    const pool = [...nameTokens, ...tokenise(model.family)]

    const credit = (queryToken: string, candidate: string) => {
      if (candidate === queryToken) return FULL_MATCH

      return queryToken.length >= MIN_PARTIAL_LENGTH &&
        candidate.includes(queryToken)
        ? PARTIAL_MATCH
        : 0
    }

    const matched = queryTokens.reduce(
      (sum, queryToken) =>
        sum + Math.max(0, ...pool.map(token => credit(queryToken, token))),
      0,
    )
    const extra = nameTokens.filter(
      token => !queryTokens.some(queryToken => credit(queryToken, token) > 0),
    ).length

    return {
      matched,
      score:
        matched -
        extra * EXTRA_TOKEN +
        (taskType && model.taskType === taskType ? TASK_TYPE_BONUS : 0),
    }
  }

  private async fetchCatalog(): Promise<CatalogModel[]> {
    const models: CatalogModel[] = []

    for (const model of await this.client.listModels()) {
      const taskType = TASK_TYPE_BY_CATEGORY.get(model.category)

      if (taskType && model.enabled && !model.comingSoon) {
        models.push({ ...model, taskType })
      }
    }

    return models
  }

  private logRefreshFailure(what: string, error: unknown) {
    this.logger.warn(
      { what, error: error instanceof Error ? error.message : String(error) },
      'MuAPI refresh failed, serving the cached value',
    )
  }
}
