import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'

const { chromium } = createRequire(import.meta.url)(process.env.DSH_PLAYWRIGHT_PATH || 'playwright')
const captures = process.env.LEDGER_SCREENSHOTS
export const indexPatch = "- id: session-query-sqlite\n  config:\n    path: ':memory:'\n    openAt: first-search\n"

export async function snapshot(page, name) {
  if (!captures) return
  await mkdir(captures, { recursive: true })
  await page.screenshot({ path: join(captures, name + '.png'), animations: 'disabled' })
}

export async function openPanel(page, url) {
  await page.goto(url, { waitUntil: 'domcontentloaded' })
  const consent = page.getByRole('button', { name: /^(继续|Continue|我已了解|我知道了)$/ }).first()
  // Recent Hosts can show the preview notice after the panel is visible.
  await page.addLocatorHandler(consent, async () => { await consent.click() })
  await page.getByText(/^(插件|Plugins)$/).first().waitFor({ timeout: 18000 })
  // The optional account prompt can arrive even after the panel has opened.
  const prompt = page.getByRole('button', { name: /API Key/i }).first()
  await page.addLocatorHandler(prompt, async () => {
    // The ledger search input may still own focus. A page-wide Escape
    // would clear its value before the first submit.
    await prompt.press('Escape')
  })
  const entry = page.getByText(/^(记忆账本|Session Ledger)$/).first()
  if (!(await entry.isVisible())) await page.getByText(/^(更多|More)$/).first().click()
  await entry.click()
  return page.frameLocator('iframe[title="记忆账本"], iframe[title="Session Ledger"]')
}

export function launchBrowser() {
  return chromium.launch({ headless: true, executablePath: process.env.DSH_CHROME_PATH || undefined })
}

