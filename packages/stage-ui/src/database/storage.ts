import type { Storage } from 'unstorage'

import indexedDbDriver from 'unstorage/drivers/indexedb'
import memoryDriver from 'unstorage/drivers/memory'

import { createStorage } from 'unstorage'

import { DEFAULT_PROFILE_ID, getBootProfileId, resolveProfileDbName } from '../libs/profiles'

/**
 * Creates the unstorage instance for one local profile.
 *
 * Device-level stores (`device`, `chat-assets`) stay shared across every profile on the device so
 * heavy binary assets (Live2D/VRM/K2D models, backgrounds, motions, and content-addressed chat media)
 * are stored once.
 *
 * Profile-scoped stores (`local`, `outbox`, `memory`, `recipes`, `recipe-storage`, `stickers`, `trash`)
 * keep legacy unprefixed names for `default`, and use dedicated IndexedDB databases for additional profiles.
 */
export function createStorageForProfile(profileId: string): Storage {
  const instance = createStorage({
    driver: memoryDriver(),
  })

  if (profileId === DEFAULT_PROFILE_ID) {
    instance.mount('local', indexedDbDriver({ base: 'airi-local' }))
    instance.mount('outbox', indexedDbDriver({ base: 'airi-sync-queue' }))
  }
  else {
    instance.mount('local', indexedDbDriver({ dbName: resolveProfileDbName('airi-local', profileId), storeName: 'records' }))
    instance.mount('outbox', indexedDbDriver({ dbName: resolveProfileDbName('airi-sync-queue', profileId), storeName: 'records' }))
  }

  // The `device`, `chat-assets`, `memory`, and `recipes` stores are the ones that localforage created. Their names are permanent, because user files live in them.
  // Read and write raw values, because the records hold `Blob` and `File` objects.

  // Do not call `clear()` on `device` or the root storage. `device` holds every imported model, background, and motion.
  // Do not list keys of `local` or `outbox`. The driver returns them with the `base` prefix, so they do not resolve.

  /** Imported display models, backgrounds, and their pending uploads. Shared across profiles on this device. */
  instance.mount('device', indexedDbDriver({ dbName: 'localforage', storeName: 'keyvaluepairs' }))
  /** Media of chat messages, keyed by content hash. Shared across profiles with per-session owner ref-counting. */
  instance.mount('chat-assets', indexedDbDriver({ dbName: 'airi-chat-assets', storeName: 'assets' }))
  /** Long-term memory, one record for each entry, keyed by the entry ID. */
  instance.mount('memory', indexedDbDriver({ dbName: resolveProfileDbName('airi-memory', profileId), storeName: 'entries' }))
  /** Recipes, one record for each recipe, keyed by the recipe ID. */
  instance.mount('recipes', indexedDbDriver({ dbName: resolveProfileDbName('airi-recipes', profileId), storeName: 'recipes' }))
  /** What the cards of a recipe keep beyond one part, for a recipe whose code asks for it. */
  instance.mount('recipe-storage', indexedDbDriver({ dbName: resolveProfileDbName('airi-recipe-storage', profileId), storeName: 'records' }))
  /** The sticker library. Entries and images have their own key prefixes. */
  instance.mount('stickers', indexedDbDriver({ dbName: resolveProfileDbName('airi-sticker-library', profileId), storeName: 'records' }))
  /** Recently deleted items of this profile, keyed by `<kind>/<item id>`. */
  instance.mount('trash', indexedDbDriver({ dbName: resolveProfileDbName('airi-trash', profileId), storeName: 'items' }))

  return instance
}

export const storage = createStorageForProfile(getBootProfileId())

/**
 * Reads the raw value of each key that starts with `prefix`.
 *
 * Use it to list records whose IDs share a prefix in one store.
 * `getKeys(base)` cannot do this, because unstorage adds `:` to the end of the base.
 */
export async function listRawItems<T>(store: Storage, prefix: string) {
  const keys = (await store.getKeys()).filter(key => key.startsWith(prefix))
  const items = await Promise.all(keys.map(async key => ({ key, value: await store.getItemRaw<T>(key) })))
  return items.flatMap(({ key, value }) => value == null ? [] : [[key, value] as const])
}
