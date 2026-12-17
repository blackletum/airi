# Local profiles for client data isolation

Status: accepted

## Context

A device runs AIRI with or without a signed-in account. Almost half of active desktop users never sign in. They store character cards, chats, memories, and third-party provider keys on the device.

Earlier local storage had two conflicting ownership models:

- Chat sessions kept one index for each `userId`, with `'local'` when signed out.
- Character cards, memories, recipes, stickers, trash, and provider configs lived in one shared store on the device.

When Account A signed out and Account B signed in on the same device, the sync loop compared Account B's empty sync baseline against Account A's local data. As a result, Account A's character cards, memories, and third-party API keys uploaded to Account B's cloud account.

## Decision

Client data belongs to a local **profile**, similar to browser profiles.

### 1. The cloud stays unaware of profiles

- A profile exists only on the client device. The server knows only accounts (`userId`).
- Each device starts with one `default` profile. Most single-user devices never create a second profile and never see profile controls.
- A profile binds to zero or one cloud account (`boundAccountId`).
- At most one profile on a device binds to the same account.

### 2. Lifecycle of binding and switching

- An unbound profile stays local and offline. Sync does not run.
- When an account signs in on an unbound profile, that profile binds to the account if no other profile on the device owns that account. If another profile already owns that account, the client switches to that profile.
- When an account signs out, the profile keeps its local data and keeps `boundAccountId`. Sync stops, and local use continues.
- When a different account signs in, the client does not merge data across accounts. It switches to the existing profile for the new account, or creates a new profile bound to that account.
- One profile runs at a time. Switching profiles reloads all open windows so every store boots cleanly on the target profile.

### 3. Storage boundary: profile data vs. device data

Isolation happens once at the storage layer. Individual data stores read and write through the active profile.

**Profile-scoped data (isolated per profile):**

- IndexedDB mounts: `local` (chat indexes, chat sessions, sync baselines, outbox, tombstones), `outbox`, `memory`, `recipes`, `recipe-storage`, `stickers`, and `trash`.
- Local storage keys: character cards and card sync metadata, provider configurations and keys, memory settings, sync preferences, saved tool cards, wake-word owners, and chat migration batches.

**Device-scoped data (shared across all profiles on the device):**

- Heavy binary assets: `device` IndexedDB (imported Live2D, VRM, K2D models, backgrounds, motions) and `chat-assets` IndexedDB (content-addressed blobs with reference counting). Profiles store only references.
- Downloaded local inference models (OPFS and desktop files).
- Hardware and display settings: microphone, speaker, render scale, frame rate, window bounds, shortcuts, and local integrations (MCP, Home Assistant, Factorio, server channel).
- Biometric voiceprints, analytics preferences, feature flag overrides, and the active auth session transport.

### 4. Zero-loss legacy layout and upgrade guard

- The `default` profile keeps the original unprefixed `localStorage` keys and IndexedDB database names. Existing devices upgrade in place without data migration.
- Every additional profile uses prefixed `localStorage` keys (`airi-profile:<profileId>:<key>`) and dedicated IndexedDB databases (`<dbName>--p-<profileId>`).
- On a device that upgrades from a build without a profile registry, the first sign-in inspects existing `document-sync` account records in `airi-local`. If those records belong to a different account than the incoming account, the client assigns `default` to the prior synced account and creates a fresh profile for the incoming account.

### 5. Hard sync invariant

No sync engine can push or pull while `activeProfile.boundAccountId` disagrees with the verified signed-in account, or while the persisted active profile ID differs from the window's boot profile ID. Every sync category checks `ensureAccountProfile(accountId)` before sending any network request.

## Phases

1. **Phase 1 (this change):** Profile registry, storage-layer isolation for IndexedDB and core `localStorage` stores, hard sync guards, legacy upgrade attribution, automatic profile switching on cross-account sign-in, multi-window reload on desktop, and full cleanup on "Delete all data".
2. **Phase 2:** Profile management UI (list, create, switch, rename, delete profiles), moving remaining user preferences into profile storage, and unifying chat session indexing inside each profile alongside the unified sync engine.
3. **Phase 3:** Remove the legacy upgrade attribution fallback two stable releases after Phase 1 ships.

## Scope and non-goals

- In scope: client-side profile isolation across desktop (`stage-tamagotchi`), web (`stage-web`), and mobile (`stage-pocket`).
- Out of scope: server API or database changes.
- Out of scope: running two profiles in separate windows at the same time.
- Out of scope: changing the default state of provider API key sync.

## Test plan

- Unit tests for profile registry state transitions, single-profile-per-account enforcement, storage key and DB name resolution, and legacy upgrade attribution.
- Browser tests for isolated IndexedDB and `localStorage` across two profiles while sharing `device` and `chat-assets`.
- Store tests verifying that cross-account sign-in blocks character card, memory, provider, display-model, and chat cloud sync until the client switches profiles.
- Electron main-process test verifying `electronAppReloadWindows` reloads all live windows.
