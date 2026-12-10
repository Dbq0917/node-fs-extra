#!/usr/bin/env node
'use strict'

const fs = require('fs')
const os = require('os')
const path = require('path')
const fse = require(path.join(__dirname, '..', 'lib'))

const root = process.env.FSE_ACCEPT_ROOT || fs.mkdtempSync(path.join(os.tmpdir(), 'fse-copy-accept-'))
const stressIterations = Number(process.env.FSE_STRESS_ITERATIONS || 0)
const results = []

function check (name, condition, detail = '') {
  results.push({ name, ok: Boolean(condition) })
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${name}${detail ? `  -- ${detail}` : ''}`)
}

function remove (target) {
  fs.rmSync(target, { recursive: true, force: true })
}

function createRaceTree (src) {
  fs.mkdirSync(path.join(src, 'nested'), { recursive: true })

  for (let index = 0; index < 64; index += 1) {
    const file = path.join(src, `file-${String(index).padStart(4, '0')}.dat`)
    fs.writeFileSync(file, Buffer.from(`payload-${index}`))
    fs.chmodSync(file, 0o600)
  }

  const nestedFile = path.join(src, 'nested', 'nested.txt')
  fs.writeFileSync(nestedFile, 'nested payload')
  fs.chmodSync(nestedFile, 0o600)
  fs.symlinkSync('missing-dangling-target', path.join(src, 'dangling-link'))
}

async function copySix (src, dest) {
  return Promise.allSettled(Array.from({ length: 6 }, () => fse.copy(src, dest, { overwrite: true })))
}

function rejectedCount (outcomes) {
  return outcomes.filter(outcome => outcome.status === 'rejected').length
}

async function main () {
  fs.mkdirSync(root, { recursive: true })
  console.log(`root=${root}`)

  const raceSrc = path.join(root, 'race-src')
  const raceDest = path.join(root, 'race-dest')
  createRaceTree(raceSrc)

  const firstWave = await copySix(raceSrc, raceDest)
  check('six concurrent copies to a missing destination all resolve', rejectedCount(firstWave) === 0,
    JSON.stringify(firstWave.filter(o => o.status === 'rejected').map(o => o.reason?.code)))

  for (let wave = 0; wave < 2; wave += 1) {
    const outcomes = await copySix(raceSrc, raceDest)
    check(`six concurrent copies to an existing destination (wave ${wave + 1}) all resolve`,
      rejectedCount(outcomes) === 0)
  }

  const sourceCount = fs.readdirSync(raceSrc).length
  const destEntries = fs.readdirSync(raceDest, { withFileTypes: true })
  check('race destination keeps every source entry', destEntries.length === sourceCount,
    `source=${sourceCount} destination=${destEntries.length}`)
  check('dangling symlink is copied as a symlink',
    fs.lstatSync(path.join(raceDest, 'dangling-link')).isSymbolicLink() &&
    fs.readlinkSync(path.join(raceDest, 'dangling-link')) === 'missing-dangling-target')
  check('source 0600 regular files land as 0600',
    (fs.lstatSync(path.join(raceDest, 'file-0000.dat')).mode & 0o777) === 0o600 &&
    (fs.lstatSync(path.join(raceDest, 'nested', 'nested.txt')).mode & 0o777) === 0o600)
  check('nested file bytes are preserved',
    fs.readFileSync(path.join(raceDest, 'nested', 'nested.txt'), 'utf8') === 'nested payload')

  const manySrc = path.join(root, 'many-src')
  const manyDest = path.join(root, 'many-dest')
  fs.mkdirSync(manySrc, { recursive: true })
  for (let index = 0; index < 3000; index += 1) {
    const file = path.join(manySrc, `item-${String(index).padStart(5, '0')}.dat`)
    fs.writeFileSync(file, Buffer.from(String(index)))
    fs.chmodSync(file, 0o600)
  }
  fs.symlinkSync('does-not-exist', path.join(manySrc, 'dangling-link'))

  await fse.copy(manySrc, manyDest, { overwrite: true })
  const manyEntries = fs.readdirSync(manyDest, { withFileTypes: true })
  check('3001 entries (3000 files plus one dangling link) are all present', manyEntries.length === 3001,
    `entries=${manyEntries.length}`)
  check('the single dangling link is not silently dropped',
    manyEntries.filter(entry => entry.isSymbolicLink()).length === 1 &&
    fs.readlinkSync(path.join(manyDest, 'dangling-link')) === 'does-not-exist')
  check('all sampled large-count files retain 0600 and content',
    [0, 1499, 2999].every(index => {
      const name = `item-${String(index).padStart(5, '0')}.dat`
      const file = path.join(manyDest, name)
      return (fs.lstatSync(file).mode & 0o777) === 0o600 &&
        fs.readFileSync(file, 'utf8') === String(index)
    }))

  const brokenSrc = path.join(root, 'broken-src')
  const brokenDest = path.join(root, 'broken-dest')
  fs.mkdirSync(brokenSrc, { recursive: true })
  fs.symlinkSync('missing-target', path.join(brokenSrc, 'broken-link'))
  let derefBrokenError = null
  try {
    await fse.copy(brokenSrc, brokenDest, { dereference: true })
  } catch (error) {
    derefBrokenError = error
  }
  check('dereferencing a dangling link still reports ENOENT', derefBrokenError?.code === 'ENOENT',
    derefBrokenError?.code || 'no error')

  const outsideTarget = path.join(root, 'outside-target')
  const derefSrc = path.join(root, 'deref-src')
  const derefDest = path.join(root, 'deref-dest')
  fs.mkdirSync(outsideTarget, { recursive: true })
  fs.writeFileSync(path.join(outsideTarget, 'outside.txt'), 'outside payload')
  fs.mkdirSync(derefSrc, { recursive: true })
  fs.symlinkSync(outsideTarget, path.join(derefSrc, 'outside-link'), 'dir')
  await fse.copy(derefSrc, derefDest, { dereference: true })
  check('dereference copies the external linked directory contents',
    fs.statSync(path.join(derefDest, 'outside-link', 'outside.txt')).isFile() &&
    fs.readFileSync(path.join(derefDest, 'outside-link', 'outside.txt'), 'utf8') === 'outside payload')

  const preserveLinkDest = path.join(root, 'preserve-link-dest')
  await fse.copy(derefSrc, preserveLinkDest)
  check('default copy preserves the external directory symlink itself',
    fs.lstatSync(path.join(preserveLinkDest, 'outside-link')).isSymbolicLink() &&
    fs.readlinkSync(path.join(preserveLinkDest, 'outside-link')) === outsideTarget)

  if (stressIterations > 0) {
    const stressSrc = path.join(root, 'stress-src')
    const stressDest = path.join(root, 'stress-dest')
    createRaceTree(stressSrc)
    const started = Date.now()
    for (let iteration = 0; iteration < stressIterations; iteration += 1) {
      await fse.copy(stressSrc, stressDest, { overwrite: true })
      if (iteration % 500 === 0) remove(stressDest)
    }
    check(`${stressIterations} repeated copies complete without failure`, true,
      `${Date.now() - started}ms`)
    check('stress destination still has all entries and 0600 mode',
      fs.readdirSync(stressDest).length === fs.readdirSync(stressSrc).length &&
      ((fs.lstatSync(path.join(stressDest, 'file-0000.dat')).mode & 0o777) === 0o600))
  }

  const failed = results.filter(result => !result.ok)
  console.log(`\nSUMMARY ${results.length - failed.length}/${results.length} checks passed`)
  if (failed.length > 0) {
    console.log(`FAILED: ${failed.map(result => result.name).join(' | ')}`)
    process.exitCode = 1
  } else {
    console.log('ACCEPTANCE OK')
  }
}

main().catch(error => {
  console.error(error)
  process.exit(1)
})
