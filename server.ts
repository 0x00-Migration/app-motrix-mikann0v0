// Motrix for Dopame OS: thin Bun/Node backend around the original aria2 program.
// aria2's JSON-RPC is exposed to the page as same-origin /api/rpc; no TCP port
// is opened by this backend (acdev rewrites listen() to a private socket).
import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
    chmodSync,
    copyFileSync,
    createReadStream,
    existsSync,
    mkdirSync,
    readFileSync,
    realpathSync,
    renameSync,
    statSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const MAX_CONCURRENT = '5'
const rpcSecret = randomBytes(16).toString('hex')
const ALLOWED_RPC_METHODS = new Set([
    'aria2.addUri',
    'aria2.tellActive',
    'aria2.tellWaiting',
    'aria2.tellStopped',
    'aria2.tellStatus',
    'aria2.pause',
    'aria2.unpause',
    'aria2.remove',
    'aria2.forceRemove',
    'aria2.removeDownloadResult',
    'aria2.purgeDownloadResult',
    'aria2.getGlobalOption',
    'aria2.changeGlobalOption',
    'aria2.saveSession',
    'aria2.getVersion',
])
const MUTATING_RPC_METHODS = new Set([
    'aria2.addUri',
    'aria2.pause',
    'aria2.unpause',
    'aria2.remove',
    'aria2.forceRemove',
    'aria2.removeDownloadResult',
    'aria2.purgeDownloadResult',
])

function dataDir(): string {
    return (
        process.env.ACDE_APP_DATA || join(homedir(), '.local', 'share', 'acde', 'apps', 'motrix')
    )
}
function downloadDir(): string {
    return join(dataDir(), 'downloads')
}
function sessionFile(): string {
    return join(dataDir(), 'aria2.session')
}

type Settings = { maxConcurrent: string; subdir: string }

function settingsFile(): string {
    return join(dataDir(), 'settings.json')
}

// Settings live in a plain JSON file in the app data dir so they survive a
// restart; aria2 itself does not persist global options.
function loadSettings(): Settings {
    try {
        const raw = JSON.parse(readFileSync(settingsFile(), 'utf8')) as Partial<Settings>
        const n = Number(raw.maxConcurrent)
        let subdir = ''
        if (typeof raw.subdir === 'string' && !raw.subdir.includes('..') && !raw.subdir.startsWith('/')) {
            const candidate = raw.subdir.trim()
            if (candidate && candidate !== '.') {
                safeDownloadPath(join(downloadDir(), candidate))
                subdir = candidate
            }
        }
        return {
            maxConcurrent: Number.isInteger(n) && n >= 1 && n <= 16 ? String(n) : MAX_CONCURRENT,
            subdir,
        }
    } catch {
        return { maxConcurrent: MAX_CONCURRENT, subdir: '' }
    }
}

