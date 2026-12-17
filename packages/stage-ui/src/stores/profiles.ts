import type { LocalProfile } from '../libs/profiles'

import { defineStore, getActivePinia } from 'pinia'
import { computed, onScopeDispose, ref, watch } from 'vue'

import { documentSyncRepo } from '../database/repos/document-sync.repo'
import {
  ACTIVE_PROFILE_STORAGE_KEY,
  DEFAULT_PROFILE_ID,
  defaultProfileRegistry,
  getBootProfileId,
  isActiveProfileStale,
  PROFILE_REGISTRY_STORAGE_KEY,
  purgeAllNonActiveProfiles,
  purgeProfileStorage,
  triggerProfileReload,
} from '../libs/profiles'
import { useAuthStore } from './auth'

/** Web Lock name serializing profile binding and switching across open windows. */
const PROFILE_RECONCILE_LOCK = 'airi:profile-reconcile'

/** Sync feature names inspected on an upgraded device that had no profile registry yet. */
const LEGACY_SYNC_FEATURES = ['character-cards', 'character-memories'] as const

const localLocks = new Map<string, Promise<unknown>>()

function withProfileReconcileLock<T>(run: () => Promise<T>): Promise<T> {
  if (globalThis.navigator?.locks)
    return globalThis.navigator.locks.request(PROFILE_RECONCILE_LOCK, run)

  const previous = localLocks.get(PROFILE_RECONCILE_LOCK) ?? Promise.resolve()
  const next = previous.catch(() => {}).then(run)
  localLocks.set(PROFILE_RECONCILE_LOCK, next)
  return next.finally(() => {
    if (localLocks.get(PROFILE_RECONCILE_LOCK) === next)
      localLocks.delete(PROFILE_RECONCILE_LOCK)
  })
}

// NOTICE:
// Devices upgraded from releases before local profiles have no persisted profile registry,
// so the `default` profile starts unbound even if Account A previously synced on this device.
// Inspect persisted `document-sync` account lists once before attributing `default` to an incoming account.
// Source: docs/ai/adr/2026-12-17-local-profiles.md, section "Zero-loss legacy layout and upgrade guard".
// Removal condition: two stable releases after local profiles ship.
async function detectLegacySyncedAccount(incomingAccountId: string): Promise<string | null> {
  try {
    const lists = await Promise.all(LEGACY_SYNC_FEATURES.map(feature => documentSyncRepo.listSyncedAccounts(feature)))
    const accounts = lists.flat()
    if (accounts.length === 0 || accounts.includes(incomingAccountId))
      return null
    return accounts.at(-1) ?? null
  }
  catch {
    return null
  }
}

/**
 * Manages client-local profiles and enforces the hard invariant that cloud sync runs only
 * when the active profile owns the verified signed-in account.
 */
