// Minimal Node.js built-in declarations so `tsc --noEmit` works with zero node_modules.

declare const process: {
  readonly execPath: string
  readonly platform: string
  readonly env: Record<string, string | undefined>
  getBuiltinModule?(id: string): unknown
}

interface NodeBuffer extends Uint8Array {
  subarray(begin?: number, end?: number): NodeBuffer
  toString(encoding?: 'utf8' | 'hex' | 'base64'): string
}

type Buffer = NodeBuffer

declare const Buffer: {
  alloc(size: number): NodeBuffer
  allocUnsafe(size: number): NodeBuffer
  from(input: string | ArrayLike<number> | ArrayBufferView, encoding?: 'utf8' | 'hex' | 'base64'): NodeBuffer
  byteLength(input: string, encoding?: 'utf8'): number
  isBuffer(obj: unknown): obj is NodeBuffer
}

declare module 'node:fs' {
  export interface Stats {
    readonly dev: number
    readonly ino: number
    readonly size: number
    readonly mtimeMs: number
    readonly ctimeMs: number
    isFile(): boolean
    isDirectory(): boolean
  }
  export interface BigIntStats {
    readonly dev: bigint
    readonly ino: bigint
    readonly size: bigint
    readonly mtimeNs: bigint
    readonly ctimeNs: bigint
    isFile(): boolean
    isDirectory(): boolean
  }
  export interface Dirent {
    readonly name: string
    isDirectory(): boolean
    isFile(): boolean
  }
  export function existsSync(path: string): boolean
  export function lstatSync(path: string, options?: { throwIfNoEntry?: boolean }): Stats | undefined
  export function fstatSync(fd: number): Stats
  export function statSync(path: string): Stats
  export function statSync(path: string, options: { bigint: true }): BigIntStats
  export function readdirSync(path: string, options: { withFileTypes: true }): Dirent[]
  export function readFileSync(path: string): Buffer
  export function readFileSync(path: string, encoding: 'utf8'): string
  export function mkdtempSync(prefix: string): string
  export function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void
  export function openSync(path: string, flags: 'r' | 'w' | 'a', mode?: number): number
  export function readSync(
    fd: number,
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number | null
  ): number
  export function writeSync(fd: number, buffer: Uint8Array, offset: number, length: number): number
  export function closeSync(fd: number): void
  export const realpathSync: ((path: string) => string) & {
    native(path: string): string
  }
}

declare module 'node:os' {
  export function homedir(): string
  export function tmpdir(): string
}

declare module 'node:path' {
  export const sep: string
  export const win32: { dirname(path: string): string; join(...paths: string[]): string }
  export const posix: { dirname(path: string): string; join(...paths: string[]): string }
  export function join(...paths: string[]): string
  export function resolve(...paths: string[]): string
  export function basename(path: string, suffix?: string): string
  export function dirname(path: string): string
  export function extname(path: string): string
}

declare module 'node:url' {
  export function pathToFileURL(path: string): URL
  export function fileURLToPath(url: string | URL): string
}

declare module 'node:module' {
  export function createRequire(filename: string | URL): (id: string) => unknown
}

declare module 'node:crypto' {
  export interface Hash {
    update(data: string): Hash
    digest(encoding: 'hex'): string
  }
  export function createHash(algorithm: 'sha256'): Hash
}

declare module 'node:child_process' {
  export function execFile(
    file: string,
    args: readonly string[],
    options: {
      timeout?: number
      maxBuffer?: number
      signal?: AbortSignal
      killSignal?: string
      env?: Record<string, string | undefined>
      windowsHide?: boolean
    },
    callback: (error: Error | null, stdout: string, stderr: string) => void
  ): unknown
}
declare module 'node:fs' {
  export function mkdirSync(path: string, options: { recursive: true }): void
}
declare module 'node:child_process' {
  export function spawn(file: string, args: string[], options: { windowsHide: boolean; stdio: ['pipe', 'pipe', 'ignore'] }): {
    stdin: { write(input: string): void; on(event: 'error', listener: () => void): void }
    stdout: { on(event: 'data', listener: (chunk: Buffer) => void): void }
    on(event: 'error' | 'exit', listener: () => void): void
    kill(): void
  }
}
