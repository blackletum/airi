import { nanoid } from 'nanoid'
import { array, nonEmpty, nullable, number, object, pipe, safeParse, string } from 'valibot'

/** Stable identifier of the initial profile that keeps legacy unprefixed storage layout. */
export const DEFAULT_PROFILE_ID = 'default'
export const DEFAULT_PROFILE_NAME = 'Default'

export const PROFILE_REGISTRY_STORAGE_KEY = 'airi/profiles/registry'
export const ACTIVE_PROFILE_STORAGE_KEY = 'airi/profiles/active-id'

const PROFILE_KEY_PREFIX_BASE = 'airi-profile:'

/**
 * Profile-scoped IndexedDB base names.
 * Device-level stores (`localforage`, `airi-chat-assets`) stay outside this list so heavy assets stay shared.
 */
export const PROFILE_DATABASE_BASE_NAMES = [
  'airi-local',
  'airi-sync-queue',
  'airi-memory',
  'airi-recipes',
  'airi-recipe-storage',
  'airi-sticker-library',
  'airi-trash',
] as const

const localProfileSchema = object({
  id: pipe(string(), nonEmpty()),
  name: pipe(string(), nonEmpty()),
  boundAccountId: nullable(pipe(string(), nonEmpty())),
  createdAt: number(),
  lastUsedAt: number(),
})

const localProfileListSchema = array(localProfileSchema)

/**
 * One client-local profile.
 * A profile exists only on the device. The server knows only accounts (`boundAccountId`).
 */
export interface LocalProfile {
  /** Stable identifier. `'default'` owns the legacy unprefixed keys and IndexedDB databases. */
  id: string
  /** Display label shown when the user manages multiple profiles. */
  name: string
  /** Cloud account bound to this profile, or `null` for an offline local profile. */
  boundAccountId: string | null
  createdAt: number
  lastUsedAt: number
}

export type ProfileReconcileResult
  = | { outcome: 'matched', profile: LocalProfile }
    | { outcome: 'bound', profile: LocalProfile }
    | { outcome: 'switched', profile: LocalProfile, created: boolean }

export interface ProfileRegistryOptions {
  storage?: Storage | null
  now?: () => number
  createId?: () => string
}

export interface ReconcileAccountOptions {
  /** Profile ID that this window mounted at boot. */
  bootProfileId: string
  /** Verified cloud account ID that is now signed in. */
  accountId: string
  /** Optional label used when creating a new profile or naming an unbound default profile. */
  displayName?: string
  /**
   * Optional account ID detected from pre-profile sync state on an upgraded device.
   * When present and different from `accountId`, `default` is attributed to this account before switching.
   */
  legacyOwnerAccountId?: string | null
}

/**
 * Resolves the `localStorage` key for a profile.
 * The `default` profile keeps the original key so existing devices upgrade without migrating keys.
 *
 * @example
 * resolveProfileStorageKey('airi-cards', 'default')
 * // => 'airi-cards'
 * resolveProfileStorageKey('airi-cards', 'p1')
 * // => 'airi-profile:p1:airi-cards'
 */
export function resolveProfileStorageKey(key: string, profileId: string = getBootProfileId()): string {
  if (profileId === DEFAULT_PROFILE_ID)
    return key
  return `${PROFILE_KEY_PREFIX_BASE}${profileId}:${key}`
}

/** Prefix owned by a non-default profile in `localStorage`. */
export function profileStorageKeyPrefix(profileId: string): string {
  return `${PROFILE_KEY_PREFIX_BASE}${profileId}:`
}

/**
 * Resolves the IndexedDB database name for a profile.
 * The `default` profile keeps the original database name so existing devices upgrade in place.
 *
 * @example
 * resolveProfileDbName('airi-memory', 'default')
 * // => 'airi-memory'
 * resolveProfileDbName('airi-memory', 'p1')
 * // => 'airi-memory--p-p1'
 */
export function resolveProfileDbName(baseName: string, profileId: string = getBootProfileId()): string {
  if (profileId === DEFAULT_PROFILE_ID)
    return baseName
  return `${baseName}--p-${profileId}`
}

/** Lists every IndexedDB database name owned exclusively by a non-default profile. */
export function getProfileDatabaseNames(profileId: string): string[] {
  if (profileId === DEFAULT_PROFILE_ID)
    return []
  return PROFILE_DATABASE_BASE_NAMES.map(baseName => resolveProfileDbName(baseName, profileId))
}

