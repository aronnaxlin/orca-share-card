// Minimal Node built-in declarations so TS checks cleanly with no node_modules/.
declare module 'node:buffer' {
  export class Buffer extends Uint8Array {
    static from(input: string, encoding: 'base64' | 'utf8'): Buffer
    static concat(list: readonly Uint8Array[]): Buffer
    readonly length: number
    subarray(start?: number, end?: number): Buffer
    equals(other: Uint8Array): boolean
    toString(encoding?: 'utf8' | 'base64'): string
  }
}

declare module 'node:child_process' {
  export type ChildProcessStream = {
    on(event: 'data', listener: (chunk: Uint8Array) => void): void
    on(event: 'error', listener: (err: Error) => void): void
    destroy(): void
  }
  export type ChildProcess = {
    pid?: number
    stdin?: { end(chunk?: Uint8Array): void; on(event: 'error', listener: (err: Error) => void): void } | null
    stdout: ChildProcessStream | null
    stderr: ChildProcessStream | null
    on(event: 'error', listener: (err: Error) => void): void
    on(event: 'exit', listener: (code: number | null, signal: string | null) => void): void
    on(event: 'close', listener: (code: number | null, signal: string | null) => void): void
    kill(signal?: string | number): boolean
    unref?(): void
  }
  export type SpawnOptions = {
    env?: Record<string, string | undefined>
    stdio?: ('ignore' | 'pipe' | 'inherit')[]
    shell?: boolean
    windowsHide?: boolean
    detached?: boolean
    cwd?: string
  }
  export function spawn(command: string, args: readonly string[], options?: SpawnOptions): ChildProcess
}

declare module 'node:crypto' {
  export function randomUUID(): string
}

declare module 'node:fs' {
  export const constants: { F_OK: number; X_OK: number; R_OK: number }
  export function accessSync(path: string, mode?: number): void
  export function statSync(path: string): { isFile(): boolean }
}

declare module 'node:fs/promises' {
  export function mkdir(path: string, options?: { recursive?: boolean }): Promise<string | undefined>
  export function writeFile(path: string, data: Uint8Array | string): Promise<void>
  export function readFile(path: string): Promise<Uint8Array>
  export function mkdtemp(prefix: string): Promise<string>
  export function rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>
  export function unlink(path: string): Promise<void>
}

declare module 'node:os' {
  export function homedir(): string
  export function hostname(): string
  export function tmpdir(): string
  export function userInfo(): { username: string }
}

declare module 'node:path' {
  export function join(...paths: string[]): string
  export function dirname(p: string): string
  export function basename(p: string): string
  export function isAbsolute(p: string): boolean
}

declare const process: {
  platform: string
  env: Record<string, string | undefined>
  execPath: string
  argv: string[]
  resourcesPath?: string
  kill(pid: number, signal?: string | number): void
}
