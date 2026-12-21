import assert from 'node:assert/strict'
import { launchBrowser, openPanel, snapshot } from '../../scripts/web-smoke.mjs'
import { restartQuery, terms, verifyPage, workspaceTitle } from './fixture.mjs'
import { connect, withHost } from './web.mjs'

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
    button.addEventListener('click', () => performance.mark('ledger-search'), { once: true })
    button.form.addEventListener('submit', () => {
      performance.mark('ledger-submit', { detail: matches() })
    }, { once: true, capture: true })
  }, { label, query })
  await submit.click()
  const clickToVisibleMs = await submit.evaluate(async () => {
    const [click] = performance.getEntriesByName('ledger-search')
    if (!click) throw new Error('Missing click in the search frame')
    const [submission] = performance.getEntriesByName('ledger-submit')
    if (!submission) {
      throw new Error('Search click did not submit the form, input present=' +
        Boolean(document.querySelector('#query')?.value.trim()))
    }
    if (!submission.detail) throw new Error('Search form changed before submit')
    const { startTime } = click
    while (performance.now() - startTime < 30_000) {
      await new Promise(requestAnimationFrame)
      const first = document.querySelector('article')
      if (first && ['.excerpt', '.ref bdi', '.open'].every(selector => {
        const node = first.querySelector(selector)
        if (!node?.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return false
        const rect = node.getBoundingClientRect()
        return rect.height > 0 && rect.width > 0 && rect.top >= 0 && rect.bottom <= innerHeight
      })) return performance.now() - startTime
    }
    // Separate an unsubmitted form from HTTP and rendering failures. Keep
    // launcher URLs, inputs, response bodies and source identifiers private.
    const statuses = performance.getEntriesByType('resource')
      .filter(r => r.startTime >= startTime && new URL(r.name).pathname === '/dsh-session-ledger/api')
      .map(r => r.responseStatus)
    throw new Error('No visible source on the first page ' + JSON.stringify({
      submitted: performance.getEntriesByName('ledger-submit').length, statuses,
      hasQuery: Boolean(document.querySelector('#query')?.value.trim()),
      workspaceSelected: Boolean(document.querySelector('#workspace')?.value),
      loading: Boolean(document.querySelector('#content .loading')),
      retry: Boolean(document.querySelector('#content .empty button')),
      articles: document.querySelectorAll('article').length,
    }))
  })
  const sample = { workspace, clickToVisibleMs, processToVisibleMs: performance.now() - started }
  assert.match(await panel.locator('.summary').innerText(), /Most relevant first|按相关度排序/)
  const first = panel.locator('article').first()
  const sessionId = await first.locator('.ref bdi').innerText()
  assert.match(sessionId, /^session-\d{5}$/)
  assert.equal(Number(sessionId.at(-1)), workspace)
  const original = 'Review the ' + query + ' policy for ' + sessionId + '-' + (terms.indexOf(query) + 1) + '.'
  assert.equal(await first.locator('.excerpt').textContent(), original)
  return { sample, panel, first, original }
}

const options = { locale: 'zh-CN', viewport: { width: 1280, height: 820 } }

// Build the same corpus in a dedicated profile. Each timed run uses a new
// browser context and a new Host, with no previous API search in that Host.
export async function browserRestarts(profile, sessions, runs) {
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
  try {
    for (let i = 0; i < runs; i++) {
      const [sample] = await withHost(profile, 'restart', sessions, async (entry, started) => {
        const page = await browser.newPage(options)
        try {
          const { sample } = await firstResult(page, entry, started, restartQuery(i))
          return [sample]
        } finally {
          await page.close()
        }
      })
      console.log('Browser restart', i + 1, sample)
      samples.push(sample)
    }
    return { version: browser.version(), build, samples }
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
