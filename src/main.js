/// <reference types="@acde/api/app" />
import { actions } from 'acde:actions'

const $ = (id) => document.getElementById(id)
let timer = null
let refreshing = false
let pollFailed = false
let lastRenderSig = ''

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
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
  if (data.error) throw new Error(data.error.message || 'aria2 调用失败')
  return data.result
}

function human(bytes) {
  const n = Number(bytes || 0)
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`
}

function speed(bytes) {
  return `${human(bytes)}/s`
}

async function copyText(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {}
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', '')
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(area)
    return ok
  } catch {
    return false
  }
}

async function deleteTaskByGid(gid, knownStatus) {
  if (knownStatus === 'complete' || knownStatus === 'error' || knownStatus === 'removed') {
    await rpc('aria2.removeDownloadResult', gid)
    return
  }
  try {
    await rpc('aria2.forceRemove', gid)
  } catch (e) {
    if (/not found/i.test(e.message)) {
      await rpc('aria2.removeDownloadResult', gid)
    } else {
      throw e
    }
  }
}

function isBadSubdir(subdir) {
  return !!(subdir && (subdir.includes('..') || subdir.startsWith('/')))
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
  fill.setAttribute('aria-valuenow', String(Math.round(percent)))
  fill.setAttribute('aria-valuemin', '0')
  fill.setAttribute('aria-valuemax', '100')
  fill.setAttribute('aria-label', `下载进度 ${percent.toFixed(0)}%`)
  bar.appendChild(fill)

  const actions = document.createElement('div')
  actions.className = 'actions'
  const make = (label, aria, fn, skipRefresh = false) => {
    const b = document.createElement('button')
    b.type = 'button'
    b.textContent = label
    b.setAttribute('aria-label', aria)
    b.onclick = async () => {
      try {
        await fn()
        if (!skipRefresh) {
          error('')
          await refresh(true)
        }
      } catch (e) {
        error(e.message)
      }
    }
    return b
  }
  if (task.status === 'active' || task.status === 'waiting') {
    actions.appendChild(make('暂停', `暂停 ${name.textContent}`, () => rpc('aria2.pause', task.gid)))
  } else if (task.status === 'paused') {
    actions.appendChild(make('继续', `继续 ${name.textContent}`, () => rpc('aria2.unpause', task.gid)))
  }
  if (task.status === 'complete') {
    const path = task.files?.[0]?.path
    if (path) {
      actions.appendChild(
        make('打开文件', `打开 ${name.textContent}`, async () => {
          const href = '/api/file?path=' + encodeURIComponent(path)
          const res = await fetch(href, { method: 'HEAD' })
          if (!res.ok) {
            const getRes = await fetch(href)
            const data = await getRes.json().catch(() => ({}))
            throw new Error(data.error || '无法打开文件')
          }
          const a = document.createElement('a')
          a.href = href
          a.download = name.textContent
          document.body.appendChild(a)
          a.click()
          document.body.removeChild(a)
        }, true),
      )
    }
  }
  const uri = task.files?.[0]?.uris?.[0]?.uri || ''
  const copy = make('复制链接', `复制链接 ${name.textContent}`, async () => {
    if (!uri) throw new Error('该任务没有下载链接')
    const ok = await copyText(uri)
    const msg = ok ? `已复制链接：${uri}` : `下载链接（请手动复制）：${uri}`
    status(msg)
    $('copied-link').textContent = msg
  }, true)
  actions.appendChild(copy)
  actions.appendChild(make('删除', `删除 ${name.textContent}`, () => deleteTaskByGid(task.gid, task.status)))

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

async function fetchAllTasks() {
  const keys = ['gid', 'status', 'totalLength', 'completedLength', 'downloadSpeed', 'files', 'errorMessage']
  const [active, waiting, stopped] = await Promise.all([
    rpc('aria2.tellActive', keys),
    rpc('aria2.tellWaiting', 0, 100, keys),
    rpc('aria2.tellStopped', -1, 100, keys),
  ])
  return [
    ...active.map((t) => normalize(t, 'active')),
    ...waiting.map((t) => normalize(t, t.status === 'paused' ? 'paused' : 'waiting')),
    ...stopped.filter((t) => t.status !== 'removed').map((t) => normalize(t, t.status)),
  ]
}

async function refresh(force = false) {
  if (refreshing && !force) return
  refreshing = true
  try {
    const items = await fetchAllTasks()
    const sig = items.map((t) => `${t.gid}:${t.status}:${t.completedLength}/${t.totalLength}:${t.downloadSpeed}:${t.filename}:${t.errorMessage}`).join('|')
    if (force || sig !== lastRenderSig) {
      lastRenderSig = sig
      const list = $('tasks')
      list.replaceChildren()
      if (!items.length) {
        const li = document.createElement('li')
        li.textContent = '还没有下载任务，添加一个链接开始吧。'
        list.appendChild(li)
      }
      for (const item of items) {
        list.appendChild(taskElement(item, item.status === 'active'))
      }
    }
    if (pollFailed) {
      pollFailed = false
      error('')
    }
  } catch (e) {
    pollFailed = true
    error(e.message)
  } finally {
    refreshing = false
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
  if (isBadSubdir(subdir)) {
    error('子目录不能是绝对路径或包含 ..')
    return
  }
  try {
    const options = { split: '1', ...(subdir ? { dir: `private-downloads/${subdir}` } : {}) }
    const gid = await rpc('aria2.addUri', [url], options)
    status(`已添加任务 ${gid}`)
    $('url').value = ''
    await refresh(true)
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
  if (isBadSubdir(subdir)) {
    error('下载目录不能是绝对路径或包含 ..')
    return
  }
  try {
    const cleanSubdir = subdir === '.' ? '' : subdir
    const options = { 'max-concurrent-downloads': String(n), dir: `private-downloads/${cleanSubdir}` }
    await rpc('aria2.changeGlobalOption', options)
    status(`已保存：同时下载数 ${n}，下载目录 ${cleanSubdir || '默认'}`)
    error('')
  } catch (e) {
    error(e.message)
  }
}

async function clearCompleted() {
  try {
    await rpc('aria2.purgeDownloadResult')
    status('已清除已完成记录')
    error('')
    await refresh(true)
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
    const subdir = $('subdir').value.trim()
    if (isBadSubdir(subdir)) {
      error('子目录不能是绝对路径或包含 ..')
      return
    }
    let added = 0
    const failedLines = []
    const errors = []
    const options = { split: '1', ...(subdir ? { dir: `private-downloads/${subdir}` } : {}) }
    for (const url of urls) {
      if (!/^https?:\/\//i.test(url)) {
        failedLines.push(url)
        errors.push(`链接格式无效：${url}`)
        continue
      }
      try {
        await rpc('aria2.addUri', [url], options)
        added++
      } catch (e) {
        failedLines.push(url)
        errors.push(`${url}: ${e.message}`)
      }
    }
    $('batch').value = failedLines.join('\n')
    status(`批量添加 ${added} 个任务${failedLines.length ? `，失败 ${failedLines.length} 个` : ''}`)
    error(errors.join('；'))
    if (added) await refresh(true)
  })
  $('save-settings').addEventListener('click', saveSettings)
  $('refresh').addEventListener('click', () => refresh(true))
  $('clear-completed').addEventListener('click', clearCompleted)
  timer = setInterval(() => refresh(false), 1500)
}

// Dopame OS 总管调用：功能声明在 acde.config.jsonc，处理函数在这里注册。
// 逻辑复用页面的同源 JSON-RPC 代理（/api/rpc），后端再把请求转给随包 aria2。
function actionError(e) {
    return { error: { code: 'failed', message: e instanceof Error ? e.message : String(e) } }
}

actions.handle('add_download', async (args) => {
    const a = args && typeof args === 'object' ? args : {}
    const url = typeof a.url === 'string' ? a.url.trim() : ''
    if (!/^https?:\/\//i.test(url)) {
        return { error: { code: 'bad_args', message: 'url 必须是 http 或 https 链接' } }
    }
    const subdir = typeof a.subdir === 'string' ? a.subdir.trim() : ''
    if (isBadSubdir(subdir)) {
        return { error: { code: 'bad_args', message: 'subdir 不能是绝对路径或包含 ..' } }
    }
    try {
        const options = { split: '1', ...(subdir ? { dir: `private-downloads/${subdir}` } : {}) }
        const gid = await rpc('aria2.addUri', [url], options)
        let taskStatus = 'active'
        try {
            const info = await rpc('aria2.tellStatus', String(gid), ['status'])
            if (info && info.status) taskStatus = info.status
        } catch {}
        await refresh(true)
        return { ok: true, output: { gid: String(gid), status: taskStatus } }
    } catch (e) {
        return actionError(e)
    }
})

actions.handle('list_tasks', async () => {
    try {
        const items = await fetchAllTasks()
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

actions.handle('set_download_dir', async (args) => {
    const a = args && typeof args === 'object' ? args : {}
    const rawSubdir = typeof a.subdir === 'string' ? a.subdir.trim() : ''
    const subdir = rawSubdir === '.' ? '' : rawSubdir
    if (isBadSubdir(subdir)) {
        return { error: { code: 'bad_args', message: '下载目录不能是绝对路径或包含 ..' } }
    }
    try {
        await rpc('aria2.changeGlobalOption', { dir: `private-downloads/${subdir}` })
        $('downloaddir').value = subdir
        await refresh(true)
        return { ok: true, output: { ok: true, subdir } }
    } catch (e) {
        return actionError(e)
    }
})

actions.handle('pause_task', async (args) => {
    const a = args && typeof args === 'object' ? args : {}
    if (typeof a.gid !== 'string' || !a.gid) {
        return { error: { code: 'bad_args', message: '缺少 gid' } }
    }
    try {
        await rpc('aria2.pause', a.gid)
        await refresh(true)
        return { ok: true, output: { ok: true } }
    } catch (e) {
        return actionError(e)
    }
})

actions.handle('resume_task', async (args) => {
    const a = args && typeof args === 'object' ? args : {}
    if (typeof a.gid !== 'string' || !a.gid) {
        return { error: { code: 'bad_args', message: '缺少 gid' } }
    }
    try {
        await rpc('aria2.unpause', a.gid)
        await refresh(true)
        return { ok: true, output: { ok: true } }
    } catch (e) {
        return actionError(e)
    }
})

actions.handle('delete_task', async (args) => {
    const a = args && typeof args === 'object' ? args : {}
    if (typeof a.gid !== 'string' || !a.gid) {
        return { error: { code: 'bad_args', message: '缺少 gid' } }
    }
    try {
        let taskStatus = ''
        try {
            const info = await rpc('aria2.tellStatus', a.gid, ['status'])
            if (info && info.status) taskStatus = info.status
        } catch {}
        await deleteTaskByGid(a.gid, taskStatus)
        await refresh(true)
        return { ok: true, output: { ok: true } }
    } catch (e) {
        return actionError(e)
    }
})

install()
refresh(true)
