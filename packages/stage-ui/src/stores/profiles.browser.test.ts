import { createPinia, disposePinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { documentSyncRepo } from '../database/repos/document-sync.repo'
import {
  DEFAULT_PROFILE_ID,
  defaultProfileRegistry,
  purgeAllNonActiveProfiles,
  registerProfileReloadHandler,
} from '../libs/profiles'
import { inferenceServiceProvidersService } from '../services/inference-service-providers'
import { useAuthStore } from './auth'
import { useProfilesStore } from './profiles'
import { useProviderConfigStore } from './providers/config'

describe('useProfilesStore', () => {
  let pinia: ReturnType<typeof createPinia>

  beforeEach(async () => {
    localStorage.clear()
    await documentSyncRepo.removeStates('character-cards')
    await documentSyncRepo.removeStates('character-memories')
    registerProfileReloadHandler(null)
    // Signing in refreshes Flux credits in the background; keep that request off the network.
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({})))
    pinia = createPinia()
    setActivePinia(pinia)
  })

  afterEach(async () => {
    disposePinia(pinia)
    setActivePinia(undefined)
    registerProfileReloadHandler(null)
    await purgeAllNonActiveProfiles()
    await documentSyncRepo.removeStates('character-cards')
    await documentSyncRepo.removeStates('character-memories')
    localStorage.clear()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('binds default profile on first verified sign-in without reload and blocks sync on cross-account sign-in', async () => {
    const reloadSpy = vi.fn()
    registerProfileReloadHandler(reloadSpy)

    const profilesStore = useProfilesStore()
    const bound = await profilesStore.ensureAccountProfile('account-a', 'Alice')

    expect(bound).toBe(true)
    expect(reloadSpy).not.toHaveBeenCalled()
    expect(profilesStore.activeProfile.id).toBe(DEFAULT_PROFILE_ID)
    expect(profilesStore.activeProfile.boundAccountId).toBe('account-a')
    expect(profilesStore.canSyncAccount('account-a')).toBe(true)
    expect(profilesStore.canSyncAccount('account-b')).toBe(false)

    // Cross-account sign-in switches active profile and blocks sync in this window until reload.
    const allowedForB = await profilesStore.ensureAccountProfile('account-b', 'Bob')
    expect(allowedForB).toBe(false)
    expect(reloadSpy).toHaveBeenCalledTimes(1)
    expect(profilesStore.switching).toBe(true)
    expect(defaultProfileRegistry.getActive().boundAccountId).toBe('account-b')
    expect(defaultProfileRegistry.getActiveId()).not.toBe(DEFAULT_PROFILE_ID)
  })

  it('detects legacy pre-profile synced account before letting a new account adopt default data', async () => {
    const reloadSpy = vi.fn()
    registerProfileReloadHandler(reloadSpy)

    await documentSyncRepo.saveState('character-cards', 'account-a', { documents: {} })

    const profilesStore = useProfilesStore()
    const allowedForB = await profilesStore.ensureAccountProfile('account-b', 'Bob')

    expect(allowedForB).toBe(false)
    expect(reloadSpy).toHaveBeenCalledTimes(1)
    expect(defaultProfileRegistry.findById(DEFAULT_PROFILE_ID)?.boundAccountId).toBe('account-a')
    expect(defaultProfileRegistry.getActive().boundAccountId).toBe('account-b')
  })

  it('prevents provider sync from uploading account A keys when account B signs in on account A profile', async () => {
    const reloadSpy = vi.fn()
    registerProfileReloadHandler(reloadSpy)
    const listRemoteSpy = vi.spyOn(inferenceServiceProvidersService, 'listRemote').mockResolvedValue([])
    const upsertRemoteSpy = vi.spyOn(inferenceServiceProvidersService, 'upsertRemote')

    const profilesStore = useProfilesStore()
    await profilesStore.ensureAccountProfile('account-a', 'Alice')

    const authStore = useAuthStore()
    const providerConfigStore = useProviderConfigStore()
    providerConfigStore.ensureProvider('openai', 'openai', { apiKey: 'sk-alice-secret' })
    await providerConfigStore.updateProviderConfig('openai', { apiKey: 'sk-alice-secret' }, 'configured')

    // Simulate Account B signing in before the reload completes.
    authStore.$patch({
      user: { id: 'account-b', name: 'Bob', email: 'bob@example.com' } as never,
      session: { id: 'session-b', userId: 'account-b' } as never,
      token: 'test-token',
    })

    await providerConfigStore.syncProviders()
    await providerConfigStore.pushProviders()

    expect(listRemoteSpy).not.toHaveBeenCalled()
    expect(upsertRemoteSpy).not.toHaveBeenCalled()
  })
})