function defaultStorage(): Storage | null {
  try {
    return typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : null
  }
  catch {
    return null
  }
}

function normalizeProfileName(name: string | undefined, fallback: string): string {
  const trimmed = name?.trim()
  return trimmed && trimmed.length > 0 ? trimmed : fallback
}

/**
 * Persisted device-level registry of local profiles and the active profile pointer.
 *
 * Invariants:
 * - At least one profile exists. A missing or unreadable registry falls back to one unbound `default` profile.
 * - At most one profile on the device binds to any given `boundAccountId`.
 * - Switching profiles updates only the active pointer; each profile keeps its own isolated storage.
 */
export class ProfileRegistry {
  private readonly getStorage: () => Storage | null
  private readonly now: () => number
  private readonly createId: () => string
  private memoryProfiles: LocalProfile[] | null = null
  private memoryActiveId: string | null = null

  constructor(options: ProfileRegistryOptions = {}) {
    this.getStorage = options.storage !== undefined ? () => options.storage ?? null : defaultStorage
    this.now = options.now ?? (() => Date.now())
    this.createId = options.createId ?? (() => nanoid(10))
  }

  private createDefaultProfile(): LocalProfile {
    const timestamp = this.now()
    return {
      id: DEFAULT_PROFILE_ID,
      name: DEFAULT_PROFILE_NAME,
      boundAccountId: null,
      createdAt: timestamp,
      lastUsedAt: timestamp,
    }
  }

  private readProfiles(): LocalProfile[] {
    const store = this.getStorage()
    if (!store)
      return this.memoryProfiles ? [...this.memoryProfiles] : [this.createDefaultProfile()]

    const raw = store.getItem(PROFILE_REGISTRY_STORAGE_KEY)
    if (!raw)
      return [this.createDefaultProfile()]

    try {
      const parsed = safeParse(localProfileListSchema, JSON.parse(raw))
      if (!parsed.success || parsed.output.length === 0)
        return [this.createDefaultProfile()]

      // Enforce unique profile IDs and at most one profile per boundAccountId on read.
      const seenIds = new Set<string>()
      const seenAccounts = new Set<string>()
      const normalized: LocalProfile[] = []
      for (const entry of parsed.output) {
        if (seenIds.has(entry.id))
          continue
        seenIds.add(entry.id)
        const boundAccountId = entry.boundAccountId && !seenAccounts.has(entry.boundAccountId)
          ? entry.boundAccountId
          : null
        if (boundAccountId)
          seenAccounts.add(boundAccountId)
        normalized.push({ ...entry, boundAccountId })
      }
      return normalized.length > 0 ? normalized : [this.createDefaultProfile()]
    }
    catch {
      return [this.createDefaultProfile()]
    }
  }

  private writeProfiles(profiles: LocalProfile[]): void {
    const store = this.getStorage()
    if (!store) {
      this.memoryProfiles = [...profiles]
      return
    }
    store.setItem(PROFILE_REGISTRY_STORAGE_KEY, JSON.stringify(profiles))
  }

  private writeActiveId(profileId: string): void {
    const store = this.getStorage()
    if (!store) {
      this.memoryActiveId = profileId
      return
    }
    store.setItem(ACTIVE_PROFILE_STORAGE_KEY, profileId)
  }

  list(): LocalProfile[] {
    return this.readProfiles()
  }

  getActiveId(): string {
    const profiles = this.readProfiles()
    const store = this.getStorage()
    const stored = store ? store.getItem(ACTIVE_PROFILE_STORAGE_KEY) : this.memoryActiveId
    if (stored && profiles.some(profile => profile.id === stored))
      return stored
    return profiles[0].id
  }

  getActive(): LocalProfile {
    const profiles = this.readProfiles()
    const activeId = this.getActiveId()
    return profiles.find(profile => profile.id === activeId) ?? profiles[0]
  }

  findById(profileId: string): LocalProfile | undefined {
    return this.readProfiles().find(profile => profile.id === profileId)
  }

  findByAccountId(accountId: string): LocalProfile | undefined {
    return this.readProfiles().find(profile => profile.boundAccountId === accountId)
  }

