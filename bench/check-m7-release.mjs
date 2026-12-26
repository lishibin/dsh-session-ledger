import { readFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { reviewRelease } from './host/release.mjs'

const { values } = parseArgs({ options: {
  archive: { type: 'string' }, report: { type: 'string' },
  plugin: { type: 'string' }, host: { type: 'string' },
} })
if (!values.archive || !values.report || !values.plugin || !values.host) {
  throw new Error('Expected --archive <tgz> --report <json> --plugin <version> --host <version>')
}
const report = JSON.parse(await readFile(values.report, 'utf8'))
const archive = await readFile(values.archive)
const summary = reviewRelease(report, { archive, plugin: values.plugin, host: values.host })
console.log('M7 Web report passed for', values.plugin, 'on DSH', values.host, {
  packageSha256: report.packageSha256, generatedAt: report.generatedAt,
  restarts: report.restarts.length, browserRestarts: report.browserRestarts.samples.length,
  firstWebP95: summary.firstWebMs.p95, firstEvidenceP95: summary.firstEvidenceMs.p95,
  firstVisibleP95: summary.firstVisibleMs.p95, memoryP95: summary.memoryMs.p95,
})
