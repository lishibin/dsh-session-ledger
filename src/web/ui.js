import { locale, t } from './strings.js'
import { readSearchResponse } from './search-response.js'

const $ = selector => document.querySelector(selector)
const workspace = $('#workspace')
const search = $('#search')
const query = $('#query')
const content = $('#content')
const tabs = document.querySelectorAll('nav button')
const dialog = $('dialog')
const footer = $('footer')
const icons = {
  book: 'M5 19V6a3 3 0 0 1 3-3h11v18H7a2 2 0 1 1 0-4h12M11 3v8l2.5-1.8L16 11V3',
  folder: 'M3 7V5a1 1 0 0 1 1-1h5l3 3h8a1 1 0 0 1 1 1v2M3 7v12a1 1 0 0 0 1 1h15l3-10H6L3 20',
  down: 'm6 9 6 6 6-6',
  bookmark: 'M6 4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v17l-6-4-6 4z',
  chat: 'M21 11a9 8 0 0 1-9 8 10 10 0 0 1-4-.7L3 20l1.3-4.6A9 8 0 1 1 21 11ZM8 10h8m-8 4h4',
  search: 'M17.5 10.5a7 7 0 1 1-14 0 7 7 0 1 1 14 0Zm-2 5 5 5',
  refresh: 'M20 10a8 8 0 1 0-.5 6M20 4v6h-6',
  check: 'm4 12 5 5L20 6',
}

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS(svg.namespaceURI, 'path')
  path.setAttribute('d', icons[name])
  svg.append(path)
  return svg
}

// Always render history, titles and user input as plain text.
function el(tag, cls = '', ...children) {
  const node = document.createElement(tag)
  if (cls) node.className = cls
  node.append(...children)
  return node
}

function button(label, action, cls = '', glyph) {
  const node = el('button', cls, ...(glyph ? [icon(glyph), label] : [label]))
  node.type = 'button'
  node.addEventListener('click', action)
  return node
}

function option(id, text) {
  const node = el('option', '', text)
  node.value = id
  return node
}

function status(target, text, isError = false) {
  const node = $(target)
  node.classList.toggle('error', isError)
  node.hidden = !text
  node.replaceChildren(...(text ? [text] : []))
}

function errorText(error, writing = false) {
  if (view === 'candidateSources' && error.code === 'expired_reference') return t.reloadSources
  switch (error.code) {
    case 'workspace_missing': case 'invalid_input': case 'unauthorized': return t[error.code]
    case 'expired_reference': case 'candidate_expired': case 'invalid_confirmation': case 'stale_search': return t.expired
    case 'workspace_forbidden': case 'evidence_changed': case 'source_unavailable': return t.changed
    case 'forget_changed': return t.forgetChanged
    case 'source_forgotten': return t.forgotten
    case 'invalid_state': case 'not_found': return t.outdated
    default: return writing ? t.uncertain : t.unavailable
  }
}

async function request(action, data = {}, signal = AbortSignal.timeout(30_000), showFirst) {
  const payload = action === 'workspaces' ? { action } : { action, workspace: workspace.value, ...data }
  const headers = { 'Content-Type': 'application/json', 'X-Session-Ledger': '1' }
  if (showFirst) headers.Accept = 'application/x-ndjson, application/json'
  const response = await fetch('./api', {
    method: 'POST', credentials: 'same-origin', redirect: 'error',
    headers, body: JSON.stringify(payload), signal,
  })
  const body = showFirst ? await readSearchResponse(response, showFirst) : await response.json()
  if (!response.ok || body.error) throw Object.assign(new Error(), { code: body.error })
  return body
}

function empty(glyph, heading, hint, action) {
  const node = el('div', 'empty', el('div', 'badge', icon(glyph)), el('h2', '', heading))
  if (hint) node.append(el('p', '', hint))
  if (action) node.append(action)
  return node
}

const time = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' })
function date(value) {
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) ? time.format(timestamp) : ''
}

function reference(source) {
  return el('div', 'ref', el('bdi', '', source.sessionId), ' · ', t.event(source.eventSeq), ' · ', date(source.eventTime))
}

function openSession(source) {
  return button(t.open, () => {
    const unhandled = document.dispatchEvent(new CustomEvent('ledger-open', {
      cancelable: true, detail: { workspace: workspace.value, sessionId: source.sessionId },
    }))
    if (unhandled) status('#notice', t.missingSession, true)
  }, 'open')
}

function quote(source, target) {
  const row = el('div', 'row', reference(source))
  if (target) row.append(el('div', 'source-actions', openSession(source), forgetButton(target)))
  return el('blockquote', '', el('p', '', source.snippet), row)
}

