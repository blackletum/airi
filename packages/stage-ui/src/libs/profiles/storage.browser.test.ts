import { afterEach, describe, expect, it } from 'vitest'

import { createStorageForProfile } from '../../database/storage'
import { DEFAULT_PROFILE_ID, purgeProfileStorage } from './index'

const TEST_PROFILE_ID = 'test-isolated-profile'

describe('profile IndexedDB storage isolation', () => {
  afterEach(async () => {
    const defaultStore = createStorageForProfile(DEFAULT_PROFILE_ID)
    await defaultStore.removeItem('local:profile-isolation-check')
    await defaultStore.removeItem('memory:profile-isolation-entry')
    await defaultStore.removeItem('trash:profile-isolation-item')
    await defaultStore.removeItem('device:profile-shared-model')
    await defaultStore.removeItem('chat-assets:profile-shared-blob')
    await purgeProfileStorage(TEST_PROFILE_ID)
  })

  it('isolates profile-scoped stores while sharing device and chat-assets across profiles', async () => {
    const defaultStore = createStorageForProfile(DEFAULT_PROFILE_ID)
    const secondStore = createStorageForProfile(TEST_PROFILE_ID)

    await defaultStore.setItemRaw('local:profile-isolation-check', { owner: 'default' })
    await defaultStore.setItemRaw('memory:profile-isolation-entry', { body: 'from-default' })
    await defaultStore.setItemRaw('trash:profile-isolation-item', { id: 'trash-default' })
    await defaultStore.setItemRaw('device:profile-shared-model', { bytes: 'live2d-binary' })
    await defaultStore.setItemRaw('chat-assets:profile-shared-blob', { sha256: 'abc123' })

    await secondStore.setItemRaw('local:profile-isolation-check', { owner: 'second' })
    await secondStore.setItemRaw('memory:profile-isolation-entry', { body: 'from-second' })

    expect(await defaultStore.getItemRaw('local:profile-isolation-check')).toEqual({ owner: 'default' })
    expect(await secondStore.getItemRaw('local:profile-isolation-check')).toEqual({ owner: 'second' })

    expect(await defaultStore.getItemRaw('memory:profile-isolation-entry')).toEqual({ body: 'from-default' })
    expect(await secondStore.getItemRaw('memory:profile-isolation-entry')).toEqual({ body: 'from-second' })

    expect(await secondStore.getItemRaw('trash:profile-isolation-item')).toBeNull()

    // Heavy assets stay shared across profiles on the same device.
    expect(await secondStore.getItemRaw('device:profile-shared-model')).toEqual({ bytes: 'live2d-binary' })
    expect(await secondStore.getItemRaw('chat-assets:profile-shared-blob')).toEqual({ sha256: 'abc123' })
  })

  it('purges a secondary profile without deleting default or device stores', async () => {
    const defaultStore = createStorageForProfile(DEFAULT_PROFILE_ID)
    const secondStore = createStorageForProfile(TEST_PROFILE_ID)

    await defaultStore.setItemRaw('memory:profile-isolation-entry', { body: 'keep-me' })
    await defaultStore.setItemRaw('device:profile-shared-model', { bytes: 'keep-model' })
    await secondStore.setItemRaw('memory:profile-isolation-entry', { body: 'delete-me' })

    await purgeProfileStorage(TEST_PROFILE_ID)

    const reopenedSecond = createStorageForProfile(TEST_PROFILE_ID)
    expect(await reopenedSecond.getItemRaw('memory:profile-isolation-entry')).toBeNull()
    expect(await defaultStore.getItemRaw('memory:profile-isolation-entry')).toEqual({ body: 'keep-me' })
    expect(await defaultStore.getItemRaw('device:profile-shared-model')).toEqual({ bytes: 'keep-model' })
  })
})