  create(options: { name?: string, boundAccountId?: string | null } = {}): LocalProfile {
    const profiles = this.readProfiles()
    const boundAccountId = options.boundAccountId?.trim() || null
    if (boundAccountId) {
      const existing = profiles.find(profile => profile.boundAccountId === boundAccountId)
      if (existing)
        return existing
    }

    const timestamp = this.now()
    const created: LocalProfile = {
      id: this.createId(),
      name: normalizeProfileName(options.name, `Profile ${profiles.length + 1}`),
      boundAccountId,
      createdAt: timestamp,
      lastUsedAt: timestamp,
    }
    this.writeProfiles([...profiles, created])
    return created
  }

  rename(profileId: string, name: string): LocalProfile | undefined {
    const trimmed = name.trim()
    if (!trimmed)
      return undefined

    const profiles = this.readProfiles()
    const index = profiles.findIndex(profile => profile.id === profileId)
    if (index < 0)
      return undefined

    const updated: LocalProfile = { ...profiles[index], name: trimmed }
    const next = [...profiles]
    next[index] = updated
    this.writeProfiles(next)
    return updated
  }

  setActive(profileId: string): LocalProfile | undefined {
    const profiles = this.readProfiles()
    const index = profiles.findIndex(profile => profile.id === profileId)
    if (index < 0)
      return undefined

    const updated: LocalProfile = { ...profiles[index], lastUsedAt: this.now() }
    const next = [...profiles]
    next[index] = updated
    this.writeProfiles(next)
    this.writeActiveId(profileId)
    return updated
  }

  /**
   * Removes a non-active profile from the registry.
   * Refuses to remove the currently active profile or the last remaining profile.
   */
  remove(profileId: string): boolean {
    const profiles = this.readProfiles()
    const activeId = this.getActiveId()
    if (profileId === activeId || profiles.length <= 1)
      return false

    const next = profiles.filter(profile => profile.id !== profileId)
    if (next.length === profiles.length)
      return false

    this.writeProfiles(next)
    return true
  }

  /**
   * Aligns the persisted profile registry with a verified signed-in account.
   *
   * State transitions:
   * - If another window already switched away from `bootProfileId`, follow or switch to `accountId`'s profile.
   * - If the booted profile already owns `accountId`, stay in place (`matched`).
   * - If the booted profile is unbound and `legacyOwnerAccountId` belongs to another account, attribute `default`
   *   to that prior account so pre-profile data does not upload into `accountId`, then switch.
   * - If the booted profile is unbound and no other profile owns `accountId`, bind in place (`bound`).
   * - Otherwise switch to the existing profile for `accountId`, or create one (`switched`).
   */
  reconcileAccount(options: ReconcileAccountOptions): ProfileReconcileResult {
    const { bootProfileId, accountId, displayName, legacyOwnerAccountId } = options
    const profiles = this.readProfiles()
    const timestamp = this.now()
    const storedActiveId = this.getActiveId()

    const switchToAccountProfile = (currentProfiles: LocalProfile[]): ProfileReconcileResult => {
      const existingIndex = currentProfiles.findIndex(profile => profile.boundAccountId === accountId)
      if (existingIndex >= 0) {
        const target: LocalProfile = {
          ...currentProfiles[existingIndex],
          lastUsedAt: timestamp,
        }
        const next = [...currentProfiles]
        next[existingIndex] = target
        this.writeProfiles(next)
        this.writeActiveId(target.id)
        return { outcome: 'switched', profile: target, created: false }
      }

      const created: LocalProfile = {
        id: this.createId(),
        name: normalizeProfileName(displayName, `Profile ${currentProfiles.length + 1}`),
        boundAccountId: accountId,
        createdAt: timestamp,
        lastUsedAt: timestamp,
      }
      this.writeProfiles([...currentProfiles, created])
      this.writeActiveId(created.id)
      return { outcome: 'switched', profile: created, created: true }
    }

    if (storedActiveId !== bootProfileId) {
      const storedActive = profiles.find(profile => profile.id === storedActiveId)
      if (storedActive?.boundAccountId === accountId)
        return { outcome: 'switched', profile: storedActive, created: false }
      return switchToAccountProfile(profiles)
    }

    const activeIndex = profiles.findIndex(profile => profile.id === bootProfileId)
    const active = activeIndex >= 0 ? profiles[activeIndex] : profiles[0]
    const resolvedIndex = activeIndex >= 0 ? activeIndex : 0

    if (active.boundAccountId === accountId) {
      const updated: LocalProfile = { ...active, lastUsedAt: timestamp }
      const next = [...profiles]
      next[resolvedIndex] = updated
      this.writeProfiles(next)
      this.writeActiveId(updated.id)
      return { outcome: 'matched', profile: updated }
    }

    if (active.boundAccountId === null) {
      if (active.id === DEFAULT_PROFILE_ID && legacyOwnerAccountId && legacyOwnerAccountId !== accountId) {
        const next = [...profiles]
        const alreadyOwned = next.some(profile => profile.boundAccountId === legacyOwnerAccountId)
        if (!alreadyOwned)
          next[resolvedIndex] = { ...active, boundAccountId: legacyOwnerAccountId }
        return switchToAccountProfile(next)
      }

      const existingForAccount = profiles.find(profile => profile.boundAccountId === accountId)
      if (existingForAccount)
        return switchToAccountProfile(profiles)

      const bound: LocalProfile = {
        ...active,
        name: active.name === DEFAULT_PROFILE_NAME ? normalizeProfileName(displayName, DEFAULT_PROFILE_NAME) : active.name,
        boundAccountId: accountId,
        lastUsedAt: timestamp,
      }
      const next = [...profiles]
      next[resolvedIndex] = bound
      this.writeProfiles(next)
      this.writeActiveId(bound.id)
      return { outcome: 'bound', profile: bound }
    }

    return switchToAccountProfile(profiles)
  }

