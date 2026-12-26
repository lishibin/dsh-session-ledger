import assert from 'node:assert/strict'
import { test } from 'node:test'
import { restartQuery } from '../bench/host/fixture.mjs'

// launchBrowser also supports Playwright's own Chromium when no system
// Chrome path is configured, as in the fallback step in CI.
const browserConfigured = Boolean(process.env.DSH_PLAYWRIGHT_PATH)

// Both documents are served from the route below. The same prompt handler
// as the real Web smoke must dismiss this top-level modal with Escape.
const host = `
  <button>Plugins</button><button>Session Ledger</button>
  <iframe title="Session Ledger" src="/panel" style="width:760px;height:480px;border:0"></iframe>
  <dialog><button>Set API Key</button></dialog>
  <script>
    window.searches = 0
    document.querySelector('dialog').addEventListener('cancel', () => {
      const frame = document.querySelector('iframe').contentWindow
      window.dismissed = frame.performance.now() - frame.performance.getEntriesByName('ledger-search')[0].startTime
    })
  </script>`

const panelControls = `
    <select id="workspace"><option>workspace-00</option></select>
    <form id="search"><input id="query"><button>Search</button></form>
    <article hidden>
      <div class="ref"><bdi>session-00000</bdi></div>
      <p class="excerpt">Review the deployment policy for session-00000-1.</p>
      <button class="open">Open</button>
    </article>`

function panel(progressive, requests = 0) {
  return panelControls + `<script>
      document.querySelector('form').onsubmit = async event => {
        event.preventDefault()
        parent.searches++
        // Start both cases at the same point relative to the observer.
        while (!event.submitter.readTiming) await new Promise(requestAnimationFrame)
        for (let i = 0; i < ${requests}; i++) {
          await (await fetch('/dsh-session-ledger/api?private-query=' + i, { method: 'POST' })).text()
        }
        const card = document.querySelector('article')
        if (${progressive}) {
          card.hidden = false
          for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame)
        }
        parent.document.querySelector('dialog').showModal()
        card.hidden = false
        card.insertAdjacentHTML('beforeend', '<button class="forget">Forget</button><button class="tinted">Save</button>')
        card.insertAdjacentHTML('afterend', '<div class="summary">Most relevant first</div>')
      }
    </script>`
}

test('M7 only times unobstructed results after one submit', { skip: !browserConfigured }, async t => {
  const { launchBrowser } = await import('../scripts/web-smoke.mjs')
  const { firstResult } = await import('../bench/host/browser.mjs')
  const browser = await launchBrowser()
  t.after(() => browser.close())
  for (const progressive of [false, true]) {
    await t.test(progressive ? 'prompt after the first source' : 'prompt before the first source', async t => {
      const page = await browser.newPage()
      t.after(() => page.close())
      page.setDefaultTimeout(5000)
      await page.route('http://ledger.test/**', route => route.fulfill({
        contentType: 'text/html',
        body: route.request().url().endsWith('/panel') ? panel(progressive) : host,
      }))
      const { sample } = await firstResult(page, 'http://ledger.test/', performance.now(), restartQuery(0))
      const { searches, dismissed } = await page.evaluate(() => ({
        searches: window.searches, dismissed: window.dismissed,
      }))
      assert.equal(searches, 1)
      assert.ok(sample.armedToClickMs >= 0)
      assert.equal(sample.coveredByHost, true)
      assert.ok(dismissed > 0 && sample.clickToPageMs >= dismissed)
      assert.equal(sample.responseStartMs, null)
      assert.ok(sample.submitMs >= 0 && sample.submitMs <= sample.panelReadyMs)
      if (progressive) {
        assert.ok(sample.clickToVisibleMs < dismissed)
        assert.equal(sample.obscuredFrames, 0)
        assert.equal(sample.panelReadyMs, sample.clickToVisibleMs)
      } else {
        assert.ok(sample.obscuredFrames > 0)
        assert.ok(sample.panelReadyMs < sample.clickToVisibleMs)
        assert.equal(sample.clickToPageMs, sample.clickToVisibleMs)
      }
    })
  }
  for (const count of [1, 2]) await t.test('resource timing for ' + count + ' API request(s)', async t => {
    const page = await browser.newPage()
    t.after(() => page.close())
    page.setDefaultTimeout(5000)
    let seen = 0
    await page.route('http://ledger.test/**', route => {
      const path = new URL(route.request().url()).pathname
      if (path === '/dsh-session-ledger/api') {
        seen++
        return route.fulfill({ body: 'private-response' })
      }
      return route.fulfill({ contentType: 'text/html', body: path === '/panel' ? panel(false, count) : host })
    })
    const { sample } = await firstResult(page, 'http://ledger.test/', performance.now(), restartQuery(0))
    assert.equal(seen, count)
    assert.doesNotMatch(JSON.stringify(sample), /ledger\.test|private-|session-00000|deployment/)
    if (count === 1) {
      assert.ok(Number.isFinite(sample.responseStartMs))
      assert.ok(sample.submitMs <= sample.responseStartMs && sample.responseStartMs <= sample.panelReadyMs)
    } else assert.equal(sample.responseStartMs, null)
  })
})