export async function exercise(url, phase) {
  const restart = phase !== 'fresh'
  const browser = await launchBrowser()
  const page = await browser.newPage({
    locale: restart ? 'en-US' : 'zh-CN', viewport: { width: 1280, height: 820 }, colorScheme: restart ? 'dark' : 'light',
  })
  const errors = []
  page.setDefaultTimeout(12000)
  page.on('pageerror', error => errors.push(error.message))
  page.on('response', res => {
    if (res.url().includes('/dsh-session-ledger/') && res.status() >= 400) errors.push('Ledger HTTP ' + res.status())
  })
  let stage = 'opening the sidebar'
  try {
    const panel = await openPanel(page, url)
    const select = panel.locator('#workspace')
    const frame = page.locator('iframe[title="记忆账本"], iframe[title="Session Ledger"]')
    const click = selector => panel.locator(selector).click()
    const visible = selector => panel.locator(selector).first().waitFor({ state: 'visible' })
    const memory = 'Keep the previous Atlas image for 48 hours.'
    stage = 'workspace selection'
    await select.selectOption({ label: 'Atlas' })
    await visible('.empty')
    if (phase === 'reindex') {
      stage = 'verifying the block after rebuilding the Host index'
      await panel.locator('#query').fill('deployments')
      await click('#search button')
      await visible('.summary')
      assert.match(await panel.locator('.summary').innerText(), /Most relevant first|按相关度排序/)
      assert.equal(await panel.locator('article').count(), 0)
      await click('#memories')
      await visible('.filters')
      assert.equal(await panel.locator('article').count(), 0)
      await click('#candidateSources')
      await visible('.source-heading')
      await visible('.empty')
      assert.equal(await panel.locator('article').count(), 0)
      assert.ok(!errors.some(message => message.startsWith('Ledger HTTP ')), 'Ledger route failed')
      console.log('Web reindex passed: Harness still finds the event, Ledger hides it and linked drafts and memories stay gone.')
      return
    }
    await snapshot(page, restart ? 'restart' : 'home')
    if (!process.env.LEDGER_UPGRADE_FROM || restart) {
      stage = 'canceling a slow search without discarding the query'
      // Submit and cancel within one task, before this tiny fixture can
      // respond. The following real search must still be usable.
      const canceled = await panel.locator('#query').evaluate(input => {
        input.value = 'deployments'
        input.form.requestSubmit()
        const stop = document.querySelector('#content .loading button')
        if (!stop) throw new Error('Search has no cancel action')
        stop.click()
        return { focused: document.activeElement === input, query: input.value, label: stop.textContent }
      })
      assert.equal(canceled.focused, true)
      assert.equal(canceled.query, 'deployments')
      assert.match(canceled.label, /^(取消搜索|Cancel search)$/)
      await visible('.empty')
    }
    if (!restart) {
      stage = 'empty results'
      await panel.locator('#query').fill('no-such-message')
      await click('#search button')
      await visible('.summary')
      assert.equal(await panel.locator('article').count(), 0)
    }
    stage = 'search'
    await panel.locator('#query').fill('deployments')
    await click('#search button')
    await visible('article')
    const results = await panel.locator('#content').innerText()
    assert.match(results, /Atlas release checklist/)
    assert.match(results, /atlas-release/)
    assert.doesNotMatch(results, /Boreal/i)
    if (restart) {
      assert.match(results, /Most relevant first|按相关度排序/)
    } else {
      assert.match(results, /未启用全文索引|Full-text index off/)
    }
    await snapshot(page, restart ? 'indexed' : 'results')
    if (!restart) {
      stage = 'narrow panel layout'
      await frame.evaluate(node => { node.style.width = '360px' })
      assert.equal(await panel.locator('html').evaluate(html => html.scrollWidth <= html.clientWidth), true)
      await snapshot(page, 'narrow')
      if (!process.env.LEDGER_UPGRADE_FROM) {
        stage = 'canceling a narrow source review with no linked records'
        await click('article .forget')
        await visible('dialog .impact')
        assert.equal(await panel.locator('dialog').evaluate(node => node.scrollWidth <= node.clientWidth), true)
        await snapshot(page, 'forget-narrow')
        await click('footer button:first-child')
        await panel.locator('dialog').waitFor({ state: 'hidden' })
      }
      await frame.evaluate(node => { node.style.width = '100%' })
      stage = 'canceling a preview'
      await click('.tinted')
      await click('footer .primary')
      await visible('dialog .text')
      await page.keyboard.press('Escape')
      await panel.locator('dialog').waitFor({ state: 'hidden' })
      await click('#memories')
      await visible('.filters')
      assert.equal(await panel.locator('article').count(), 0)
      if (!process.env.LEDGER_UPGRADE_FROM) {
        stage = 'reviewing a canceled draft without saved memories'
        await click('#candidateSources')
        await visible('.retained')
        assert.match(await panel.locator('.retained strong').innerText(), /1.*0/)
        assert.match(await panel.locator('.retained').innerText(), /atlas-release/)
        await snapshot(page, 'candidate-sources')
        await frame.evaluate(node => { node.style.width = '360px' })
        assert.equal(await panel.locator('html').evaluate(html => html.scrollWidth <= html.clientWidth), true)
        await snapshot(page, 'candidate-narrow')
        await click('.retained .forget')
        await visible('dialog .impact')
        assert.match(await panel.locator('dialog .impact').innerText(), /1.*0/)
        await page.keyboard.press('Escape')
        await panel.locator('dialog').waitFor({ state: 'hidden' })
        await frame.evaluate(node => { node.style.width = '100%' })
        await select.selectOption({ label: 'Boreal' })
        await visible('.empty')
        assert.doesNotMatch(await panel.locator('#content').innerText(), /atlas-release/)
        await select.selectOption({ label: 'Atlas' })
        await visible('.retained')
      }
      await click('#sessions')
      if (!process.env.LEDGER_UPGRADE_FROM) {
        // Changing workspaces clears both the prior query and its results.
        assert.equal(await panel.locator('#query').inputValue(), '')
        await panel.locator('#query').fill('deployments')
        await click('#search button')
      }
      stage = 'saving an edited draft'
      await click('.tinted')
      await panel.locator('textarea').fill(memory)
      await panel.locator('dialog select').selectOption('workflow-rule')
      await click('footer .primary')
      await visible('dialog .text')
      assert.equal(await panel.locator('dialog .text').innerText(), memory)
      await snapshot(page, 'review')
      await click('footer .primary')
    } else {
      stage = 'recovering memory'
      await click('#memories')
    }
    await visible('article .active')
    assert.equal(await panel.locator('article .text').innerText(), memory)
    await click('summary')
    assert.match(await panel.locator('article blockquote').innerText(), /atlas-release/)
    await panel.locator('dialog blockquote').waitFor({ state: 'detached' })
    await snapshot(page, restart ? 'restored' : 'saved')
    if (!restart && !process.env.LEDGER_UPGRADE_FROM) {
      stage = 'reviewing source removal in the current locale'
      await click('article blockquote .forget')
      await visible('dialog .impact')
      await snapshot(page, 'forget-zh')
      await click('footer button:first-child')
      await panel.locator('dialog').waitFor({ state: 'hidden' })
      assert.equal(await panel.locator('article .text').innerText(), memory)
    }
    stage = 'checking workspace isolation'
    await select.selectOption({ label: 'Boreal' })
    await visible('.filters')
    assert.equal(await panel.locator('article').count(), 0)
    await select.selectOption({ label: 'Atlas' })
    await visible('article .active')
    if (!restart) {
      stage = 'opening the original conversation'
      await click('summary')
      await click('article .open')
      await page.getByText(/For Atlas deployments, keep the previous image/).first().waitFor()
      await snapshot(page, 'original')
    } else {
      stage = 'canceling a source forget from a saved memory'
      await click('summary')
      await click('blockquote .forget')
      await visible('dialog .impact')
      assert.match(await panel.locator('dialog blockquote').innerText(), /atlas-release/)
      assert.equal(await panel.locator('footer button:first-child').evaluate(node => node === document.activeElement), true)
      await snapshot(page, 'forget-review')
      await page.keyboard.press('Escape')
      await panel.locator('dialog').waitFor({ state: 'hidden' })
      await visible('article .active')
      stage = 'revoking'
      await click('.actions button:first-child')
      await click('footer button:first-child')
      await visible('article .active')
      await click('.actions button:first-child')
      await click('footer .destructive')
      await visible('article .revoked')
      await snapshot(page, 'revoked')
      stage = 'deleting'
      await click('button.danger')
      await page.keyboard.press('Escape')
      await visible('article .revoked')
      await click('button.danger')
      await click('footer .destructive')
      await visible('.empty')
      await click('.refresh')
      await visible('.filters')
      assert.equal(await panel.locator('article').count(), 0)
      stage = 'forgetting a retained draft source after ordinary deletion'
      await click('#candidateSources')
      await visible('.retained')
      assert.equal(await panel.locator('.retained').count(), 1)
      assert.match(await panel.locator('.retained strong').innerText(), /2.*1.*1.*(cleared|已清空)/)
      assert.ok(!(await panel.locator('.retained').innerText()).includes(memory))
      await snapshot(page, 'candidate-restart')
      await click('.retained .forget')
      await visible('dialog .impact')
      assert.match(await panel.locator('dialog .impact').innerText(), /2.*1/)
      assert.match(await panel.locator('dialog .hint').first().innerText(), /already cleared|已清空/)
      assert.match(await panel.locator('dialog .hint').last().innerText(), /omit the message text|不含原文/)
      await snapshot(page, 'forget-cleared')
      await click('footer .destructive')
      await visible('#notice')
      await visible('.source-heading')
      await visible('.empty')
      assert.equal(await panel.locator('article').count(), 0)
      stage = 'verifying the forgotten address in both workspaces'
      await click('#sessions')
      await panel.locator('#query').fill('deployments')
      await click('#search button')
      await visible('.summary')
      assert.equal(await panel.locator('article').count(), 0)
      await select.selectOption({ label: 'Boreal' })
      await panel.locator('#query').fill('deployments')
      await click('#search button')
      await visible('article')
      assert.match(await panel.locator('article').first().innerText(), /Boreal/i)
    }
    assert.ok(!errors.some(message => message.startsWith('Ledger HTTP ')), 'Ledger route failed')
    console.log(restart ? 'Web restart passed: index search, restored source, revoke, delete and scoped forgetting.'
      : 'Web first boot passed: scoped scan, cancel, explicit save, isolation and original session navigation.')
  } catch (error) {
    await snapshot(page, 'failed').catch(() => {})
    const frames = await Promise.all(page.frames().map(frame => frame.locator('body').innerText({ timeout: 1500 }).catch(() => '')))
    throw new Error([stage, error.message, ...errors.slice(-3), ...frames.map(s => s.slice(0, 460))].join('\n'))
  } finally {
    await browser.close()
  }
}
