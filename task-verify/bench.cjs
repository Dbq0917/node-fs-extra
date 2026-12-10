#!/usr/bin/env node
'use strict'

const fs = require('fs')
const path = require('path')
const { performance } = require('perf_hooks')
const fse = require(path.join(__dirname, '..', 'lib'))

const argv = process.argv.slice(2)
const items = Number(process.env.FSE_BENCH_ITEMS || 3000)
const fileBytes = Number(process.env.FSE_BENCH_FILE_MB || 1) * 1024 * 1024
const rounds = Number(process.env.FSE_BENCH_ROUNDS || 1)
const concurrency = process.env.FSE_COPY_CONCURRENCY
  ? Number(process.env.FSE_COPY_CONCURRENCY)
  : undefined
const strict = argv.includes('--strict')
const timeLimitMs = Number(process.env.FSE_PERF_LIMIT_MS || 1250)
const memoryLimitMb = Number(process.env.FSE_MEM_LIMIT_MB || 150)
const root = process.env.FSE_BENCH_ROOT || path.join(require('os').tmpdir(), 'fse-extra-copy-bench')
const src = path.join(root, 'src')

function ensureFixture () {
  fs.mkdirSync(root, { recursive: true })
  const firstFile = path.join(src, 'item-00000.bin')
  const dangling = path.join(src, 'dangling-link')
  let reusable = false

  try {
    reusable =
      fs.readdirSync(src).length === items + 1 &&
      fs.statSync(firstFile).size === fileBytes &&
      fs.lstatSync(dangling).isSymbolicLink()
  } catch {
    reusable = false
  }

  if (reusable) return

  fs.rmSync(src, { recursive: true, force: true })
  fs.mkdirSync(src, { recursive: true })
  const block = Buffer.allocUnsafe(fileBytes)

  for (let index = 0; index < items; index += 1) {
    block.fill((index * 37 + 11) & 0xff)
    const file = path.join(src, `item-${String(index).padStart(5, '0')}.bin`)
    fs.writeFileSync(file, block)
    fs.chmodSync(file, 0o600)
  }
  fs.symlinkSync('missing-dangling-target', dangling)
}

async function runRound (roundIndex) {
  const dest = path.join(root, `dest-${process.pid}-${roundIndex}`)
  fs.rmSync(dest, { recursive: true, force: true })

  let peakRss = process.memoryUsage().rss
  const sampler = setInterval(() => {
    peakRss = Math.max(peakRss, process.memoryUsage().rss)
  }, 2)

  const started = performance.now()
  try {
    await fse.copy(src, dest, {
      overwrite: true,
      ...(concurrency ? { concurrency } : {})
    })
  } finally {
    clearInterval(sampler)
  }
  const elapsedMs = performance.now() - started

  if (global.gc) global.gc()

  const entries = fs.readdirSync(dest, { withFileTypes: true })
  const regular = entries.filter(entry => entry.isFile()).length
  const links = entries.filter(entry => entry.isSymbolicLink()).length
  const mode = fs.lstatSync(path.join(dest, 'item-00000.bin')).mode & 0o777
  const danglingOk = fs.lstatSync(path.join(dest, 'dangling-link')).isSymbolicLink()
  const result = {
    round: roundIndex + 1,
    elapsedMs: Number(elapsedMs.toFixed(2)),
    peakRssMb: Number((peakRss / 1024 / 1024).toFixed(1)),
    entries: entries.length,
    regular,
    links,
    mode: mode.toString(8),
    danglingOk
  }

  fs.rmSync(dest, { recursive: true, force: true })
  return result
}

async function main () {
  ensureFixture()
  const samples = []
  for (let index = 0; index < rounds; index += 1) {
    const sample = await runRound(index)
    samples.push(sample)
    console.log(JSON.stringify(sample))
  }

  const best = samples.reduce((a, b) => (a.elapsedMs <= b.elapsedMs ? a : b))
  const peakRssMb = Math.max(...samples.map(sample => sample.peakRssMb))
  const summary = {
    items,
    fileMb: fileBytes / 1024 / 1024,
    concurrency: concurrency || 'adaptive(<=64)',
    bestElapsedMs: best.elapsedMs,
    peakRssMb,
    timeLimitMs,
    memoryLimitMb,
    correctnessOk: best.entries === items + 1 &&
      best.regular === items &&
      best.links === 1 &&
      best.mode === '600' &&
      best.danglingOk
  }
  console.log(`SUMMARY ${JSON.stringify(summary)}`)

  if (strict) {
    const failures = []
    if (!summary.correctnessOk) failures.push('copy result failed correctness checks')
    if (best.elapsedMs > timeLimitMs) failures.push(`best time ${best.elapsedMs}ms > ${timeLimitMs}ms`)
    if (peakRssMb > memoryLimitMb) failures.push(`peak RSS ${peakRssMb}MB > ${memoryLimitMb}MB`)
    if (failures.length > 0) {
      console.log(`BENCH FAIL: ${failures.join('; ')}`)
      process.exit(1)
    }
    console.log('BENCH OK')
  }
}

main().catch(error => {
  console.error(error)
  process.exit(1)
})
