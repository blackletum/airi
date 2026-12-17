import { afterEach, describe, expect, it } from 'vitest'

import { createStorageForProfile } from '../../database/storage'
import { DEFAULT_PROFILE_ID, purgeProfileStorage, resolveProfileDbName, resolveProfileStorageKey } from './index'

function writeAndCloseIndexedDb(dbName: string, storeName: string, key: string, value: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(dbName, 1)
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(storeName))
        request.result.createObjectStore(storeName)
    }
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const db = request.result
      const tx = db.transaction(storeName, 'readwrite')
      tx.objectStore(storeName).put(value, key)
      tx.oncomplete = () => {
        db.close()
        resolve()
      }
      tx.onerror = () => {
        db.close()
        reject(tx.error)
      }
    }
  })
}

function readAndCloseIndexedDb<T>(dbName: string, storeName: string, key: string): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(dbName, 1)
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(storeName))
        request.result.createObjectStore(storeName)
    }
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const db = request.result
      const tx = db.transaction(storeName, 'readonly')
      const getReq = tx.objectStore(storeName).get(key)
      getReq.onsuccess = () => {
        const result = getReq.result as T | undefined
        db.close()
        resolve(result)
      }
      getReq.onerror = () => {
        db.close()
        reject(getReq.error)
      }
    }
  })
}

describe('profile IndexedDB storage isolation', () => {
  afterEach(async () => {
    const defaultStore = createStorageForProfile(DEFAULT_PROFILE_ID)
    await defaultStore.removeItem('local:profile-isolation-check')
    await defaultStore.removeItem('memory:profile-isolation-entry')
    await defaultStore.removeItem('trash:profile-isolation-item')
    await defaultStore.removeItem('device:profile-shared-model')
    await defaultStore.removeItem('chat-assets:profile-shared-blob')
  })

  it('isolates profile-scoped stores while sharing device and chat-assets across profiles', async () => {
    const secondProfileId = `test-isolated-${crypto.randomUUID().slice(0, 8)}`
    const defaultStore = createStorageForProfile(DEFAULT_PROFILE_ID)
    const secondStore = createStorageForProfile(secondProfileId)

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

    await secondStore.clear('local')
    await secondStore.clear('memory')
  })

  it('purges a closed secondary profile without deleting default or device stores', async () => {
    const purgedProfileId = `test-purge-${crypto.randomUUID().slice(0, 8)}`
    const defaultStore = createStorageForProfile(DEFAULT_PROFILE_ID)
    const secondaryMemoryDb = resolveProfileDbName('airi-memory', purgedProfileId)

    await defaultStore.setItemRaw('memory:profile-isolation-entry', { body: 'keep-me' })
    await defaultStore.setItemRaw('device:profile-shared-model', { bytes: 'keep-model' })
    await writeAndCloseIndexedDb(secondaryMemoryDb, 'entries', 'profile-isolation-entry', { body: 'delete-me' })
    localStorage.setItem(resolveProfileStorageKey('airi-cards', purgedProfileId), 'delete-cards')

    await purgeProfileStorage(purgedProfileId)

    expect(localStorage.getItem(resolveProfileStorageKey('airi-cards', purgedProfileId))).toBeNull()
    expect(await readAndCloseIndexedDb(secondaryMemoryDb, 'entries', 'profile-isolation-entry')).toBeUndefined()
    expect(await defaultStore.getItemRaw('memory:profile-isolation-entry')).toEqual({ body: 'keep-me' })
    expect(await defaultStore.getItemRaw('device:profile-shared-model')).toEqual({ bytes: 'keep-model' })
  })
})
