// Every model of the five categories, recorded 2026-12-24 from MuAPI's public
// endpoints: one per line, cut down to the name, category, price, the start of
// the description, and the fields that are media, required or the prompt.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  CatalogModel,
  toCatalogModel,
} from 'src/generation/catalog/muapi-catalog.service'
import type { MuapiModelDetail } from 'src/generation/muapi/muapi.schemas'

type Recorded = Pick<
  MuapiModelDetail,
  | 'name'
  | 'description'
  | 'category'
  | 'family'
  | 'costUsd'
  | 'dynamicPricing'
  | 'properties'
  | 'required'
>

export const catalogDetails: MuapiModelDetail[] = readFileSync(
  join(__dirname, 'catalog.jsonl'),
  'utf8',
)
  .trim()
  .split('\n')
  .map(line => {
    const model = JSON.parse(line) as Recorded
    return {
      ...model,
      endpoint: `/api/v1/${model.name}`,
      inputFields: Object.keys(model.properties),
      requiredFields: model.required,
      enabled: true,
      comingSoon: false,
    }
  })

/** The same, as the catalog service holds them once every schema has loaded. */
export const catalogModels: CatalogModel[] = catalogDetails.flatMap(
  detail => toCatalogModel(detail, detail) ?? [],
)
