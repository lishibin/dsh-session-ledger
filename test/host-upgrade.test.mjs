import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkUpgradeSource } from '../scripts/web-profile.mjs'

test('Web upgrade smoke accepts the two published sources and checks what the Host installed', () => {
  checkUpgradeSource('dsh-session-ledger@0.2.0', '0.2.0', '0.2.1')
  checkUpgradeSource('dsh-session-ledger@0.2.1', '0.2.1', '0.3.0-ci.0')
  checkUpgradeSource('/fixture/prior.tgz', '0.2.1', '0.3.0')
  assert.throws(() => checkUpgradeSource('dsh-session-ledger@0.2.1', '0.2.0', '0.3.0'), /requested source/)
  assert.throws(() => checkUpgradeSource('/fixture/prior.tgz', '0.1.0', '0.3.0'), /Unexpected upgrade source/)
  assert.throws(() => checkUpgradeSource('/fixture/prior.tgz', '0.2.1', '0.2.1'), /distinct target/)
})
