/// <reference types="@acde/api/app" />
import { actions } from 'acde:actions'

const $ = (id) => document.getElementById(id)
let timer = null

function status(text) {
  $('status').textContent = text || ''
}
function error(text) {
  $('error').textContent = text || ''
}

async function rpc(method, ...params) {
  const res = await fetch('/api/rpc', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ method, params }),
  })
  const data = await res.json()
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
  if (data.error) throw new Error(data.error.message || 'aria2 调用失败')
  return data.result
}

function human(bytes) {
  const n = Number(bytes || 0)
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

function speed(bytes) {
  return `${human(bytes)}/s`
}

function taskElement(task, active) {
  const li = document.createElement('li')
  li.setAttribute('aria-label', `下载任务 ${task.filename || task.gid}`)

  const title = document.createElement('div')
  title.className = 'title'
  const name = document.createElement('span')
  name.className = 'name'
  name.textContent = task.filename || task.gid
  const state = document.createElement('span')
  const statusText = { active: '下载中', waiting: '等待中', paused: '已暂停', complete: '已完成', error: '出错', removed: '已删除' }[task.status] || task.status
  state.textContent = statusText
  title.append(name, state)

  const meta = document.createElement('div')
  meta.className = 'meta'
  const total = Number(task.totalLength || 0)
  const done = Number(task.completedLength || 0)
  const percent = total > 0 ? Math.min(100, (done / total) * 100) : 0
  meta.textContent =
    active
      ? `${percent.toFixed(1)}% · ${human(done)} / ${human(total)} · ${speed(task.downloadSpeed)} · ${task.gid}`
      : `${human(done)} / ${human(total)} · ${task.gid}${task.errorMessage ? ` · ${task.errorMessage}` : ''}`

  const bar = document.createElement('div')
  bar.className = 'bar'
  const fill = document.createElement('div')
  fill.style.width = `${percent}%`
  fill.setAttribute('role', 'progressbar')
  fill.setAttribute('aria-label', `下载进度 ${percent.toFixed(0)}%`)
  bar.appendChild(fill)

  const actions = document.createElement('div')
  actions.className = 'actions'
  const make = (label, aria, fn) => {
    const b = document.createElement('button')
    b.type = 'button'
    b.textContent = label
    b.setAttribute('aria-label', aria)
    b.onclick = async () => {
      try {
        await fn()
        await refresh()
      } catch (e) {
        error(e.message)
      }
    }
    return b
  }
  if (task.status === 'active') {
    actions.appendChild(make('暂停', `暂停 ${name.textContent}`, () => rpc('aria2.pause', task.gid)))
  } else if (task.status === 'paused') {
    actions.appendChild(make('继续', `继续 ${name.textContent}`, () => rpc('aria2.unpause', task.gid)))
  }
  if (task.status === 'complete') {
    const path = task.files?.[0]?.path
    if (path) {
      actions.appendChild(
        make('打开文件', `打开 ${name.textContent}`, async () => {
          const res = await fetch('/api/file?path=' + encodeURIComponent(path))
          if (!res.ok) {
            const data = await res.json().catch(() => ({}))
            throw new Error(data.error || '无法打开文件')
          }
          const blob = await res.blob()
          const a = document.createElement('a')
          a.href = URL.createObjectURL(blob)
          a.download = name.textContent
          a.click()
          setTimeout(() => URL.revokeObjectURL(a.href), 1000)
        }),
      )
    }
  }
  const uri = task.files?.[0]?.uris?.[0]?.uri || ''
  const copy = make('复制链接', `复制链接 ${name.textContent}`, async () => {
    if (!uri) throw new Error('该任务没有下载链接')
    status(`已复制链接：${uri}`)
    document.getElementById('copied-link').textContent = `已复制链接：${uri}`
    try {
      await navigator.clipboard.writeText(uri)
    } catch {
      // The visible status still confirms which link was copied.
    }
  })
  actions.appendChild(copy)
  actions.appendChild(make('删除', `删除 ${name.textContent}`, () => rpc('aria2.remove', task.gid)))

  li.append(title, meta, bar, actions)
  return li
}

function normalize(raw, state) {
  const files = raw.files || []
  return {
    gid: raw.gid,
    status: state || raw.status,
    filename: files[0]?.path ? files[0].path.split('/').pop() : (raw.infoHash ? '' : raw.gid),
    totalLength: raw.totalLength,
    completedLength: raw.completedLength,
    downloadSpeed: raw.downloadSpeed,
    errorMessage: raw.errorMessage || '',
    files,
  }
}

async function refresh() {
  try {
    const keys = ['gid', 'status', 'totalLength', 'completedLength', 'downloadSpeed', 'files', 'errorMessage']
    const [active, waiting, stopped] = await Promise.all([
      rpc('aria2.tellActive', keys),
      rpc('aria2.tellWaiting', 0, 100, keys),
      rpc('aria2.tellStopped', 0, 100, keys),
    ])
    const list = $('tasks')
    list.replaceChildren()
    const items = [
      ...active.map((t) => normalize(t, 'active')),
      ...waiting.map((t) => normalize(t, t.status === 'paused' ? 'paused' : 'waiting')),
      ...stopped.filter((t) => t.status !== 'removed').map((t) => normalize(t, t.status)),
    ]
    if (!items.length) {
      const li = document.createElement('li')
      li.textContent = '还没有下载任务，添加一个链接开始吧。'
      list.appendChild(li)
    }
    for (const item of items) {
      list.appendChild(taskElement(item, item.status === 'active'))
    }
    error('')
  } catch (e) {
    error(e.message)
  }
}

async function addDownload() {
  error('')
  const url = $('url').value.trim()
  if (!/^https?:\/\//i.test(url)) {
    error('请输入 http 或 https 链接')
    return
  }
  const subdir = $('subdir').value.trim()
  if (subdir && (subdir.includes('..') || subdir.startsWith('/'))) {
    error('子目录不能是绝对路径或包含 ..')
    return
  }
  try {
    const options = { split: '1', ...(subdir ? { dir: `private-downloads/${subdir}` } : {}) }
    const gid = await rpc('aria2.addUri', [url], options)
    status(`已添加任务 ${gid}`)
    $('url').value = ''
    await refresh()
  } catch (e) {
    error(e.message)
  }
}

async function saveSettings() {
  const value = $('concurrent').value.trim()
  const n = Number(value)
  if (!Number.isInteger(n) || n < 1 || n > 16) {
    error('同时下载数必须是 1–16 的整数')
    return
  }
  const subdir = $('downloaddir').value.trim()
  if (subdir && (subdir.includes('..') || subdir.startsWith('/'))) {
    error('下载目录不能是绝对路径或包含 ..')
    return
  }
  try {
    const options = { 'max-concurrent-downloads': String(n), dir: `private-downloads/${subdir}` }
    await rpc('aria2.changeGlobalOption', options)
    status(`已保存：同时下载数 ${n}，下载目录 ${subdir || '默认'}`)
    error('')
  } catch (e) {
    error(e.message)
  }
}

async function clearCompleted() {
  try {
    await rpc('aria2.removeDownloadResult', 'all')
    status('已清除已完成记录')
    await refresh()
  } catch (e) {
    error(e.message)
  }
}

function install() {
  // Restore saved settings so a restart keeps the user's choices.
  fetch('/api/settings').then((r) => r.json()).then((s) => {
    if (typeof s.maxConcurrent === 'string') $('concurrent').value = s.maxConcurrent
    if (typeof s.subdir === 'string') $('downloaddir').value = s.subdir
  }).catch(() => {})
  $('add').addEventListener('click', addDownload)
  $('batch-add').addEventListener('click', async () => {
    const urls = $('batch').value.split('\n').map((s) => s.trim()).filter(Boolean)
    if (!urls.length) {
      error('请至少填写一个下载链接')
      return
    }
    let added = 0
    for (const url of urls) {
      if (!/^https?:\/\//i.test(url)) continue
      try {
        await rpc('aria2.addUri', [url], { split: '1' })
        added++
      } catch (e) {
        error(e.message)
      }
    }
    status(`批量添加 ${added} 个任务`)
    if (added) {
      $('batch').value = ''
      await refresh()
    }
  })
  $('save-settings').addEventListener('click', saveSettings)
  $('refresh').addEventListener('click', refresh)
  $('clear-completed').addEventListener('click', clearCompleted)
  timer = setInterval(refresh, 1500)
}

// Dopame OS 总管调用：功能声明在 acde.config.jsonc，处理函数在这里注册。
// 逻辑复用页面的同源 JSON-RPC 代理（/api/rpc），后端再把请求转给随包 aria2。
function actionError(e) {
    return { error: { code: 'failed', message: e instanceof Error ? e.message : String(e) } }
}

actions.handle('add_download', async (args, call) => {
    if (typeof args.url !== 'string' || !/^https?:\/\//i.test(args.url)) {
        return { error: { code: 'bad_args', message: 'url 必须是 http 或 https 链接' } }
    }
    if (typeof args.subdir === 'string' && (args.subdir.includes('..') || args.subdir.startsWith('/'))) {
        return { error: { code: 'bad_args', message: 'subdir 不能是绝对路径或包含 ..' } }
    }
    try {
        const options = { split: '1', ...(args.subdir ? { dir: `private-downloads/${args.subdir}` } : {}) }
        const gid = await rpc('aria2.addUri', [args.url], options)
        return { ok: true, output: { gid: String(gid), status: 'active' } }
    } catch (e) {
        return actionError(e)
    }
})

actions.handle('list_tasks', async (args, call) => {
    try {
        const keys = ['gid', 'status', 'totalLength', 'completedLength', 'downloadSpeed', 'files', 'errorMessage']
        const [active, waiting, stopped] = await Promise.all([
            rpc('aria2.tellActive', keys),
            rpc('aria2.tellWaiting', 0, 100, keys),
            rpc('aria2.tellStopped', 0, 100, keys),
        ])
        const items = [
            ...active.map((t) => normalize(t, 'active')),
            ...waiting.map((t) => normalize(t, t.status === 'paused' ? 'paused' : 'waiting')),
            ...stopped.filter((t) => t.status !== 'removed').map((t) => normalize(t, t.status)),
        ]
        const tasks = items.map((t) => ({
            gid: t.gid,
            status: t.status,
            filename: t.filename,
            totalLength: t.totalLength,
            completedLength: t.completedLength,
            downloadSpeed: t.downloadSpeed,
        }))
        return { ok: true, output: { tasks } }
    } catch (e) {
        return actionError(e)
    }
})

actions.handle('set_download_dir', async (args, call) => {
    const subdir = typeof args.subdir === 'string' ? args.subdir.trim() : ''
    if (subdir.includes('..') || subdir.startsWith('/')) {
        return { error: { code: 'bad_args', message: '下载目录不能是绝对路径或包含 ..' } }
    }
    try {
        await rpc('aria2.changeGlobalOption', { dir: `private-downloads/${subdir}` })
        return { ok: true, output: { ok: true, subdir } }
    } catch (e) {
        return actionError(e)
    }
})

for (const [name, method] of [['pause_task', 'aria2.pause'], ['resume_task', 'aria2.unpause'], ['delete_task', 'aria2.remove']]) {
    actions.handle(name, async (args, call) => {
        if (typeof args.gid !== 'string' || !args.gid) {
            return { error: { code: 'bad_args', message: '缺少 gid' } }
        }
        try {
            await rpc(method, args.gid)
            return { ok: true, output: { ok: true } }
        } catch (e) {
            return actionError(e)
        }
    })
}

install()
refresh()
