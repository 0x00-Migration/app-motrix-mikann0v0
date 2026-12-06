import { test, expect, afterAll } from 'acdev/test'

// A small HTTP test server with a throttled route (for pause/resume) and a fast route.
const server = Bun.serve({
    port: 0,
    fetch(req) {
        const pathname = new URL(req.url).pathname
        if (pathname.startsWith('/fast/')) {
            return new Response('hello dopame motrix\n', {
                headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': '20' },
            })
        }
        let timer: ReturnType<typeof setTimeout> | null = null
        let closed = false
        const stream = new ReadableStream({
            start(controller) {
                let sent = 0
                const tick = () => {
                    if (closed) return
                    if (sent >= 60) {
                        closed = true
                        try { controller.close() } catch {}
                        return
                    }
                    try {
                        controller.enqueue(new Uint8Array(10000).fill(120))
                    } catch {
                        closed = true
                        return
                    }
                    sent++
                    timer = setTimeout(tick, 250)
                }
                tick()
            },
            cancel() {
                closed = true
                if (timer) clearTimeout(timer)
            },
        })
        return new Response(stream, { headers: { 'Content-Length': '600000' } })
    },
})

const SLOW_URL = `http://127.0.0.1:${server.port}/slow.bin`
const FAST_CN_URL = `http://127.0.0.1:${server.port}/fast/${encodeURIComponent('测试文件.txt')}`

async function addTask(app: any) {
    await app.getByRole('textbox', { name: '下载链接', exact: true }).fill(SLOW_URL)
    await app.getByRole('button', { name: '添加下载' }).click()
    await expect(app.getByRole('list', { name: '下载任务列表' })).toContainText(/slow(\.\d+)?\.bin/, { timeout: 15000 })
}

test('1. 后端健康 + 添加下载并实时显示进度', async ({ app }) => {
    const health = await app.evaluate("fetch('/api/health').then(r=>r.json())")
    expect(health.ok).toBe(true)
    await addTask(app)
    await expect(app.getByRole('list', { name: '下载任务列表' })).toContainText('%', { timeout: 15000 })
})

test('2. 暂停 / 继续 / 删除任务', async ({ app }) => {
    await addTask(app)
    await expect(app.getByRole('button', { name: /^暂停 slow/ })).toBeVisible({ timeout: 15000 })
    await app.getByRole('button', { name: /^暂停 slow/ }).click()
    await expect(app.getByRole('list', { name: '下载任务列表' })).toContainText('已暂停', { timeout: 10000 })
    await app.getByRole('button', { name: /^继续 slow/ }).click()
    await expect(app.getByRole('list', { name: '下载任务列表' })).toContainText('下载中', { timeout: 10000 })
    await app.getByRole('button', { name: /^删除 slow/ }).click()
    await expect(app.getByRole('button', { name: /^暂停 slow/ })).toHaveCount(0, { timeout: 10000 })
})

test('3. 下载设置：修改同时下载数', async ({ app }) => {
    await app.getByRole('textbox', { name: '同时下载数' }).fill('3')
    await app.getByRole('button', { name: '保存设置' }).click()
    await expect(app.getByRole('status')).toContainText('同时下载数 3', { timeout: 10000 })
    await app.getByRole('textbox', { name: '同时下载数' }).fill('5')
    await app.getByRole('button', { name: '保存设置' }).click()
    await expect(app.getByRole('status')).toContainText('同时下载数 5', { timeout: 10000 })
})

afterAll(() => server.stop())

test('4. 新功能：批量添加下载链接', async ({ app }) => {
    await app.getByRole('textbox', { name: '批量下载链接' }).fill(`${SLOW_URL}\n${SLOW_URL}`)
    await app.getByRole('button', { name: '批量添加' }).click()
    await expect(app.getByRole('status')).toContainText('批量添加 2 个任务', { timeout: 15000 })
})

test('5. 下载设置：修改下载目录', async ({ app }) => {
    await app.getByRole('textbox', { name: '下载目录', exact: true }).fill('probe')
    await app.getByRole('button', { name: '保存设置' }).click()
    await expect(app.getByRole('status')).toContainText('下载目录 probe', { timeout: 10000 })
    const opt = await app.evaluate(`(async () => {
        const res = await fetch('/api/rpc', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ method: 'aria2.getGlobalOption', params: [] }) })
        const d = await res.json()
        return { dir: d.result && d.result.dir }
    })()`)
    expect(opt.dir).toMatch(/\/downloads\/probe$/)
    await app.getByRole('textbox', { name: '下载目录', exact: true }).fill('')
    await app.getByRole('button', { name: '保存设置' }).click()
})

test('6. 中文文件名下载、打开文件接口、删除已完成任务与清除已完成', async ({ app }) => {
    await app.getByRole('textbox', { name: '下载链接', exact: true }).fill(FAST_CN_URL)
    await app.getByRole('button', { name: '添加下载' }).click()
    await expect(app.getByRole('list', { name: '下载任务列表' })).toContainText('已完成', { timeout: 15000 })
    await expect(app.getByRole('button', { name: /^打开 测试文件/ }).first()).toBeVisible({ timeout: 10000 })

    const fileCheck = await app.evaluate(`(async () => {
        const res = await fetch('/api/rpc', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ method: 'aria2.tellStopped', params: [-1, 20, ['gid', 'status', 'files']] }) })
        const d = await res.json()
        const item = (d.result || []).find((t) => t.status === 'complete' && t.files && t.files[0] && t.files[0].path.includes('测试文件'))
        if (!item) return { ok: false, reason: 'not found' }
        const fileRes = await fetch('/api/file?path=' + encodeURIComponent(item.files[0].path))
        return {
            ok: fileRes.ok,
            status: fileRes.status,
            disposition: fileRes.headers.get('content-disposition'),
            body: await fileRes.text(),
        }
    })()`)
    expect(fileCheck.ok).toBe(true)
    expect(fileCheck.disposition).toContain("filename*=UTF-8''")

    await app.getByRole('button', { name: /^删除 测试文件/ }).first().click()
    await expect(app.getByRole('button', { name: /^打开 测试文件/ })).toHaveCount(0, { timeout: 10000 })
    await expect(app.locator('#error')).toHaveText('', { timeout: 5000 })

    // Add another fast task and clear all completed results via button.
    await app.getByRole('textbox', { name: '下载链接', exact: true }).fill(FAST_CN_URL)
    await app.getByRole('button', { name: '添加下载' }).click()
    await expect(app.getByRole('list', { name: '下载任务列表' })).toContainText('已完成', { timeout: 15000 })
    await app.getByRole('button', { name: '清除已完成' }).click()
    await expect(app.getByRole('status')).toContainText('已清除已完成记录', { timeout: 10000 })
    await expect(app.locator('#error')).toHaveText('', { timeout: 5000 })
})