let view = 'sessions'
let generation = 0
let activeSearch
let results
let filter = 'all'
let sourcePage = 1

function display() {
  generation++
  activeSearch?.abort()
  status('#notice')
  search.hidden = view !== 'sessions' || !workspace.value
  for (const tab of tabs) {
    tab.setAttribute('aria-pressed', String(tab.id === view))
    tab.disabled = !workspace.value
  }
  if (!workspace.value) {
    content.replaceChildren(empty('folder', t.noWorkspaces, t.createWorkspace, button(t.refresh, init)))
  } else if (view === 'candidateSources') {
    loadCandidateSources(sourcePage)
  } else if (view === 'memories') {
    loadMemories()
  } else if (results) {
    renderResults()
  } else {
    content.replaceChildren(empty('search', t.start, t.tip))
  }
}

function switchTo(next) {
  view = next
  display()
  if (view === 'sessions') query.focus()
}

async function load(action, data, render) {
  const current = ++generation
  activeSearch?.abort()
  const loading = el('div', 'loading', t.loading)
  let controller, timeout
  if (action === 'search' || action === 'more') {
    // An initial index build or a large append can take over 30 seconds.
    // Keep it interruptible without changing timeouts on mutations.
    controller = new AbortController()
    activeSearch = controller
    timeout = setTimeout(() => controller.abort(), 180_000)
    loading.append(button(t.cancelSearch, () => switchTo('sessions')))
  }
  content.replaceChildren(loading)
  try {
    let first
    const showFirst = action === 'search' ? item => {
      if (current !== generation || controller.signal.aborted) return
      first = item
      loading.classList.add('remaining')
      loading.firstChild.textContent = t.checking
      content.append(resultCard(item, data.query))
    } : undefined
    const response = await request(action, data, controller?.signal, showFirst)
    if (current === generation) render(response, first)
  } catch (error) {
    if (current !== generation) return
    const retry = button(t.refresh, error.code === 'workspace_missing' ? init : () => load(action, data, render))
    content.replaceChildren(empty('refresh', errorText(error), '', retry))
  } finally {
    clearTimeout(timeout)
    if (controller === activeSearch) activeSearch = undefined
  }
}

function runSearch(next) {
  const term = next ? results.query : query.value.trim()
  if (!term) return query.focus()
  status('#notice')
  if (!next) results = undefined
  const previous = results?.items ?? []
  load(next ? 'more' : 'search', next ? { page: next } : { query: term }, (page, first) => {
    results = { ...page, query: term, items: previous.concat(page.items) }
    renderResults(first)
  })
}

function excerpt(text, queryText) {
  const node = el('p', 'excerpt')
  const term = queryText.replace(/\s+/g, ' ')
  const at = text.toLowerCase().indexOf(term.toLowerCase())
  if (at < 0) node.textContent = text
  else node.append(text.slice(0, at), el('mark', '', text.slice(at, at + term.length)), text.slice(at + term.length))
  return node
}

function addSourceActions(controls, item) {
  controls.append(forgetButton({ source: item.source }), button(t.draft, () => draft(item), 'tinted', 'bookmark'))
}

function resultHeading(item) {
  const title = item.title || item.sessionId
  const heading = el('h2', '', icon('chat'), el('bdi', '', title))
  heading.title = title
  return heading
}

function resultCard(item, term) {
  // Keep the navigation target out of the row that gains write actions.
  const controls = el('div', 'source-actions')
  if (item.source) addSourceActions(controls, item)
  return el('article', '', el('div', 'result-heading', resultHeading(item), openSession(item)),
    excerpt(item.snippet, term), el('div', 'row', reference(item), controls))
}

function renderResults(first) {
  const { items, next, coverage } = results
  const info = coverage ? t.scan(coverage.scanned, coverage.total) : t.indexed
  const summary = el('div', 'summary', el('strong', '', t.results(items.length)), el('span', '', info))
  // Preserve the open button and keyboard focus only if the final page still
  // begins with the exact same source. A concurrent forget can remove it.
  const keep = first && items[0] && ['sessionId', 'eventSeq', 'eventTime', 'snippet'].every(k => items[0][k] === first[k])
  if (keep) {
    content.firstElementChild.replaceWith(summary)
    const card = content.querySelector('article')
    if (items[0].title !== first.title) card.querySelector('h2').replaceWith(resultHeading(items[0]))
    addSourceActions(card.querySelector('.source-actions'), items[0])
  } else {
    content.replaceChildren(summary)
  }
  if (!items.length) content.append(empty('search', next ? t.noMore : t.empty, next ? '' : t.tryAgain))
  for (const item of items.slice(keep ? 1 : 0)) content.append(resultCard(item, results.query))
  if (next) content.append(button(coverage ? t.older : t.more, () => runSearch(next), 'more'))
}

