export interface PendingAction {
  readonly operation: string
  readonly key: string
}

export interface ActionJournal {
  /** Only the caller receiving fresh: true owns a new action. */
  reserve(slot: string, operation: string): Promise<PendingAction & { fresh: boolean }>
  read(slot: string): Promise<PendingAction | undefined>
  /** Clear only the matching key after confirming its outcome. */
  clear(slot: string, key: string): Promise<boolean>
  close(): void
}

/** Open the extension's key-only IndexedDB journal for a host. */
export function openJournal(host: string): Promise<ActionJournal>