// The clock jumps only in these synthetic pages. This exercises the
// timeout path without waiting 30 s for each forced failure.
test('M7 describes blocked results without disclosing panel contents', { skip: !browserConfigured }, async t => {
  const { launchBrowser } = await import('../scripts/web-smoke.mjs')
  const { firstResult } = await import('../bench/host/browser.mjs')
  const browser = await launchBrowser()
  t.after(() => browser.close())
  const fixtures = [
    ['first visible but page incomplete', `
        document.querySelector('.summary').remove()
      `, ['visible', 'visible', 'visible'], true],
    ['empty target', `
        card.querySelector('.open').style = 'width:0;border:0;padding:0;overflow:hidden'
      `, ['visible', 'visible', 'empty']],
    ['partial card', `
        card.querySelector('.ref').remove()
        card.querySelector('.excerpt').style.visibility = 'hidden'
        card.querySelector('.open').style.transform = 'translateY(600px)'
      `, ['hidden', 'missing', 'clipped']],
    ['panel obstruction', `
        card.insertAdjacentHTML('afterend', '<div style="position:fixed;inset:0;z-index:10"></div>')
      `, ['panel-obscured', 'panel-obscured', 'panel-obscured']],
    ['host obstruction', `
        parent.document.body.insertAdjacentHTML('beforeend', '<div style="position:fixed;inset:0;z-index:10"></div>')
      `, ['host-obscured', 'host-obscured', 'host-obscured']],
    ['persistent Host prompt', `
        parent.document.body.insertAdjacentHTML('beforeend', '<div style="position:fixed;inset:0;z-index:10">private-prompt</div>')
        frameElement.inert = true
      `, ['host-obscured', 'host-obscured', 'host-obscured'], false, 'host-prompt'],
    ['hidden frame', `
        frameElement.style.opacity = '0'
      `, ['frame-hidden', 'frame-hidden', 'frame-hidden']],
  ]
  for (const [label, setup, expected, firstSeen = false, stage = 'observation'] of fixtures) await t.test(label, async t => {
    const page = await browser.newPage()
    t.after(() => page.close())
    page.setDefaultTimeout(5000)
    const body = panelControls + `<script>
      document.querySelector('form').onsubmit = async event => {
        event.preventDefault()
        parent.searches++
        const card = document.querySelector('article')
        card.hidden = false
        card.querySelector('.excerpt').textContent = 'private-excerpt'
        card.insertAdjacentHTML('afterend', '<div class="summary">Most relevant first</div>')
        ${setup}
        if (${firstSeen}) {
          while (!event.submitter.readTiming) await new Promise(requestAnimationFrame)
          await event.submitter.readTiming(false, false)
        }
        if (${stage === 'host-prompt'}) {
          // Set the short trial budget before the very first frame can see the overlay.
          const start = performance.getEntriesByName('ledger-search')[0].startTime
          performance.now = () => start + 29900
        } else {
          const now = performance.now.bind(performance)
          performance.now = () => now() + 31000
        }
      }
    </script>`
    await page.route('http://ledger.test/**', route => route.fulfill({
      contentType: 'text/html', body: route.request().url().endsWith('/panel') ? body : host,
    }))
    const start = performance.now()
    await assert.rejects(firstResult(page, 'http://ledger.test/', start, restartQuery(0)), error => {
      const raw = error.message.match(/Source visibility timed out (\{[^\n]+\})/)?.[1]
      assert.ok(raw, 'Missing timeout diagnostic')
      assert.doesNotMatch(error.message, /private-excerpt|private-prompt|ledger\.test|session-00000|workspace-00|deployment/)
      const state = JSON.parse(raw)
      assert.equal(state.stage, stage)
      assert.equal(state.submitted, 1)
      assert.equal(state.articles, 1)
      const detail = state.atTimeout
      assert.equal(detail.inert, stage === 'host-prompt')
      assert.equal(detail.firstSeen, firstSeen)
      assert.equal(detail.summary, !firstSeen)
      assert.deepEqual([detail.excerpt, detail.reference, detail.open], expected)
      return true
    })
    assert.equal(await page.evaluate(() => window.searches), 1)
  })
})