export const useProfilesStore = defineStore('profiles', () => {
  const pinia = getActivePinia()
  const authStore = useAuthStore(pinia)
  const bootProfileId = getBootProfileId()

  const profiles = ref<LocalProfile[]>(defaultProfileRegistry.list())
  const switching = ref(false)
  let reloadRequested = false

  function refresh(): LocalProfile[] {
    const next = defaultProfileRegistry.list()
    profiles.value = next
    return next
  }

  const activeProfileId = computed(() => bootProfileId)
  const activeProfile = computed<LocalProfile>(() => {
    return profiles.value.find(profile => profile.id === bootProfileId)
      ?? defaultProfileRegistry.findById(bootProfileId)
      ?? defaultProfileRegistry.getActive()
  })

  async function requestReloadOnce(): Promise<void> {
    switching.value = true
    if (reloadRequested)
      return
    reloadRequested = true
    try {
      await triggerProfileReload()
    }
    finally {
      // Allow a retry if the registered reload handler did not unload this window (for example in tests).
      reloadRequested = false
    }
  }

  // Follow profile switches initiated by another window or tab on the same origin.
  if (typeof window !== 'undefined') {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== PROFILE_REGISTRY_STORAGE_KEY && event.key !== ACTIVE_PROFILE_STORAGE_KEY)
        return
      refresh()
      if (isActiveProfileStale())
        void requestReloadOnce()
    }
    window.addEventListener('storage', onStorage)
    onScopeDispose(() => {
      window.removeEventListener('storage', onStorage)
    })
  }

  /**
   * Synchronous gate for reactive sync checks and schedulers.
   * Returns `false` if this window is stale, switching, or bound to a different account.
   * An unbound profile returns `true` so `ensureAccountProfile` can run legacy attribution and bind it.
   */
  function canSyncAccount(accountId: string | null | undefined): boolean {
    if (!accountId || accountId === 'local')
      return false
    if (switching.value || isActiveProfileStale())
      return false

    const liveActive = defaultProfileRegistry.findById(bootProfileId)
    if (!liveActive)
      return false
    return liveActive.boundAccountId === accountId || liveActive.boundAccountId === null
  }

  /**
   * Serializes account-to-profile reconciliation before any sync request fires.
   * Resolves `true` only when the booted profile is bound to `accountId` and safe to sync.
   * Resolves `false` when the app switched to another profile and requested a reload.
   */
  async function ensureAccountProfile(accountId: string | null | undefined, displayName?: string): Promise<boolean> {
    if (!accountId || accountId === 'local')
      return false

    return await withProfileReconcileLock(async () => {
      const stale = isActiveProfileStale()
      const currentActive = defaultProfileRegistry.findById(bootProfileId)

      if (!stale && currentActive?.boundAccountId === accountId) {
        refresh()
        return true
      }

      const legacyOwnerAccountId = (!stale && currentActive?.id === DEFAULT_PROFILE_ID && currentActive.boundAccountId === null)
        ? await detectLegacySyncedAccount(accountId)
        : null

      const result = defaultProfileRegistry.reconcileAccount({
        bootProfileId,
        accountId,
        displayName,
        legacyOwnerAccountId,
      })
      refresh()

      if (result.outcome === 'switched') {
        await requestReloadOnce()
        return false
      }

      return true
    })
  }

  async function reconcileSignedInAccount(): Promise<boolean> {
    if (!authStore.isAuthenticated || !authStore.isSessionVerified || authStore.userId === 'local')
      return false

    const displayName = authStore.user?.name || authStore.user?.email
    return await ensureAccountProfile(authStore.userId, displayName)
  }

  async function switchProfile(profileId: string): Promise<boolean> {
    if (profileId === bootProfileId && !isActiveProfileStale())
      return false

    const target = defaultProfileRegistry.setActive(profileId)
    if (!target)
      return false

    refresh()
    await requestReloadOnce()
    return true
  }

  function createProfile(name?: string): LocalProfile {
    const created = defaultProfileRegistry.create({ name, boundAccountId: null })
    refresh()
    return created
  }

  function renameProfile(profileId: string, name: string): LocalProfile | undefined {
    const updated = defaultProfileRegistry.rename(profileId, name)
    if (updated)
      refresh()
    return updated
  }

  async function deleteProfile(profileId: string): Promise<boolean> {
    if (!defaultProfileRegistry.remove(profileId))
      return false

    await purgeProfileStorage(profileId)
    refresh()
    return true
  }

  async function resetAllProfiles(): Promise<void> {
    await purgeAllNonActiveProfiles(defaultProfileRegistry)
    switching.value = false
    refresh()
  }

  watch(
    () => [authStore.isAuthenticated, authStore.isSessionVerified, authStore.userId] as const,
    ([authenticated, verified, userId]) => {
      if (!authenticated || !verified || userId === 'local')
        return
      void reconcileSignedInAccount()
    },
  )

  return {
    profiles,
    activeProfileId,
    activeProfile,
    switching,

    refresh,
    canSyncAccount,
    ensureAccountProfile,
    reconcileSignedInAccount,
    switchProfile,
    createProfile,
    renameProfile,
    deleteProfile,
    resetAllProfiles,
  }
})
