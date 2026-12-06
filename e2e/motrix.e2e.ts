import { test, expect, afterAll } from 'acdev/test'

// A small throttled HTTP server so downloads stay "active" long enough to pause.
const server = Bun.serve({
    port: 8901,
    fetch() {
        const stream = new ReadableStream({
            start(controller) {
                let sent = 0
                let closed = false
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
                    setTimeout(tick, 250)
                }
                tick()
            },
        })
        return new Response(stream, { headers: { 'Content-Length': '600000' } })
    },
})

const URL = 'http://127.0.0.1:8901/slow.bin'

async function addTask(app: any) {
    await app.getByRole('textbox', { name: '下载链接', exact: true }).fill(URL)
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
})

afterAll(() => server.stop())

test('4. 新功能：批量添加下载链接', async ({ app }) => {
    await app.getByRole('textbox', { name: '批量下载链接' }).fill(`${URL}\n${URL}`)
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
