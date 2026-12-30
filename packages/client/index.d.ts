export interface Request {
  v: 1
  id: string
  op: string
  idempotency_key: string
  payload: Record<string, unknown>
}

export interface Success<T> {
  v: 1
  id: string
  ok: true
  replayed: boolean
  receipt: { key: string }
  data: T
}

export interface ClientOptions {
  validatePayload?: (op: string, payload: Record<string, unknown>) => boolean | Promise<boolean>
  validateData?: (op: string, data: Record<string, unknown>) => boolean | Promise<boolean>
  timeoutMs?: number
  send?: (host: string, request: Request) => unknown
}

export interface SessionOptions<K extends string = never> extends Omit<ClientOptions, "send"> {
  /** Only admit the named read operations. connect defaults to 64 outstanding calls on this port. */
  readOnly?: readonly K[]
  /** Group same-turn calls when the host supports it. Enabled by connect. */
  batch?: boolean
  /** Disconnect between bursts. Default 15000 milliseconds. */
  idleMs?: number
  /** Upper bound. Defaults to 4 for createSession, 32 for connect or 64 for read-only connect. */
  maxInFlight?: number
  /** Total accepted calls, including queued calls and validation. Default 64. */
  maxPending?: number
  /** Combined UTF-8 request size budget. Default 8 MiB. */
  maxPendingBytes?: number
}

export interface CallOptions {
  id?: string
  idempotencyKey?: string
  timeoutMs?: number
}

export class BridgeError extends Error {
  readonly code: string
  readonly id?: string
  readonly idempotencyKey?: string
  /** The client cannot tell whether the operation completed. */
  readonly ambiguous: boolean
  constructor(code: string, message: string, options?: {
    id?: string
    idempotencyKey?: string
    ambiguous?: boolean
    cause?: unknown
  })
}

export type Operations = Record<string, [Record<string, unknown>, Record<string, unknown>]>

type Schema<T> = { [K in keyof T]: [object, object] }

export type ReceiptState = "recorded_success" | "recorded_failure" | "unconfirmed"
export type GroupRequest<T extends Schema<T> = Operations> = {
  [K in keyof T & string]: { op: K, payload: T[K][0], options?: CallOptions }
}[keyof T & string]

export interface CallGroup<T extends Schema<T> = Operations> {
  start: number
  results: PromiseSettledResult<Success<T[keyof T & string][1]>>[]
  stop: boolean
}

export interface Client<T extends Schema<T> = Operations> {
  call<K extends keyof T & string>(
    op: K,
    payload: T[K][0],
    options?: CallOptions
  ): Promise<Success<T[K][1]>>
  /** Look up the recorded outcome without sending the original payload. Requires host support. */
  status(op: keyof T & string, idempotencyKey: string, options?: Omit<CallOptions, "idempotencyKey">): Promise<ReceiptState>
}

export function createClient<T extends Schema<T> = Operations>(
  host: string,
  options?: ClientOptions
): Client<T>

export interface Session<T extends Schema<T> = Operations> extends Client<T> {
  readonly connected: boolean
  /** Yield outcomes in input order. An aborted signal or an uncertain group prevents the next group. */
  groups(requests: readonly GroupRequest<T>[], options?: { width?: number, signal?: AbortSignal }): AsyncGenerator<CallGroup<T>, void>
  /** Open the native port and negotiate support without calling an application operation. */
  ready(): Promise<void>
  /** Disconnect and reject unfinished calls. Create a new session to resume. */
  close(): Promise<void>
}

export function createSession<T extends Schema<T> = Operations>(
  host: string,
  options?: SessionOptions<keyof T & string>
): Session<T>

/** Lazy, reusable session for short calls. Groups up to 32 calls in one browser message. */
export function connect<T extends Schema<T> = Operations>(
  host: string,
  options?: SessionOptions<keyof T & string>
): Session<T>

export type WriterOptions = Pick<SessionOptions, "idleMs" | "timeoutMs" | "validatePayload" | "validateData"> & {
  /** Two or four independent processes with up to 32 total posted calls. Each has a 4 MiB queue. */
  ports?: 2 | 4
}

/** Opt-in parallel writes. Preserve input result order, but never assume execution order. */
export function connectWriters<T extends Schema<T> = Operations>(
  host: string, options?: WriterOptions
): Pick<Session<T>, "ready" | "groups" | "close">

export function encodeFrame(value: unknown, limit?: number): Uint8Array
export function decodeFrame(frame: Uint8Array, limit?: number): unknown