function saveSettings(s: Settings): void {
    const dir = dataDir()
    mkdirSync(dir, { recursive: true })
    const target = settingsFile()
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`
    try {
        writeFileSync(tmp, JSON.stringify(s, null, 2), 'utf8')
        renameSync(tmp, target)
    } catch (e) {
        try { unlinkSync(tmp) } catch {}
        throw e
    }
}

function downloadRoot(s: Settings): string {
    return s.subdir ? safeDownloadPath(join(downloadDir(), s.subdir)) : downloadDir()
}

function binaryName(): string {
    if (process.platform === 'darwin') return 'aria2c-macos-arm64'
    return 'aria2c-linux-amd64'
}

function binaryPath(): string {
    const name = binaryName()
    const dir = dataDir()
    mkdirSync(dir, { recursive: true })
    const dest = join(dir, name)
    const sources = [
        join(here, '..', 'web', 'bin', name),
        join(here, '..', 'public', 'bin', name),
        join(here, 'public', 'bin', name),
    ]
    const src = sources.find((p) => existsSync(p))
    if (!src) throw new Error(`随包 aria2c 缺失: ${name}`)
    if (!existsSync(dest) || statSync(dest).size !== statSync(src).size) {
        const tmp = `${dest}.${process.pid}.${Date.now()}.tmp`
        try {
            copyFileSync(src, tmp)
            chmodSync(tmp, 0o755)
            renameSync(tmp, dest)
        } catch (e) {
            try { unlinkSync(tmp) } catch {}
            throw e
        }
    } else {
        chmodSync(dest, 0o755)
    }
    return dest
}

function linuxCaCertArg(): string[] {
    if (process.platform !== 'linux') return []
    for (const candidate of [
        '/etc/ssl/certs/ca-certificates.crt',
        '/etc/pki/tls/certs/ca-bundle.crt',
    ]) {
        if (existsSync(candidate)) return [`--ca-certificate=${candidate}`]
    }
    return []
}

let child: ChildProcess | null = null
let rpcUrl = ''
let starting: Promise<string> | null = null

function cleanChild(): void {
    const proc = child
    child = null
    rpcUrl = ''
    if (proc && proc.exitCode === null && !proc.killed) {
        try { proc.kill('SIGTERM') } catch {}
    }
}

async function shutdownAria2(): Promise<void> {
    if (rpcUrl) {
        try {
            await fetch(rpcUrl, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                    jsonrpc: '2.0',
                    id: 'shutdown',
                    method: 'aria2.saveSession',
                    params: [`token:${rpcSecret}`],
                }),
                signal: AbortSignal.timeout(500),
            })
        } catch {}
    }
    cleanChild()
}

let signalsInstalled = false
function installShutdownHooks(): void {
    if (signalsInstalled) return
    signalsInstalled = true
    process.on('exit', () => {
        if (child && child.exitCode === null && !child.killed) {
            try { child.kill('SIGTERM') } catch {}
        }
    })
    for (const sig of ['SIGTERM', 'SIGINT'] as const) {
        process.on(sig, () => {
            void shutdownAria2().finally(() => process.exit(0))
        })
    }
}

async function ensureAria2(): Promise<string> {
    if (rpcUrl && child && child.exitCode === null && !child.killed) return rpcUrl
    rpcUrl = ''
    if (starting) return starting
    installShutdownHooks()
    starting = (async () => {
        const settings = loadSettings()
        const downloads = downloadRoot(settings)
        mkdirSync(downloads, { recursive: true })
        const session = sessionFile()
        const bin = binaryPath()
        // acdev rewrites listen(0) to a unix socket, so we cannot ask the OS for
        // an ephemeral port here. Pick a high localhost port and retry if busy.
        for (let attempt = 0; attempt < 12; attempt++) {
            const port = 20000 + Math.floor(Math.random() * 40000)
            const args = [
                '--no-conf=true',
                '--summary-interval=0',
                '--enable-rpc=true',
                '--rpc-listen-all=false',
                `--rpc-listen-port=${port}`,
                `--rpc-secret=${rpcSecret}`,
                '--rpc-allow-origin-all=true',
                `--dir=${downloads}`,
                '--continue=true',
                `--max-concurrent-downloads=${settings.maxConcurrent}`,
                '--disable-ipv6=true',
                `--save-session=${session}`,
                '--save-session-interval=30',
                ...linuxCaCertArg(),
            ]
            if (existsSync(session) && statSync(session).size > 0) {
                args.push(`--input-file=${session}`)
            }
            const proc = spawn(bin, args, {
                stdio: ['ignore', 'ignore', 'pipe'],
                env: Object.fromEntries(
                    Object.entries(process.env).filter(
                        ([key]) => !/^(http_proxy|https_proxy|all_proxy|no_proxy)$/i.test(key),
                    ),
                ),
            })
            child = proc
            proc.on('error', (err) => {
                console.error('[aria2 spawn error]', err)
                if (child === proc) {
                    child = null
                    rpcUrl = ''
                }
            })
            proc.on('exit', () => {
                if (child === proc) {
                    child = null
                    rpcUrl = ''
                }
            })
            proc.stderr?.on('data', (chunk) => {
                console.error('[aria2]', String(chunk).trim())
            })
            for (let i = 0; i < 40; i++) {
                if (proc.exitCode !== null || proc.killed) break
                try {
                    const res = await fetch(`http://127.0.0.1:${port}/jsonrpc`, {
                        method: 'POST',
                        headers: { 'content-type': 'application/json' },
                        body: JSON.stringify({
                            jsonrpc: '2.0',
                            id: 'ping',
                            method: 'aria2.getVersion',
                            params: [`token:${rpcSecret}`],
                        }),
                    })
                    if (res.ok) {
                        rpcUrl = `http://127.0.0.1:${port}/jsonrpc`
                        return rpcUrl
                    }
                } catch {
                    // not ready yet
                }
                await new Promise((r) => setTimeout(r, 100))
            }
            if (proc.exitCode === null && !proc.killed) {
                try { proc.kill('SIGTERM') } catch {}
            }
            if (child === proc) child = null
        }
        throw new Error('aria2 RPC 未能启动')
    })().finally(() => {
        starting = null
    })
    return starting
}