function loadCandidateSources(page, moveFocus = false) {
  load('candidateSources', { page }, result => {
    sourcePage = result.page
    const heading = el('h2', '', t.sourceCount(result.total))
    const refresh = button(t.refresh, display, 'refresh', 'refresh')
    content.replaceChildren(el('div', 'row source-heading', heading, refresh))
    if (!result.items.length) {
      content.append(empty('book', t.noSources, t.noSourcesTip, button(t.goSearch, () => switchTo('sessions'))))
    } else {
      content.append(el('p', 'source-note', t.sourceNote))
      for (const item of result.items) {
        const counts = el('strong', '', t.linkedRecords(item.counts))
        const forget = forgetButton({ candidateSource: item.candidateSource })
        content.append(el('article', 'retained', counts, el('p', 'excerpt', item.snippet),
          el('div', 'row', reference(item), forget)))
      }
    }
    if (result.pages > 1) {
      const turn = to => {
        status('#notice')
        loadCandidateSources(to, true)
      }
      const previous = button(t.previous, () => turn(sourcePage - 1))
      const next = button(t.next, () => turn(sourcePage + 1))
      previous.disabled = sourcePage === 1
      next.disabled = sourcePage === result.pages
      content.append(el('div', 'row pagination', previous, t.page(sourcePage, result.pages), next))
    }
    if (moveFocus) {
      heading.tabIndex = -1
      heading.focus()
    }
  })
}

function loadMemories() {
  load('memories', {}, ({ items }) => {
    const controls = el('div', 'filters')
    function renderList() {
      controls.replaceChildren()
      for (const key of ['all', 'active', 'revoked']) {
        const choice = button(t[key], () => {
          filter = key
          renderList()
          controls.querySelector('[aria-pressed=true]').focus()
        })
        choice.setAttribute('aria-pressed', String(filter === key))
        controls.append(choice)
      }
      controls.append(button(t.refresh, display, 'refresh', 'refresh'))
      content.replaceChildren(controls)
      const visible = items.filter(m => filter === 'all' || m.status === filter)
      if (!items.length) {
        content.append(empty('bookmark', t.noMemories, t.noMemoriesTip, button(t.goSearch, () => switchTo('sessions'))))
      } else if (!visible.length) {
        content.append(empty('bookmark', t.noneFiltered))
      }
      for (const memory of visible) {
        const meta = el('div', 'meta', el('span', memory.status, t[memory.status]),
          el('strong', '', t[memory.kind]), el('time', '', date(memory.createdAt)))
        const details = el('details', '', el('summary', '', t.viewSource),
          ...memory.sources.map((source, sourceIndex) => quote(source, { memoryId: memory.id, sourceIndex })))
        const actions = el('div', 'actions')
        if (memory.status === 'active') actions.append(button(t.revoke, () => manage(memory, 'revoke')))
        actions.append(button(t.delete, () => manage(memory, 'delete'), 'danger'))
        content.append(el('article', '', meta, el('p', 'text', memory.text), details, actions))
      }
    }
    renderList()
  })
}

// Native modal dialogs keep the workspace picker and other actions inert until
// the decision is complete. Escape and Cancel take the same dismissal path.
let cancelDialog
let busy = false
dialog.addEventListener('close', () => {
  if (dialog.open) return
  $('#dialogBody').replaceChildren()
  footer.replaceChildren()
  status('#problem')
  cancelDialog = undefined
})
dialog.addEventListener('cancel', event => {
  event.preventDefault()
  if (!busy) cancelDialog()
})

function modal(heading, children, primary, act, cancel = () => dialog.close(), destructive = false) {
  status('#problem')
  const h = el('h2', '', heading)
  h.id = 'heading'
  const scope = el('div', 'scope', icon('folder'), workspace.selectedOptions[0].textContent)
  $('#dialogBody').replaceChildren(h, scope, ...children)
  footer.replaceChildren(button(t.cancel, cancel), button(primary, act, destructive ? 'destructive' : 'primary'))
  cancelDialog = cancel
  if (!dialog.open) dialog.showModal()
  dialog.scrollTop = 0
  footer.firstChild.focus()
}

async function submit(operation, onSuccess, writing = false) {
  if (busy) return
  busy = true
  const controls = dialog.querySelectorAll('button, textarea, select')
  controls.forEach(item => { item.disabled = true })
  try {
    const response = await operation()
    onSuccess(response)
  } catch (error) {
    status('#problem', errorText(error, writing), true)
    // Never repeat a potentially completed write after a lost response.
    cancelDialog = () => dialog.close()
    footer.replaceChildren(button(t.close, cancelDialog))
    footer.firstChild.focus()
  } finally {
    busy = false
    controls.forEach(item => { item.disabled = false })
  }
}

