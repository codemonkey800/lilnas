import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  Optional,
} from '@nestjs/common'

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
import { fieldSurprises } from 'src/generation/request/field-roles'
import {
  listInputSpec,
  ModelInputSpec,
  parseInputSpec,
} from 'src/generation/request/request-builder'

import { jobOf, ModelJob } from './job-labels'
import {
  alternativesTo,
  fittingModels,
  ListingRequest,
  ModelRequest,
  modelsToList,
  offerable,
  Resolution,
  resolveModel,
} from './model-match'

export interface CatalogModel extends MuapiModel {
  /** What kind of request it is; goes by {@link job} where MuAPI misfiles one. */
  taskType: TaskType
  /** What it is for; null for a model nobody has labelled yet. */
  job: ModelJob | null
  /**
   * What the model takes. From its schema once that has loaded; until then
   * from the list entry, which has no types or limits.
   */
  spec: ModelInputSpec
}

export interface CatalogFilter {
  taskType?: TaskType
}

export interface MuapiCatalogOptions {
  /** Milliseconds since the epoch; tests move it. Defaults to `Date.now`. */
  now?: () => number
}

export const CATALOG_TTL_MS = 6 * 60 * 60 * 1000
export const DETAIL_TTL_MS = 60 * 60 * 1000
/** After a failed refresh, the stale value is served for at least this long. */
export const REFRESH_RETRY_MS = 60 * 1000

/** Schemas fetched at once when loading them all: about 690 take 6 s. */
const DETAIL_CONCURRENCY = 10

const TASK_TYPE_BY_CATEGORY = new Map<string, TaskType>(
  TASK_TYPES.map(taskType => [MUAPI_CATEGORY[taskType], taskType]),
)

/** The general job a label stands for, where that is not up to the category. */
const taskTypeOf = (job: ModelJob | null): TaskType | undefined =>
  job === 'reference-to-video' || job === 'start-end-frame'
    ? 'image-to-video'
    : TASK_TYPES.find(taskType => taskType === job)

/** Null for a category the bot does not generate with. */
export function toCatalogModel(
  model: MuapiModel,
  detail?: MuapiModelDetail,
): CatalogModel | null {
  const filedAs = TASK_TYPE_BY_CATEGORY.get(model.category)
  if (!filedAs) return null
  const job = jobOf(model)

  return {
    ...model,
    taskType: taskTypeOf(job) ?? filedAs,
    job,
    spec: detail ? parseInputSpec(detail) : listInputSpec(model),
  }
}