function json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json; charset=utf-8' },
    })
}

function safeDownloadPath(requested: string): string {
    const target = resolve(requested)
    const root = resolve(downloadDir())
    if (target !== root && !target.startsWith(root + sep)) {
        throw new Error('路径必须位于应用数据目录内')
    }
    return target
}

function saveSessionSoon(rpc: string): void {
    void fetch(rpc, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
            jsonrpc: '2.0',
            id: 'save-session',
            method: 'aria2.saveSession',
            params: [`token:${rpcSecret}`],
        }),
    }).catch(() => {})
}

export default {
    async fetch(request: Request): Promise<Response> {
        const url = new URL(request.url)
        try {
            if (url.pathname === '/api/health' && request.method === 'GET') {
                let rpc = await ensureAria2()
                let ok = false
                try {
                    const probe = await fetch(rpc, {
                        method: 'POST',
                        headers: { 'content-type': 'application/json' },
                        body: JSON.stringify({
                            jsonrpc: '2.0',
                            id: 'health',
                            method: 'aria2.getVersion',
                            params: [`token:${rpcSecret}`],
                        }),
                    })
                    ok = probe.ok
                } catch {
                    ok = false
                }
                if (!ok) {
                    cleanChild()
                    rpc = await ensureAria2()
                }
                return json({ ok: true, rpc: rpc.replace(/\d+\/jsonrpc/, '<port>/jsonrpc') })
            }

            // Saved settings for the page, restored on every start.
            if (url.pathname === '/api/settings' && request.method === 'GET') {
                return json(loadSettings())
            }

            // Same-origin JSON-RPC proxy: the page never learns the aria2 port.
            if (url.pathname === '/api/rpc' && request.method === 'POST') {
                let body: { method?: string; params?: unknown[] }
                try {
                    body = (await request.json()) as { method?: string; params?: unknown[] }
                } catch {
                    return json({ ok: false, error: '请求体不是合法的 JSON' }, 400)
                }
                if (!body || typeof body.method !== 'string' || !Array.isArray(body.params)) {
                    return json({ ok: false, error: 'method 与 params 格式错误' }, 400)
                }
                if (!ALLOWED_RPC_METHODS.has(body.method)) {
                    return json({ ok: false, error: `不允许的 RPC 方法: ${body.method}` }, 403)
                }

                const params = [...body.params]
                const optionIndex = body.method === 'aria2.addUri' ? 1 : 0
                let pendingSettings: Settings | null = null

                if (
                    (body.method === 'aria2.addUri' || body.method === 'aria2.changeGlobalOption') &&
                    params.length > optionIndex && params[optionIndex] && typeof params[optionIndex] === 'object'
                ) {
                    const options = { ...(params[optionIndex] as Record<string, unknown>) }
                    if (options.dir !== undefined) {
                        if (typeof options.dir !== 'string') {
                            return json({ ok: false, error: 'dir 必须是字符串' }, 400)
                        }
                        try {
                            options.dir = options.dir.startsWith('private-downloads/')
                                ? safeDownloadPath(join(downloadDir(), options.dir.slice('private-downloads/'.length)))
                                : safeDownloadPath(options.dir)
                        } catch (e) {
                            return json({ ok: false, error: String(e) }, 400)
                        }
                        mkdirSync(options.dir as string, { recursive: true })
                    }
                    if (options.out !== undefined) {
                        if (
                            typeof options.out !== 'string' ||
                            !options.out.trim() ||
                            options.out.includes('/') ||
                            options.out.includes('\\') ||
                            options.out.includes('..')
                        ) {
                            return json({ ok: false, error: 'out 文件名非法' }, 400)
                        }
                    }
                    params[optionIndex] = options
                }

                if (body.method === 'aria2.changeGlobalOption' && params[0] && typeof params[0] === 'object') {
                    const options = params[0] as Record<string, unknown>
                    const next = loadSettings()
                    const n = Number(options['max-concurrent-downloads'])
                    if (Number.isInteger(n) && n >= 1 && n <= 16) next.maxConcurrent = String(n)
                    if (typeof options.dir === 'string') {
                        const root = resolve(downloadDir())
                        if (options.dir === root) next.subdir = ''
                        else if (options.dir.startsWith(root + sep)) next.subdir = options.dir.slice(root.length + 1)
                    }
                    pendingSettings = next
                }

                const rpc = await ensureAria2()
                const response = await fetch(rpc, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({
                        jsonrpc: '2.0',
                        id: 'motrix',
                        method: body.method,
                        params: [`token:${rpcSecret}`, ...params],
                    }),
                })
                const text = await response.text()
                let parsedRpc: { error?: unknown } | null = null
                try {
                    parsedRpc = JSON.parse(text) as { error?: unknown }
                } catch {}

                if (response.ok && parsedRpc && !parsedRpc.error) {
                    if (pendingSettings) saveSettings(pendingSettings)
                    if (MUTATING_RPC_METHODS.has(body.method)) saveSessionSoon(rpc)
                }

                return new Response(text, {
                    status: response.status,
                    headers: { 'content-type': 'application/json; charset=utf-8' },
                })
            }

            // Open a completed file from the app's own download directory.
            if (url.pathname === '/api/file' && (request.method === 'GET' || request.method === 'HEAD')) {
                const requested = url.searchParams.get('path') || ''
                if (!requested) return json({ ok: false, error: '缺少 path' }, 400)
                let path: string
                try {
                    path = safeDownloadPath(requested)
                } catch (e) {
                    return json({ ok: false, error: String(e) }, 400)
                }
                if (!existsSync(path)) {
                    return json({ ok: false, error: '文件不存在' }, 404)
                }
                const st = statSync(path)
                if (!st.isFile()) {
                    return json({ ok: false, error: '文件不存在' }, 404)
                }
                mkdirSync(downloadDir(), { recursive: true })
                const realRoot = realpathSync(downloadDir())
                const realTarget = realpathSync(path)
                if (realTarget !== realRoot && !realTarget.startsWith(realRoot + sep)) {
                    return json({ ok: false, error: '路径必须位于应用数据目录内' }, 400)
                }
                const name = basename(path)
                const asciiFallback = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'download'
                const headers = {
                    'content-type': 'application/octet-stream',
                    'content-length': String(st.size),
                    'content-disposition': `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(name)}`,
                }
                if (request.method === 'HEAD') {
                    return new Response(null, { status: 200, headers })
                }
                const stream = createReadStream(realTarget)
                return new Response(stream as unknown as ReadableStream, { headers }) as unknown as Response
            }

            return json({ ok: false, error: `unknown endpoint: ${request.method} ${url.pathname}` }, 404)
        } catch (error) {
            return json({ ok: false, error: String(error) }, 500)
        }
    },
}
