// Motrix for Dopame OS: thin Bun/Node backend around the original aria2 program.
// aria2's JSON-RPC is exposed to the page as same-origin /api/rpc; no TCP port
// is opened by this backend (acdev rewrites listen() to a private socket).
import { spawn, type ChildProcess } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, statSync, createReadStream, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const MAX_CONCURRENT = '5'

function dataDir(): string {
    return (
        process.env.ACDE_APP_DATA || join(homedir(), '.local', 'share', 'acde', 'apps', 'motrix')
    )
}
function downloadDir(): string {
    return join(dataDir(), 'downloads')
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
        return {
            maxConcurrent: Number.isInteger(n) && n >= 1 && n <= 16 ? String(n) : MAX_CONCURRENT,
            subdir: typeof raw.subdir === 'string' && !raw.subdir.includes('..') && !raw.subdir.startsWith('/') ? raw.subdir : '',
        }
    } catch {
        return { maxConcurrent: MAX_CONCURRENT, subdir: '' }
    }
}

function saveSettings(s: Settings): void {
    mkdirSync(dataDir(), { recursive: true })
    writeFileSync(settingsFile(), JSON.stringify(s, null, 2))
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
    const sources = [join(here, '..', 'web', 'bin', name), join(here, '..', 'public', 'bin', name)]
    const src = sources.find((p) => existsSync(p))
    if (!src) throw new Error(`随包 aria2c 缺失: ${name}`)
    if (!existsSync(dest) || statSync(dest).size !== statSync(src).size) copyFileSync(src, dest)
    chmodSync(dest, 0o755)
    return dest
}

let child: ChildProcess | null = null
let rpcUrl = ''
let starting: Promise<string> | null = null

async function ensureAria2(): Promise<string> {
    if (rpcUrl) return rpcUrl
    if (starting) return starting
    starting = (async () => {
        const settings = loadSettings()
        const downloads = downloadRoot(settings)
        mkdirSync(downloads, { recursive: true })
        const secret = 'acde-motrix'
        const bin = binaryPath()
        // acdev rewrites listen(0) to a unix socket, so we cannot ask the OS for
        // an ephemeral port here. Pick a high localhost port and retry if busy.
        for (let attempt = 0; attempt < 12; attempt++) {
            const port = 20000 + Math.floor(Math.random() * 40000)
            child = spawn(
                bin,
                [
                    '--enable-rpc=true',
                    '--rpc-listen-all=false',
                    `--rpc-listen-port=${port}`,
                    `--rpc-secret=${secret}`,
                    '--rpc-allow-origin-all=true',
                    `--dir=${downloads}`,
                    '--continue=true',
                    `--max-concurrent-downloads=${settings.maxConcurrent}`,
                    '--disable-ipv6=true',
                ],
                {
                    stdio: ['ignore', 'pipe', 'pipe'],
                    env: Object.fromEntries(
                        Object.entries(process.env).filter(
                            ([key]) => !/^(http_proxy|https_proxy|all_proxy|no_proxy)$/i.test(key),
                        ),
                    ),
                },
            )
            child.stderr?.on('data', (chunk) => {
                console.error('[aria2]', String(chunk).trim())
            })
            for (let i = 0; i < 40; i++) {
                try {
                    const res = await fetch(`http://127.0.0.1:${port}/jsonrpc`, {
                        method: 'POST',
                        headers: { 'content-type': 'application/json' },
                        body: JSON.stringify({
                            jsonrpc: '2.0',
                            id: 'ping',
                            method: 'aria2.getVersion',
                            params: [`token:${secret}`],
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
            child.kill()
            child = null
        }
        throw new Error('aria2 RPC 未能启动')
    })()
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

export default {
    async fetch(request: Request): Promise<Response> {
        const url = new URL(request.url)
        try {
            if (url.pathname === '/api/health' && request.method === 'GET') {
                const rpc = await ensureAria2()
                return json({ ok: true, rpc: rpc.replace(/\d+\/jsonrpc/, '<port>/jsonrpc') })
            }

            // Saved settings for the page, restored on every start.
            if (url.pathname === '/api/settings' && request.method === 'GET') {
                return json(loadSettings())
            }

            // Same-origin JSON-RPC proxy: the page never learns the aria2 port.
            if (url.pathname === '/api/rpc' && request.method === 'POST') {
                const rpc = await ensureAria2()
                const body = (await request.json()) as { method?: string; params?: unknown[] }
                if (!body || typeof body.method !== 'string' || !Array.isArray(body.params)) {
                    return json({ ok: false, error: 'method 与 params 格式错误' }, 400)
                }
                const params = [...body.params]
                // Resolve the optional user-supplied subdirectory to an absolute path
                // inside the app data directory. Used both when adding a task and when
                // changing the global download directory in settings.
                const optionIndex = body.method === 'aria2.addUri' ? 1 : 0
                if (
                    (body.method === 'aria2.addUri' || body.method === 'aria2.changeGlobalOption') &&
                    params.length > optionIndex && params[optionIndex] && typeof params[optionIndex] === 'object'
                ) {
                    const options = { ...(params[optionIndex] as Record<string, unknown>) }
                    if (typeof options.dir === 'string' && options.dir.startsWith('private-downloads/')) {
                        options.dir = safeDownloadPath(join(downloadDir(), options.dir.slice('private-downloads/'.length)))
                    }
                    params[optionIndex] = options
                }
                // Persist settings the page changed so they survive a restart.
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
                    saveSettings(next)
                }
                const response = await fetch(rpc, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({
                        jsonrpc: '2.0',
                        id: 'motrix',
                        method: body.method,
                        params: [`token:acde-motrix`, ...params],
                    }),
                })
                const text = await response.text()
                return new Response(text, {
                    status: response.status,
                    headers: { 'content-type': 'application/json; charset=utf-8' },
                })
            }

            // Open a completed file from the app's own download directory.
            if (url.pathname === '/api/file' && request.method === 'GET') {
                const requested = url.searchParams.get('path') || ''
                if (!requested) return json({ ok: false, error: '缺少 path' }, 400)
                let path: string
                try {
                    path = safeDownloadPath(requested)
                } catch (e) {
                    return json({ ok: false, error: String(e) }, 400)
                }
                if (!existsSync(path) || !statSync(path).isFile()) {
                    return json({ ok: false, error: '文件不存在' }, 404)
                }
                const stream = createReadStream(path)
                return new Response(stream as unknown as ReadableStream, {
                    headers: {
                        'content-type': 'application/octet-stream',
                        'content-disposition': `attachment; filename="${basename(path)}"`,
                    },
                }) as unknown as Response
            }

            return json({ ok: false, error: `unknown endpoint: ${request.method} ${url.pathname}` }, 404)
        } catch (error) {
            return json({ ok: false, error: String(error) }, 500)
        }
    },
}