const byFamilyThenPrice = (a: CatalogModel, b: CatalogModel) =>
  a.family.localeCompare(b.family) ||
  a.costUsd - b.costUsd ||
  a.name.localeCompare(b.name)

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
    /** Called each time a value has been stored. */
    private readonly onLoaded: () => void,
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

  /** Fetches now if the value is missing or past its time, and waits for it. */
  async renew(): Promise<void> {
    if (this.loaded && this.now() - this.loadedAt < this.ttlMs) return
    await this.load()
  }

  private load(): Promise<T> {
    this.inflight ??= this.fetch()
      .then(value => {
        this.value = value
        this.loaded = true
        this.loadedAt = this.now()
        this.onLoaded()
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
 * MuAPI's catalog (about 980 models, 710 KB) and the input schema of every
 * model the bot can use (2.3 MB more), held in memory and read through here.
 * The schemas are loaded in the background at startup and again whenever the
 * list is refreshed, so that choosing a model and building its request go by
 * the same facts. None of it goes into a prompt: callers ask for a few models
 * at a time.
 */
@Injectable()
export class MuapiCatalogService implements OnApplicationBootstrap {
  private readonly logger = new Logger(MuapiCatalogService.name)
  private readonly now: () => number
  private readonly catalog: TtlCache<MuapiModel[]>
  private readonly details = new Map<string, TtlCache<MuapiModelDetail>>()
  /** The catalog with its specs; rebuilt after a list or schema arrives. */
  private view: CatalogModel[] | null = null
  /** Set once the app is up; tests and scripts load schemas one at a time. */
  private loadsAll = false
  private loadingAll = false
  /** When to try again for schemas that failed to load. */
  private retryDetailsAt: number | null = null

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
      () => {
        this.view = null
        void this.loadDetails()
      },
    )
  }

  /** Starts loading everything; returns at once so startup never waits on MuAPI. */
  onApplicationBootstrap() {
    this.loadsAll = true
    this.models()
      // a list that was read before now has not loaded its schemas
      .then(() => this.loadDetails())
      .catch((error: unknown) => this.logRefreshFailure('catalog', error))
  }

  /**
   * Models of the five task types that are enabled, not coming soon, and need
   * nothing the bot cannot supply.
   */
  async list(filter?: CatalogFilter): Promise<CatalogModel[]> {
    return (await this.models())
      .filter(offerable)
      .filter(model => !filter?.taskType || model.taskType === filter.taskType)
      .sort(byFamilyThenPrice)
  }

  /** Any enabled model by its name, also one the bot cannot run. */
  async get(name: string): Promise<CatalogModel | null> {
    const models = await this.models()
    const lower = name.toLowerCase()

    return (
      models.find(model => model.name === name) ??
      models.find(model => model.name.toLowerCase() === lower) ??
      null
    )
  }

  /** The model's schema; cached per model. */
  async detail(name: string): Promise<MuapiModelDetail> {
    const cache = this.detailCache(name)

    try {
      return await cache.get()
    } catch (error) {
      // Nothing cached: drop the entry so unknown names do not pile up.
      if (!cache.hasValue) this.details.delete(name)
      throw error
    }
  }

  private detailCache(name: string): TtlCache<MuapiModelDetail> {
    let cache = this.details.get(name)

    if (!cache) {
      cache = new TtlCache(
        () => this.fetchDetail(name),
        DETAIL_TTL_MS,
        this.now,
        error => this.logRefreshFailure(`detail ${name}`, error),
        () => {
          this.view = null
        },
      )
      this.details.set(name, cache)
    }

    return cache
  }

  /** The catalog as it stands, with each model's best known spec. */
  private async models(): Promise<CatalogModel[]> {
    const listed = await this.catalog.get()

    if (this.retryDetailsAt !== null && this.now() >= this.retryDetailsAt) {
      this.retryDetailsAt = null
      void this.loadDetails()
    }

    this.view ??= listed.flatMap(
      model =>
        toCatalogModel(model, this.details.get(model.name)?.peek()) ?? [],
    )
    return this.view
  }

  /** Loads every listed model's schema that is missing or old; never throws. */
  private async loadDetails(): Promise<void> {
    if (!this.loadsAll || this.loadingAll) return
    this.loadingAll = true

    const queue = (this.catalog.peek() ?? []).map(model => model.name)
    const total = queue.length
    const started = this.now()
    let failed = 0

    const worker = async () => {
      for (let name = queue.shift(); name; name = queue.shift()) {
        const cache = this.detailCache(name)
        try {
          await cache.renew()
        } catch (error) {
          failed += 1
          if (!cache.hasValue) this.details.delete(name)
          this.logger.debug({ name, error }, 'Could not load a MuAPI schema')
        }
      }
    }
    await Promise.all(Array.from({ length: DETAIL_CONCURRENCY }, worker))

    this.loadingAll = false
    if (failed > 0) this.retryDetailsAt = this.now() + REFRESH_RETRY_MS
    this.logger.log(
      { total, failed, ms: this.now() - started },
      'Loaded the MuAPI model schemas',
    )
  }

  /** The model the user's words mean for this request. */
  async resolve(query: string, request: ModelRequest): Promise<Resolution> {
    return resolveModel(await this.models(), query, request)
  }

  /** The models a request may use without naming one, cheapest first. */
  async fitting(request: ModelRequest): Promise<CatalogModel[]> {
    return fittingModels(await this.models(), request)
  }

  /** What to offer in place of a model that cannot take the request. */
  async alternatives(name: string, request: ModelRequest) {
    return alternativesTo(await this.models(), name, request)
  }

  /** The models to show someone who asks what there is. */
  async toList(request: ListingRequest) {
    return modelsToList(await this.models(), request)
  }

  /** Number of models held; 0 before the first load. */
  size(): number {
    return this.catalog.peek()?.length ?? 0
  }

  private async fetchCatalog(): Promise<MuapiModel[]> {
    return (await this.client.listModels()).filter(
      model =>
        TASK_TYPE_BY_CATEGORY.has(model.category) &&
        model.enabled &&
        !model.comingSoon,
    )
  }

  private async fetchDetail(name: string): Promise<MuapiModelDetail> {
    const detail = await this.client.getModel(name)
    const surprises = fieldSurprises(detail.properties, detail.category)

    if (surprises.length > 0) {
      this.logger.warn(
        { model: name, surprises },
        'MuAPI media fields the role table does not cover are left unfilled',
      )
    }
    return detail
  }

  private logRefreshFailure(what: string, error: unknown) {
    this.logger.warn(
      { what, error: error instanceof Error ? error.message : String(error) },
      'MuAPI refresh failed, serving the cached value',
    )
  }
}
