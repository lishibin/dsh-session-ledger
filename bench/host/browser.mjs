import assert from 'node:assert/strict'
import { launchBrowser, openPanel, snapshot } from '../../scripts/web-smoke.mjs'
import { restartQuery, terms, verifyCards, verifyPage, workspaceTitle } from './fixture.mjs'
import { connect, withHost } from './web.mjs'

// This function runs in the panel. All timestamps come from its own clock.
function watchFirstSource(button) {
  const [click] = performance.getEntriesByName('ledger-search')
  const [submission] = performance.getEntriesByName('ledger-submit')
  if (!click) {
    // Distinguish a replaced frame from a missed pointer event. Never
    // resubmit the form or include the query, workspace or URL in the log.
    throw new Error('Missing click in the search frame ' + JSON.stringify({
      armed: performance.getEntriesByName('ledger-armed').length > 0,
      pointerDown: performance.getEntriesByName('ledger-pointer').length > 0,
      submitted: Boolean(submission),
      hasQuery: Boolean(document.querySelector('#query')?.value.trim()),
      workspaceSelected: Boolean(document.querySelector('#workspace')?.value),
    }))
  }
  if (!submission) {
    throw new Error('Search click did not submit the form, input present=' +
      Boolean(document.querySelector('#query')?.value.trim()))
  }
  if (!submission.detail) throw new Error('Search form changed before submit')
  const { startTime } = click
  const armedToClickMs = startTime - performance.getEntriesByName('ledger-armed')[0].startTime
  const frame = window.frameElement
  if (!frame || frame.ownerDocument !== top.document) throw new Error('Expected a same-origin Ledger panel')
  const requests = () => performance.getEntriesByType('resource').filter(entry => {
    if (entry.initiatorType !== 'fetch' || entry.startTime < submission.startTime) return false
    const url = new URL(entry.name)
    return url.origin === location.origin && url.pathname === '/dsh-session-ledger/api'
  })
  const visibility = { visibilityProperty: true, opacityProperty: true }
  // Use the same hit tests for timing and diagnostics. A Host obstruction
  // can trigger a prompt handler only once the panel itself is ready.
  const inspect = (first, selector, frameBox, frameVisible) => {
    const node = first?.querySelector(selector)
    if (!node) return 'missing'
    if (!node.checkVisibility(visibility)) return 'hidden'
    const rect = node.getBoundingClientRect()
    if (!rect.height || !rect.width) return 'empty'
    if (rect.top < 0 || rect.bottom > innerHeight) return 'clipped'
    const x = rect.left + rect.width / 2
    const y = rect.top + rect.height / 2
    if (!node.contains(document.elementFromPoint(x, y))) return 'panel-obscured'
    if (!frameVisible) return 'frame-hidden'
    const hostX = frameBox.left + (x + frame.clientLeft) * frameBox.width / frame.offsetWidth
    const hostY = frameBox.top + (y + frame.clientTop) * frameBox.height / frame.offsetHeight
    return top.document.elementFromPoint(hostX, hostY) === frame ? 'visible' : 'host-obscured'
  }
  let initial, panelReadyMs
  let obscuredFrames = 0
  const observe = async () => {
    while (performance.now() - startTime < 30_000) {
      await new Promise(requestAnimationFrame)
      const first = document.querySelector('article')
      const finished = Boolean(document.querySelector('.summary'))
      if (initial && document.querySelector('#content .empty button')) throw new Error('Incomplete browser page')
      if (!first || (initial && !finished)) continue
      const bounds = frame.getBoundingClientRect()
      const frameVisible = frame.checkVisibility(visibility)
      let covered = false
      const visible = ['.excerpt', '.ref bdi', '.open'].every(selector => {
        const state = inspect(first, selector, bounds, frameVisible)
        if (state === 'visible') return true
        if (state !== 'host-obscured' && state !== 'frame-hidden') return false
        covered = true
        return true
      })
      if (!visible) continue
      const elapsed = performance.now() - startTime
      // A prompt covering only the completed page must not delay the first card.
      if (!initial) {
        panelReadyMs ??= elapsed
        if (covered) obscuredFrames++
      }
      if (covered) {
        notify({ covered: true, remaining: 30_000 - elapsed })
        continue
      }
      if (!initial) {
        if (!finished && first.querySelector('button:not(.open)')) {
          throw new Error('The first source must be read-only until the page finishes')
        }
        const id = first.querySelector('.ref bdi').textContent
        const text = first.querySelector('.excerpt').textContent
        const rect = first.querySelector('.open').getBoundingClientRect()
        const point = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
        initial = { armedToClickMs, clickToVisibleMs: elapsed, panelReadyMs, obscuredFrames, id, text, point }
        show(initial)
      }
      if (finished) {
        // Resource Timing entries become available after the stream closes.
        // Both visibility milestones are fixed before inspecting them.
        const entries = requests()
        const response = entries.length === 1 ? entries[0].responseStart : 0
        return {
          ...initial, clickToPageMs: elapsed, submitMs: submission.startTime - startTime,
          responseStartMs: response > 0 && response >= submission.startTime && response - startTime <= panelReadyMs
            ? response - startTime : null,
        }
      }
    }
    throw new Error(button.visibilityTimeout('observation'))
  }
  // Only sample the final state on timeout. Do not include panel contents,
  // source identifiers, request bodies, or launcher URLs in failure logs.
  button.visibilityTimeout = stage => {
    const statuses = requests().map(r => r.responseStatus)
    const first = document.querySelector('article')
    const bounds = frame.getBoundingClientRect()
    const frameVisible = frame.checkVisibility(visibility)
    const state = selector => inspect(first, selector, bounds, frameVisible)
    return 'Source visibility timed out ' + JSON.stringify({
      stage,
      submitted: performance.getEntriesByName('ledger-submit').length, statuses,
      hasQuery: Boolean(document.querySelector('#query')?.value.trim()),
      workspaceSelected: Boolean(document.querySelector('#workspace')?.value),
      loading: Boolean(document.querySelector('#content .loading')),
      retry: Boolean(document.querySelector('#content .empty button')),
      articles: document.querySelectorAll('article').length,
      atTimeout: {
        firstSeen: Boolean(initial), summary: Boolean(document.querySelector('.summary')),
        background: document.hidden, inert: Boolean(frame.closest('[inert]')),
        excerpt: state('.excerpt'), reference: state('.ref bdi'), open: state('.open'),
      },
    })
  }
  // Keep both timestamps on the frame clock while Playwright dismisses a
  // late Host prompt. Its polling delay must not extend either measurement.
  let notify, show
  const obstruction = new Promise(resolve => { notify = resolve })
  const first = new Promise(resolve => { show = resolve })
  const completePage = observe()
  const source = Promise.race([first, completePage])
  button.readTiming = (complete, watch) => {
    const value = complete ? completePage : source
    return watch ? Promise.race([value, obstruction]) : value
  }
  return button.readTiming(false, true)
}

