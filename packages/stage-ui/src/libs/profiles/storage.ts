import type { ManualResetRefReturn, RemovableRef, UseStorageOptions } from '@vueuse/core'
import type { MaybeRefOrGetter, WatchOptions } from 'vue'

import { useLocalStorageManualReset } from '@proj-airi/stage-shared/composables'
import { useLocalStorage } from '@vueuse/core'

import { getBootProfileId, resolveProfileStorageKey } from './index'

/** Profile-scoped wrapper around VueUse `useLocalStorage` bound to this window's boot profile. */
export function useProfileLocalStorage<T>(
  key: string,
  initialValue: MaybeRefOrGetter<T>,
  options?: UseStorageOptions<T>,
): RemovableRef<T> {
  return useLocalStorage<T>(resolveProfileStorageKey(key, getBootProfileId()), initialValue, options)
}

/** Profile-scoped wrapper around `useLocalStorageManualReset` bound to this window's boot profile. */
export function useProfileLocalStorageManualReset<T>(
  key: string,
  initialValue: MaybeRefOrGetter<T>,
  options?: UseStorageOptions<T> & WatchOptions,
): ManualResetRefReturn<T> {
  return useLocalStorageManualReset<T>(resolveProfileStorageKey(key, getBootProfileId()), initialValue, options)
}

export function getProfileLocalStorageItem(key: string, profileId: string = getBootProfileId()): string | null {
  return globalThis.localStorage?.getItem(resolveProfileStorageKey(key, profileId)) ?? null
}

export function setProfileLocalStorageItem(key: string, value: string, profileId: string = getBootProfileId()): void {
  globalThis.localStorage?.setItem(resolveProfileStorageKey(key, profileId), value)
}

export function removeProfileLocalStorageItem(key: string, profileId: string = getBootProfileId()): void {
  globalThis.localStorage?.removeItem(resolveProfileStorageKey(key, profileId))
}
