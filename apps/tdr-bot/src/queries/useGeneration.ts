'use client'

import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'

import { ApiClient } from 'src/api/api.client'
import type { GenerationJobView } from 'src/api/api.types'
import {
  ACTIVE_STATUSES,
  type JobStatus,
  type TaskType,
} from 'src/generation/generation.types'
import type { GenerationSettingsPatch } from 'src/generation/settings/generation-settings.schema'

const apiClient = new ApiClient()

/** How often the page re-reads while a job is in flight. */
export const GENERATION_POLL_MS = 5000

const ROOT_KEY = ['generation'] as const

export const GENERATION_KEYS = {
  settings: [...ROOT_KEY, 'settings'],
  summary: [...ROOT_KEY, 'summary'],
  models: (taskType: TaskType) => [...ROOT_KEY, 'models', taskType],
  jobs: [...ROOT_KEY, 'jobs'],
  job: [...ROOT_KEY, 'job'],
} as const

export function isInFlight(job: Pick<GenerationJobView, 'status'>): boolean {
  return ACTIVE_STATUSES.includes(job.status)
}

export interface GenerationJobsFilter {
  status?: JobStatus
  userId?: string
}

export function useGenerationSettings() {
  return useQuery({
    queryKey: GENERATION_KEYS.settings,
    queryFn: () => apiClient.getGenerationSettings(),
  })
}

export function useUpdateGenerationSettings() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: (patch: GenerationSettingsPatch) =>
      apiClient.updateGenerationSettings(patch),
    // The response is the whole row, so the page shows it at once. The
    // summary carries the cap and the on/off state's effect on jobs.
    onSuccess: settings => {
      queryClient.setQueryData(GENERATION_KEYS.settings, settings)
      return queryClient.invalidateQueries({
        queryKey: GENERATION_KEYS.summary,
      })
    },
  })
}

export function useGenerationModels(taskType: TaskType) {
  return useQuery({
    queryKey: GENERATION_KEYS.models(taskType),
    queryFn: () => apiClient.getGenerationModels(taskType),
    staleTime: 5 * 60 * 1000, // the catalog changes rarely
  })
}

export function useGenerationSummary() {
  return useQuery({
    queryKey: GENERATION_KEYS.summary,
    queryFn: () => apiClient.getGenerationSummary(),
    refetchInterval: query =>
      (query.state.data?.activeJobs ?? 0) > 0 ? GENERATION_POLL_MS : false,
  })
}

/**
 * The job history, newest first. It re-reads while any job is in flight:
 * one the bot counts (`activeJobs`) or one already on screen.
 */
export function useGenerationJobs(
  filter: GenerationJobsFilter,
  activeJobs: number,
) {
  return useInfiniteQuery({
    queryKey: [...GENERATION_KEYS.jobs, filter],
    queryFn: ({ pageParam }) =>
      apiClient.getGenerationJobs({ ...filter, cursor: pageParam }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: last => last.nextCursor ?? undefined,
    refetchInterval: query =>
      activeJobs > 0 ||
      query.state.data?.pages.some(page => page.jobs.some(isInFlight))
        ? GENERATION_POLL_MS
        : false,
  })
}

/** One job with its chain; pass null to skip fetching. */
export function useGenerationJob(id: string | null) {
  return useQuery({
    queryKey: [...GENERATION_KEYS.job, id],
    queryFn: () => apiClient.getGenerationJob(id as string),
    enabled: id !== null,
    refetchInterval: query =>
      query.state.data?.chain?.some(isInFlight) ? GENERATION_POLL_MS : false,
  })
}

export function useCancelGenerationJob() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: (id: string) => apiClient.cancelGenerationJob(id),
    // Also after a failure: a 409 means the list is out of date.
    onSettled: () =>
      Promise.all(
        [
          GENERATION_KEYS.jobs,
          GENERATION_KEYS.job,
          GENERATION_KEYS.summary,
        ].map(queryKey => queryClient.invalidateQueries({ queryKey })),
      ),
  })
}