export async function firstResult(page, entry, started, { workspace, query }) {
  const panel = await openPanel(page, entry)
  const label = workspaceTitle(workspace)
  await panel.locator('#workspace').selectOption({ label })
  const submit = panel.locator('#search button')
  // Use the iframe clock at the actual click and check layout on each frame.
  // Playwright's selector polling can add hundreds of ms to short searches.
  await submit.evaluate((button, { label, query }) => {
    // A late Host prompt can take focus between Playwright's focus and
    // insertText. Set up this fixture within the frame in one task.
    const input = button.form.querySelector('#query')
    const scope = document.querySelector('#workspace')
    if (input.disabled || input.readOnly || !input.checkVisibility()) throw new Error('Search input unavailable')
    input.focus()
    input.value = query
    input.dispatchEvent(new Event('input', { bubbles: true }))
    const matches = () => input.value === query && scope.selectedOptions[0]?.label === label
    if (!matches()) throw new Error('Unexpected search form after setup')
    performance.mark('ledger-armed')
    button.addEventListener('pointerdown', () => performance.mark('ledger-pointer'), { once: true })
    button.addEventListener('click', () => performance.mark('ledger-search'), { once: true })
    button.form.addEventListener('submit', () => {
      performance.mark('ledger-submit', { detail: matches() })
    }, { once: true, capture: true })
  }, { label, query })
  // Preserve the original direct-click path. An extra hover can move
  // concurrent Host startup work outside the measured interval.
  await submit.click()
  const initial = await submit.evaluate(watchFirstSource)
  let coveredByHost = false
  const timing = async (result, complete) => {
    if (!result.covered) return result
    coveredByHost = true
    // Do not race two Playwright actions through the same dialog handler.
    // The frame keeps measuring while this actionability check dismisses it.
    try {
      await panel.locator('article .open').first().hover({ trial: true, timeout: Math.max(1, result.remaining) })
    } catch (error) {
      if (error.name !== 'TimeoutError') throw error
      // A persistent overlay can time out the trial action before the frame
      // reports its own timeout. Avoid dumping Playwright's DOM snippets.
      const message = await submit.evaluate(button => button.visibilityTimeout('host-prompt'), undefined,
        { timeout: 1000 }).catch(() => 'Source visibility timed out while waiting for the Host prompt')
      throw new Error(message)
    }
    return submit.evaluate((button, full) => button.readTiming(full, false), complete)
  }
  const { armedToClickMs, clickToVisibleMs, panelReadyMs, obscuredFrames, id, text, point } = await timing(initial, false)
  const processToVisibleMs = performance.now() - started
  const final = await submit.evaluate((button, watch) => button.readTiming(true, watch), !coveredByHost)
  const { clickToPageMs, submitMs, responseStartMs } = await timing(final, true)
  const sample = {
    workspace, armedToClickMs, submitMs, responseStartMs, panelReadyMs, obscuredFrames,
    clickToVisibleMs, clickToPageMs, processToVisibleMs, coveredByHost,
  }
  assert.ok(sample.clickToPageMs >= clickToVisibleMs, 'The first source must be followed by a complete page')
  assert.match(await panel.locator('.summary').innerText(), /Most relevant first|按相关度排序/)
  const first = panel.locator('article').first()
  const stillOpen = await first.locator('.open').evaluate((node, { x, y }) =>
    document.elementFromPoint(x, y)?.closest('button') === node, point)
  assert.ok(stillOpen, 'Finishing the page must keep the open button under the pointer')
  assert.equal(await first.locator('.forget, .tinted').count(), 2)
  const sessionId = await first.locator('.ref bdi').innerText()
  assert.equal(sessionId, id)
  assert.match(sessionId, /^session-\d{5}$/)
  assert.equal(Number(sessionId.at(-1)), workspace)
  const original = 'Review the ' + query + ' policy for ' + sessionId + '-' + (terms.indexOf(query) + 1) + '.'
  assert.equal(text, original)
  assert.equal(await first.locator('.excerpt').textContent(), original)
  return { sample, panel, first, original }
}

