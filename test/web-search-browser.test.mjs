import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

// Serve the unmodified panel. Control the two lines of the search stream
// separately, including delivery after abort (e.g. an already buffered page).
function delayedSearch() {
  const calls = window.calls = []
  window.fetch = async (url, { body, signal }) => {
    const request = JSON.parse(body)
    if (url !== './api') throw new Error('Unexpected endpoint')
    if (request.action === 'workspaces') return Response.json({ items: [
      { id: 'atlas', title: 'Atlas' }, { id: 'boreal', title: 'Boreal' },
    ] })
    if (request.action === 'memories') return Response.json({ items: [] })
    if (request.action === 'more') return new Promise(resolve => {
      calls.push({ signal, page: request.page, finish: () => resolve(Response.json({ items: [] })) })
    })
    if (request.action !== 'search') throw new Error('Unexpected request')
    const first = {
      sessionId: request.workspace, snippet: request.query + ' in ' + request.workspace,
      eventSeq: 1, eventTime: '2026-01-01T00:00:00Z',
    }
    const stream = new ReadableStream({
      start(controller) {
        const send = data => controller.enqueue(new TextEncoder().encode(JSON.stringify(data) + '\n'))
        calls.push({
          signal,
          lead: () => send({ first }),
          finish({ remove, next } = {}) {
            send({ items: remove ? [] : [{ ...first, source: 'review-' + request.workspace }], next })
            controller.close()
          },
          disconnect: () => controller.close(),
        })
      },
    })
    return new Response(stream, { headers: { 'Content-Type': 'application/x-ndjson' } })
  }
}

test('M7 handles slow searches in the actual panel', { skip: !process.env.DSH_PLAYWRIGHT_PATH }, async t => {
  const { launchBrowser } = await import('../scripts/web-smoke.mjs')
  const browser = await launchBrowser()
  t.after(() => browser.close())
  const open = async t => {
    const page = await browser.newPage()
    t.after(() => page.close())
    page.setDefaultTimeout(5000)
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    t.after(() => assert.deepEqual(errors, []))
    await page.route('**/*', route => {
      const path = new URL(route.request().url()).pathname.slice(1)
      if (!['index.html', 'ui.css', 'ui.js', 'strings.js', 'search-response.js'].includes(path)) return route.abort()
      return route.fulfill({ path: fileURLToPath(new URL('../src/web/' + path, import.meta.url)) })
    })
    await page.addInitScript(delayedSearch)
    await page.goto('http://ledger.test/index.html')
    const search = async term => {
      await page.locator('#query').fill(term)
      await page.locator('#search button').click()
      await page.locator('.loading button').waitFor()
    }
    return { page, search, cards: page.locator('article .excerpt') }
  }

  await t.test('cancel after a read-only first card preserves the query and discards the late page', async t => {
    const { page, search, cards } = await open(t)
    await search('deploy')
    await page.evaluate(() => window.calls[0].lead())
    await cards.waitFor()
    assert.equal(await page.locator('article button').count(), 1)
    assert.equal(await page.locator('article .open').isVisible(), true)
    await page.locator('.loading button').click()
    assert.equal(await page.evaluate(() => window.calls[0].signal.aborted), true)
    await page.evaluate(() => window.calls[0].finish())
    assert.equal(await page.locator('#query').inputValue(), 'deploy')
    assert.equal(await page.locator('#query:focus').count(), 1)
    assert.equal(await page.locator('article, .loading, .summary').count(), 0)
  })

  for (const switchScope of [false, true]) await t.test(switchScope
    ? 'changing workspace rejects both late lines from the previous workspace'
    : 'a new search supersedes a partial result even when the earlier response fails', async t => {
    const { page, search, cards } = await open(t)
    await search('old')
    if (switchScope) {
      await page.locator('#workspace').selectOption('boreal')
      assert.equal(await page.locator('#query').inputValue(), '')
    } else {
      await page.evaluate(() => window.calls[0].lead())
      await cards.waitFor()
    }
    await search('fresh')
    assert.equal(await cards.count(), 0)
    assert.deepEqual(await page.evaluate(() => window.calls.map(c => c.signal.aborted)), [true, false])
    await page.evaluate(() => {
      window.calls[1].lead()
      window.calls[1].finish()
    })
    await page.locator('article .tinted').waitFor()
    if (switchScope) {
      await page.evaluate(() => window.calls[0].lead())
      assert.equal(await page.locator('article').count(), 1)
      await page.evaluate(() => window.calls[0].finish())
    } else await page.evaluate(() => window.calls[0].disconnect())
    assert.deepEqual(await cards.allTextContents(), [switchScope ? 'fresh in boreal' : 'fresh in atlas'])
    assert.equal(await page.locator('article .forget').count(), 1)
  })

  await t.test('a dropped stream clears the excerpt and a retry honors a removed source', async t => {
    const { page, search, cards } = await open(t)
    await search('rule')
    await page.evaluate(() => window.calls[0].lead())
    await cards.waitFor()
    await page.evaluate(() => window.calls[0].disconnect())
    await page.locator('.empty button').waitFor()
    assert.equal(await cards.count(), 0)
    await page.locator('.empty button').click()
    await page.evaluate(() => window.calls[1].lead())
    await cards.waitFor()
    await page.evaluate(() => window.calls[1].finish({ remove: true }))
    await page.locator('.summary').waitFor()
    assert.equal(await page.locator('article, .loading').count(), 0)
  })

  await t.test('leaving a partial search clears the preview even after returning to the tab', async t => {
    const { page, search, cards } = await open(t)
    await search('draft')
    await page.evaluate(() => window.calls[0].lead())
    await cards.waitFor()
    await page.locator('#memories').click()
    await page.locator('.filters').waitFor()
    assert.equal(await page.evaluate(() => window.calls[0].signal.aborted), true)
    await page.evaluate(() => window.calls[0].finish())
    assert.equal(await page.locator('.filters').count(), 1)
    await page.locator('#sessions').click()
    assert.equal(await page.locator('article, .summary, .loading').count(), 0)
  })

  await t.test('canceling pagination keeps the current results and their next-page reference', async t => {
    const { page, search, cards } = await open(t)
    await search('policy')
    await page.evaluate(() => {
      window.calls[0].lead()
      window.calls[0].finish({ next: 'second-page' })
    })
    await page.locator('.more').click()
    await page.locator('.loading button').click()
    assert.equal(await page.evaluate(() => window.calls[1].signal.aborted), true)
    await page.evaluate(() => window.calls[1].finish())
    assert.deepEqual(await cards.allTextContents(), ['policy in atlas'])
    await page.locator('.more').click()
    assert.equal(await page.evaluate(() => window.calls[2].page), 'second-page')
    await page.evaluate(() => window.calls[2].finish())
    await page.locator('.summary').waitFor()
    assert.equal(await page.locator('.more').count(), 0)
    assert.deepEqual(await cards.allTextContents(), ['policy in atlas'])
  })
})