function draft(item) {
  const text = el('textarea')
  text.value = item.snippet
  text.required = true
  text.maxLength = 2000
  const kind = el('select')
  for (const name of ['decision', 'preference', 'project-fact', 'workflow-rule', 'other']) {
    kind.append(option(name, t[name]))
  }
  modal(t.draftTitle, [
    el('label', 'field', t.content, text), el('label', 'field', t.category, kind),
    el('h3', '', t.source), quote(item), el('p', 'hint', t.previewNote),
  ], t.preview, () => {
    if (!text.value.trim()) {
      status('#problem', t.invalid_input, true)
      return text.focus()
    }
    submit(() => request('preview', { source: item.source, text: text.value, kind: kind.value }), review)
  })
  text.focus()
}

function review(candidate) {
  const { review } = candidate
  const cancel = () => submit(() => request('dismiss', { review }), () => {
    dialog.close()
    status('#notice', t.dismissed)
  })
  modal(t.reviewTitle, [
    el('h3', '', t[candidate.kind]), el('p', 'text', candidate.text),
    el('h3', '', t.source), ...candidate.sources.map(source => quote(source)), el('p', 'hint', t.confirmNote),
  ], t.confirm, () => submit(() => request('confirm', { review }), () => {
    dialog.close()
    filter = 'all'
    switchTo('memories')
    status('#notice', t.saved)
  }, true), cancel)
}

function forgetButton(target) {
  const control = button(t.forget, async () => {
    const current = generation
    control.disabled = true
    try {
      const plan = await request('previewForget', { target })
      if (generation === current && !dialog.open) reviewForget(plan)
    } catch (error) {
      if (generation === current) status('#notice', errorText(error), true)
    } finally {
      control.disabled = false
    }
  }, 'forget')
  return control
}

function reviewForget({ source, counts, multipleSources, review }) {
  const cancel = () => {
    dialog.close()
    // An unreachable Host will also expire this read-only preview.
    request('cancelForget', { review }).catch(() => {})
  }
  const details = [quote(source), el('p', 'impact', t.forgetImpact(counts))]
  if (counts.cleared) details.push(el('p', 'hint', t.alreadyCleared(counts.cleared)))
  if (multipleSources) details.push(el('p', 'impact', t.multipleSources))
  details.push(el('p', 'hint', t.forgetNote))
  modal(t.forgetTitle, details, t.confirmForget, () => submit(() => request('confirmForget', { review }), () => {
    dialog.close()
    if (results) {
      results.items = results.items.filter(item =>
        item.sessionId !== source.sessionId || item.eventSeq !== source.eventSeq)
    }
    display()
    status('#notice', t.forgotten)
  }, true), cancel, true)
}

function manage(memory, action) {
  const deleting = action === 'delete'
  modal(deleting ? t.deleteTitle : t.revokeTitle, [
    el('p', 'text', memory.text), el('p', 'hint', deleting ? t.deleteNote : t.revokeNote),
  ], deleting ? t.confirmDelete : t.confirmRevoke, () => {
    submit(() => request(action, { memoryId: memory.id }), () => {
      dialog.close()
      loadMemories()
      status('#notice', deleting ? t.deletedNotice : t.revokedNotice)
    }, true)
  }, undefined, true)
}

function resetScope() {
  sourcePage = 1
  results = undefined
  query.value = ''
  filter = 'all'
  display()
}

function init() {
  load('workspaces', {}, ({ items }) => {
    const counts = new Map()
    for (const { title } of items) counts.set(title, (counts.get(title) || 0) + 1)
    workspace.replaceChildren(...items.map(({ id, title }) => {
      const label = !title || counts.get(title) > 1 ? (title || t.workspace) + ' · ' + id.slice(0, 8) : title
      return option(id, label)
    }))
    workspace.disabled = !items.length
    query.disabled = !items.length
    search.querySelector('button').disabled = !items.length
    resetScope()
  })
}

document.title = t.title
document.documentElement.lang = locale
document.querySelectorAll('[data-label]').forEach(node => { node.textContent = t[node.dataset.label] })
document.querySelectorAll('[data-icon]').forEach(node => node.append(icon(node.dataset.icon)))
query.placeholder = t.placeholder
query.setAttribute('aria-label', t.placeholder)
workspace.setAttribute('aria-label', t.workspace)
workspace.addEventListener('change', resetScope)
search.addEventListener('submit', event => {
  event.preventDefault()
  runSearch()
})
for (const tab of tabs) tab.addEventListener('click', () => switchTo(tab.id))
init()