const options = { locale: 'zh-CN', viewport: { width: 1280, height: 820 } }

// Build the same corpus in a dedicated profile. Each timed run uses a new
// browser context and a new Host, with no previous API search in that Host.
export async function browserRestarts(profile, sessions, runs, checkpoint) {
  console.log('Building separate browser index for', sessions * 100, 'events')
  const [build] = await withHost(profile, 'build', sessions, async entry => {
    const { call, ids } = await connect(entry)
    const spec = restartQuery(0)
    const page = await call({ action: 'search', workspace: ids[spec.workspace], query: spec.query })
    verifyPage(page, sessions, spec)
    return [{}]
  })
  assert.equal(build.indexSessionsRead, sessions)
  assert.equal(build.indexEventsRead, sessions * 100)
  const browser = await launchBrowser()
  const samples = []
  const report = { version: browser.version(), build, samples }
  try {
    for (let i = 0; i < runs; i++) {
      const [sample] = await withHost(profile, 'restart', sessions, async (entry, started) => {
        const page = await browser.newPage(options)
        try {
          const spec = restartQuery(i)
          const { sample, panel } = await firstResult(page, entry, started, spec)
          const cards = await panel.locator('article').evaluateAll(rows => rows.map(row => ({
            id: row.querySelector('.ref bdi').textContent, text: row.querySelector('.excerpt').textContent,
          })))
          sample.cardsSha256 = verifyCards(cards, sessions, spec)
          return [sample]
        } finally {
          await page.close()
        }
      })
      console.log('Browser restart', i + 1, sample)
      samples.push(sample)
      // Save between Hosts, outside the measured search and startup times.
      if (samples.length < runs) await checkpoint?.(report)
    }
    return report
  } finally {
    await browser.close()
  }
}

// Editing and opening the source may append Host events. Only run this
// after measuring both the unchanged index and the two controlled updates.
export async function exerciseSearch(entry, started) {
  const browser = await launchBrowser()
  try {
    const page = await browser.newPage(options)
    const { sample, panel, first, original } = await firstResult(page, entry, started, {
      workspace: 2, query: 'authentication',
    })
    await snapshot(page, 'm7-search')
    await first.locator('.tinted').click()
    const memory = 'Review the authentication policy before each release.'
    await panel.locator('textarea').fill(memory)
    const submit = panel.locator('footer .primary')
    await submit.click()
    assert.equal(await panel.locator('dialog .text').innerText(), memory)
    assert.equal(await panel.locator('dialog blockquote p').innerText(), original)
    await submit.click()
    await first.locator('.active').waitFor()
    assert.equal(await first.locator('.text').innerText(), memory)
    await first.locator('summary').click()
    assert.equal(await first.locator('blockquote p').innerText(), original)
    await snapshot(page, 'm7-saved')
    await first.locator('.open').click()
    await page.getByText(original, { exact: true }).first().waitFor()
    await snapshot(page, 'm7-original')
    return [sample]
  } finally {
    await browser.close()
  }
}
