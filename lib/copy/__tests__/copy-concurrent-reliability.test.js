'use strict'

const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const fse = require('../..')
const { asyncIteratorConcurrentProcess } = require('../../util/async')

/* global afterEach, beforeEach, describe, it */

describe('copy / concurrent destination reliability', () => {
  const TEST_DIR = path.join(os.tmpdir(), 'fs-extra', 'copy-concurrent-reliability')

  beforeEach(done => {
    fse.emptyDir(TEST_DIR, done)
  })

  afterEach(done => {
    fse.remove(TEST_DIR, done)
  })

  function createRaceFixture (src) {
    fs.mkdirSync(path.join(src, 'nested'), { recursive: true })

    for (let index = 0; index < 24; index += 1) {
      const file = path.join(src, `file-${String(index).padStart(4, '0')}.dat`)
      fs.writeFileSync(file, Buffer.from(`payload-${index}`))
      fs.chmodSync(file, 0o600)
    }

    const nestedFile = path.join(src, 'nested', 'nested.txt')
    fs.writeFileSync(nestedFile, 'nested payload')
    fs.chmodSync(nestedFile, 0o600)
    fs.symlinkSync('missing-dangling-target', path.join(src, 'dangling-link'))
  }

  async function copySixTimes (src, dest) {
    return Promise.allSettled(
      Array.from({ length: 6 }, () => fse.copy(src, dest, { overwrite: true }))
    )
  }

  it('all six concurrent copies to a new destination succeed', async () => {
    const src = path.join(TEST_DIR, 'race-src')
    const dest = path.join(TEST_DIR, 'race-dest')
    createRaceFixture(src)

    const outcomes = await copySixTimes(src, dest)
    const rejected = outcomes
      .map((outcome, index) => ({ index, outcome }))
      .filter(entry => entry.outcome.status === 'rejected')

    assert.strictEqual(rejected.length, 0, JSON.stringify(rejected, null, 2))

    const sourceEntries = fs.readdirSync(src)
    const destEntries = fs.readdirSync(dest, { withFileTypes: true })
    assert.strictEqual(destEntries.length, sourceEntries.length)
    assert.ok(destEntries.some(entry => entry.name === 'dangling-link' && entry.isSymbolicLink()))
    assert.strictEqual(fs.readlinkSync(path.join(dest, 'dangling-link')), 'missing-dangling-target')
    assert.strictEqual(fs.lstatSync(path.join(dest, 'file-0000.dat')).mode & 0o777, 0o600)
    assert.strictEqual(fs.lstatSync(path.join(dest, 'nested', 'nested.txt')).mode & 0o777, 0o600)
    assert.strictEqual(fs.readFileSync(path.join(dest, 'nested', 'nested.txt'), 'utf8'), 'nested payload')
  })

  it('keeps all six routes successful when the destination already exists', async () => {
    const src = path.join(TEST_DIR, 'existing-src')
    const dest = path.join(TEST_DIR, 'existing-dest')
    createRaceFixture(src)
    await fse.copy(src, dest, { overwrite: true })

    for (let wave = 0; wave < 3; wave += 1) {
      const outcomes = await copySixTimes(src, dest)
      const rejected = outcomes.filter(outcome => outcome.status === 'rejected')
      assert.strictEqual(rejected.length, 0, `wave ${wave}: ${JSON.stringify(rejected)}`)
      assert.strictEqual(fs.readdirSync(dest).length, fs.readdirSync(src).length)
    }
  })

  it('copies every one of 3001 entries, including the dangling symlink', async () => {
    const src = path.join(TEST_DIR, 'many-src')
    const dest = path.join(TEST_DIR, 'many-dest')
    fs.mkdirSync(src, { recursive: true })

    for (let index = 0; index < 3000; index += 1) {
      const file = path.join(src, `item-${String(index).padStart(5, '0')}.dat`)
      fs.writeFileSync(file, Buffer.from(String(index)))
      fs.chmodSync(file, 0o600)
    }
    fs.symlinkSync('does-not-exist', path.join(src, 'dangling-link'))

    await fse.copy(src, dest, { overwrite: true })

    const entries = fs.readdirSync(dest, { withFileTypes: true })
    assert.strictEqual(entries.length, 3001)
    assert.strictEqual(entries.filter(entry => entry.isFile()).length, 3000)
    assert.strictEqual(entries.filter(entry => entry.isSymbolicLink()).length, 1)
    assert.ok(fs.lstatSync(path.join(dest, 'dangling-link')).isSymbolicLink())
    assert.strictEqual(fs.readlinkSync(path.join(dest, 'dangling-link')), 'does-not-exist')
    for (const index of [0, 1499, 2999]) {
      const file = path.join(dest, `item-${String(index).padStart(5, '0')}.dat`)
      assert.strictEqual(fs.lstatSync(file).mode & 0o777, 0o600)
      assert.strictEqual(fs.readFileSync(file, 'utf8'), String(index))
    }
  })

  it('bounds the async iterator worker pool', async () => {
    let active = 0
    let maxActive = 0
    let completed = 0

    await asyncIteratorConcurrentProcess(
      Array.from({ length: 60 }, (_, index) => index),
      async () => {
        active += 1
        maxActive = Math.max(maxActive, active)
        await new Promise(resolve => setTimeout(resolve, 5))
        active -= 1
        completed += 1
      },
      4
    )

    assert.strictEqual(completed, 60)
    assert.ok(maxActive <= 4, `max active concurrency was ${maxActive}`)
  })

  it('processes the whole iterator before reporting a worker error', async () => {
    const seen = []

    await assert.rejects(
      async () => asyncIteratorConcurrentProcess([1, 2, 3], async item => {
        seen.push(item)
        if (item === 2) throw new Error('expected pool failure')
      }, 2),
      /expected pool failure/
    )

    assert.deepStrictEqual(seen.sort((a, b) => a - b), [1, 2, 3])
  })
})
