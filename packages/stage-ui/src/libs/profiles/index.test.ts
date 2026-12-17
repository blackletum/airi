import { describe, expect, it } from 'vitest'

import {
  ACTIVE_PROFILE_STORAGE_KEY,
  DEFAULT_PROFILE_ID,
  getProfileDatabaseNames,
  PROFILE_REGISTRY_STORAGE_KEY,
  ProfileRegistry,
  profileStorageKeyPrefix,
  purgeAllNonActiveProfiles,
  purgeProfileStorage,
  resolveProfileDbName,
  resolveProfileStorageKey,
} from './index'

function createMemoryStorage(): Storage {
  const data = new Map<string, string>()
  return {
    get length() {
      return data.size
    },
    clear() {
      data.clear()
    },
    getItem(key: string) {
      return data.get(key) ?? null
    },
    key(index: number) {
      return [...data.keys()][index] ?? null
    },
    removeItem(key: string) {
      data.delete(key)
    },
    setItem(key: string, value: string) {
      data.set(key, value)
    },
  }
}

describe('profile storage key and database naming', () => {
  it('keeps legacy unprefixed names for the default profile', () => {
    expect(resolveProfileStorageKey('airi-cards', DEFAULT_PROFILE_ID)).toBe('airi-cards')
    expect(resolveProfileDbName('airi-memory', DEFAULT_PROFILE_ID)).toBe('airi-memory')
    expect(getProfileDatabaseNames(DEFAULT_PROFILE_ID)).toEqual([])
  })

  it('scopes keys and databases for additional profiles', () => {
    expect(resolveProfileStorageKey('airi-cards', 'p-alpha')).toBe('airi-profile:p-alpha:airi-cards')
    expect(profileStorageKeyPrefix('p-alpha')).toBe('airi-profile:p-alpha:')
    expect(resolveProfileDbName('airi-memory', 'p-alpha')).toBe('airi-memory--p-p-alpha')
    expect(getProfileDatabaseNames('p-alpha')).toEqual([
      'airi-local--p-p-alpha',
      'airi-sync-queue--p-p-alpha',
      'airi-memory--p-p-alpha',
      'airi-recipes--p-p-alpha',
      'airi-recipe-storage--p-p-alpha',
      'airi-sticker-library--p-p-alpha',
      'airi-trash--p-p-alpha',
    ])
  })
})