  /** Resets the registry back to a single fresh unbound `default` profile. */
  resetAll(): LocalProfile {
    const fresh = this.createDefaultProfile()
    this.writeProfiles([fresh])
    this.writeActiveId(DEFAULT_PROFILE_ID)
    return fresh
  }
}

export const defaultProfileRegistry = new ProfileRegistry()

/**
 * Active profile ID captured once when this window boots.
 * IndexedDB mounts and `useProfileLocalStorage` bind to this ID for the window's lifetime.
 * Switching profiles reloads all windows so every store boots cleanly on the new profile.
 */
const bootProfileId = defaultProfileRegistry.getActiveId()

export function getBootProfileId(): string {
  return bootProfileId
}

/** True when another window or a profile switch changed the active profile on disk after this window booted. */
export function isActiveProfileStale(registry: ProfileRegistry = defaultProfileRegistry): boolean {
  return registry.getActiveId() !== bootProfileId
}

export type ProfileReloadHandler = () => void | Promise<void>

let reloadHandler: ProfileReloadHandler | null = null

/**
 * Registers the platform handler that reloads the app after a profile switch.
 * Web and mobile reload the current window; Electron reloads every open BrowserWindow via main-process IPC.
 */
export function registerProfileReloadHandler(handler: ProfileReloadHandler | null): void {
  reloadHandler = handler
}

export async function triggerProfileReload(): Promise<void> {
  await reloadHandler?.()
}

function deleteIndexedDatabase(dbName: string): Promise<void> {
  if (typeof globalThis.indexedDB === 'undefined')
    return Promise.resolve()

  return new Promise((resolve) => {
    try {
      const request = globalThis.indexedDB.deleteDatabase(dbName)
      request.onsuccess = () => resolve()
      request.onerror = () => resolve()
      request.onblocked = () => resolve()
    }
    catch {
      resolve()
    }
  })
}

/** Deletes all `localStorage` keys and IndexedDB databases owned by a non-default profile. */
export async function purgeProfileStorage(profileId: string, storage: Storage | null = defaultStorage()): Promise<void> {
  if (profileId === DEFAULT_PROFILE_ID)
    return

  if (storage) {
    const prefix = profileStorageKeyPrefix(profileId)
    const keysToRemove: string[] = []
    for (let index = 0; index < storage.length; index++) {
      const key = storage.key(index)
      if (key?.startsWith(prefix))
        keysToRemove.push(key)
    }
    for (const key of keysToRemove)
      storage.removeItem(key)
  }

  await Promise.all(getProfileDatabaseNames(profileId).map(deleteIndexedDatabase))
}

/** Removes storage for every non-active profile on the device and resets the registry to an unbound `default` profile. */
export async function purgeAllNonActiveProfiles(
  registry: ProfileRegistry = defaultProfileRegistry,
  storage: Storage | null = defaultStorage(),
): Promise<void> {
  const activeId = registry.getActiveId()
  const nonActive = registry.list().filter(profile => profile.id !== activeId)
  await Promise.all(nonActive.map(profile => purgeProfileStorage(profile.id, storage)))
  registry.resetAll()
}
