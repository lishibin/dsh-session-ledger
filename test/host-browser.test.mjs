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

function panel(progressive) {
  return `
    <select id="workspace"><option>workspace-00</option></select>
    <form id="search"><input id="query"><button>Search</button></form>
    <article hidden>
      <div class="ref"><bdi>session-00000</bdi></div>
      <p class="excerpt">Review the deployment policy for session-00000-1.</p>
      <button class="open">Open</button>
    </article>
    <script>
      document.querySelector('form').onsubmit = async event => {
        event.preventDefault()
        parent.searches++
        // Start both cases at the same point relative to the observer.
        while (!event.submitter.readTiming) await new Promise(requestAnimationFrame)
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
      if (progressive) assert.ok(sample.clickToVisibleMs < dismissed)
      else assert.equal(sample.clickToPageMs, sample.clickToVisibleMs)
    })
  }
})