describe('profile registry', () => {
  it('starts with one unbound default profile when storage is empty or invalid', () => {
    const storage = createMemoryStorage()
    const registry = new ProfileRegistry({ storage, now: () => 1000 })

    expect(registry.getActiveId()).toBe(DEFAULT_PROFILE_ID)
    expect(registry.list()).toEqual([
      {
        id: DEFAULT_PROFILE_ID,
        name: 'Default',
        boundAccountId: null,
        createdAt: 1000,
        lastUsedAt: 1000,
      },
    ])

    storage.setItem(PROFILE_REGISTRY_STORAGE_KEY, '{not-json')
    expect(registry.getActiveId()).toBe(DEFAULT_PROFILE_ID)
    expect(registry.list()).toHaveLength(1)
  })

  it('binds an unbound default profile on first sign-in and matches on re-sign-in', () => {
    const storage = createMemoryStorage()
    let clock = 1000
    const registry = new ProfileRegistry({ storage, now: () => clock })

    const first = registry.reconcileAccount({
      bootProfileId: DEFAULT_PROFILE_ID,
      accountId: 'account-a',
      displayName: 'Alice',
    })
    expect(first.outcome).toBe('bound')
    expect(first.profile.id).toBe(DEFAULT_PROFILE_ID)
    expect(first.profile.boundAccountId).toBe('account-a')
    expect(first.profile.name).toBe('Alice')

    clock = 2000
    const second = registry.reconcileAccount({
      bootProfileId: DEFAULT_PROFILE_ID,
      accountId: 'account-a',
      displayName: 'Alice',
    })
    expect(second.outcome).toBe('matched')
    expect(second.profile.id).toBe(DEFAULT_PROFILE_ID)
    expect(second.profile.lastUsedAt).toBe(2000)
  })

  it('creates a separate profile for a second account and switches back without duplicates', () => {
    const storage = createMemoryStorage()
    let seq = 0
    const registry = new ProfileRegistry({
      storage,
      now: () => 1000,
      createId: () => `p-${++seq}`,
    })

    registry.reconcileAccount({
      bootProfileId: DEFAULT_PROFILE_ID,
      accountId: 'account-a',
      displayName: 'Alice',
    })

    const switchToB = registry.reconcileAccount({
      bootProfileId: DEFAULT_PROFILE_ID,
      accountId: 'account-b',
      displayName: 'Bob',
    })
    expect(switchToB.outcome).toBe('switched')
    if (switchToB.outcome !== 'switched')
      throw new Error('Expected switched outcome')
    expect(switchToB.created).toBe(true)
    expect(switchToB.profile.id).toBe('p-1')
    expect(switchToB.profile.boundAccountId).toBe('account-b')
    expect(registry.getActiveId()).toBe('p-1')

    const switchBackToA = registry.reconcileAccount({
      bootProfileId: 'p-1',
      accountId: 'account-a',
      displayName: 'Alice',
    })
    expect(switchBackToA.outcome).toBe('switched')
    if (switchBackToA.outcome !== 'switched')
      throw new Error('Expected switched outcome')
    expect(switchBackToA.created).toBe(false)
    expect(switchBackToA.profile.id).toBe(DEFAULT_PROFILE_ID)
    expect(registry.getActiveId()).toBe(DEFAULT_PROFILE_ID)
    expect(registry.list()).toHaveLength(2)
  })

  it('enforces at most one profile per account when signing in from an unbound profile', () => {
    const storage = createMemoryStorage()
    let seq = 0
    const registry = new ProfileRegistry({
      storage,
      now: () => 1000,
      createId: () => `p-${++seq}`,
    })

    registry.reconcileAccount({
      bootProfileId: DEFAULT_PROFILE_ID,
      accountId: 'account-a',
      displayName: 'Alice',
    })
    const localProfile = registry.create({ name: 'Offline' })
    registry.setActive(localProfile.id)

    const result = registry.reconcileAccount({
      bootProfileId: localProfile.id,
      accountId: 'account-a',
      displayName: 'Alice',
    })
    expect(result.outcome).toBe('switched')
    expect(result.profile.id).toBe(DEFAULT_PROFILE_ID)
    expect(registry.list().filter(profile => profile.boundAccountId === 'account-a')).toHaveLength(1)
  })

  it('attributes an upgraded default profile to its legacy synced account before switching', () => {
    const storage = createMemoryStorage()
    let seq = 0
    const registry = new ProfileRegistry({
      storage,
      now: () => 1000,
      createId: () => `p-${++seq}`,
    })

    const result = registry.reconcileAccount({
      bootProfileId: DEFAULT_PROFILE_ID,
      accountId: 'account-b',
      displayName: 'Bob',
      legacyOwnerAccountId: 'account-a',
    })

    expect(result.outcome).toBe('switched')
    expect(result.profile.id).toBe('p-1')
    expect(result.profile.boundAccountId).toBe('account-b')
    expect(registry.findById(DEFAULT_PROFILE_ID)?.boundAccountId).toBe('account-a')
  })

  it('follows a profile switch already written by another window', () => {
    const storage = createMemoryStorage()
    const registry = new ProfileRegistry({
      storage,
      now: () => 1000,
      createId: () => 'p-remote',
    })

    registry.reconcileAccount({ bootProfileId: DEFAULT_PROFILE_ID, accountId: 'account-a' })
    registry.reconcileAccount({ bootProfileId: DEFAULT_PROFILE_ID, accountId: 'account-b' })

    // Second window still booted on `default` reconciles the same account-b.
    const secondWindow = registry.reconcileAccount({
      bootProfileId: DEFAULT_PROFILE_ID,
      accountId: 'account-b',
    })
    expect(secondWindow.outcome).toBe('switched')
    if (secondWindow.outcome !== 'switched')
      throw new Error('Expected switched outcome')
    expect(secondWindow.created).toBe(false)
    expect(secondWindow.profile.id).toBe('p-remote')
    expect(registry.list()).toHaveLength(2)
  })

  it('refuses to remove the active profile and removes non-active profiles', () => {
    const storage = createMemoryStorage()
    const registry = new ProfileRegistry({ storage, now: () => 1000, createId: () => 'p-extra' })
    const extra = registry.create({ name: 'Extra' })

    expect(registry.remove(DEFAULT_PROFILE_ID)).toBe(false)
    expect(registry.remove(extra.id)).toBe(true)
    expect(registry.findById(extra.id)).toBeUndefined()
  })

  it('purges only prefixed localStorage keys for a non-default profile', async () => {
    const storage = createMemoryStorage()
    storage.setItem('airi-cards', 'default-cards')
    storage.setItem('settings/audio/input', 'mic-1')
    storage.setItem('airi-profile:p-extra:airi-cards', 'extra-cards')
    storage.setItem('airi-profile:p-extra:settings/providers/configured', 'extra-keys')
    storage.setItem('airi-profile:p-keep:airi-cards', 'keep-cards')

    await purgeProfileStorage('p-extra', storage)

    expect(storage.getItem('airi-cards')).toBe('default-cards')
    expect(storage.getItem('settings/audio/input')).toBe('mic-1')
    expect(storage.getItem('airi-profile:p-keep:airi-cards')).toBe('keep-cards')
    expect(storage.getItem('airi-profile:p-extra:airi-cards')).toBeNull()
    expect(storage.getItem('airi-profile:p-extra:settings/providers/configured')).toBeNull()
  })

  it('purges all non-active profiles and resets the registry on full data wipe', async () => {
    const storage = createMemoryStorage()
    const registry = new ProfileRegistry({ storage, now: () => 1000, createId: () => 'p-other' })
    registry.reconcileAccount({ bootProfileId: DEFAULT_PROFILE_ID, accountId: 'account-a' })
    const other = registry.create({ name: 'Other', boundAccountId: 'account-b' })
    storage.setItem(`airi-profile:${other.id}:airi-cards`, 'other-cards')

    await purgeAllNonActiveProfiles(registry, storage)

    expect(storage.getItem(`airi-profile:${other.id}:airi-cards`)).toBeNull()
    expect(storage.getItem(ACTIVE_PROFILE_STORAGE_KEY)).toBe(DEFAULT_PROFILE_ID)
    expect(registry.list()).toHaveLength(1)
    expect(registry.getActive().boundAccountId).toBeNull()
  })
})
