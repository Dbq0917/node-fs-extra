'use strict'

const os = require('os')

// https://github.com/jprichardson/node-fs-extra/issues/1056
// Performing parallel operations on each item of an async iterator is
// surprisingly hard; you need to have handlers in place to avoid getting an
// UnhandledPromiseRejectionWarning.
// NOTE: This function does not presently handle return values, only errors
function defaultConcurrency () {
  const cpuCount = typeof os.availableParallelism === 'function'
    ? os.availableParallelism()
    : os.cpus().length
  return Math.max(1, Math.min(64, (cpuCount || 4) * 4))
}

function normalizeConcurrency (concurrency) {
  if (concurrency === undefined || concurrency === null) return defaultConcurrency()
  const value = Number(concurrency)
  if (!Number.isSafeInteger(value) || value <= 0) return defaultConcurrency()
  return Math.min(value, 1024)
}

async function asyncIteratorConcurrentProcess (iterator, fn, concurrency) {
  const items = []
  for await (const item of iterator) {
    items.push(item)
  }

  const limit = Math.min(normalizeConcurrency(concurrency), items.length)
  const errors = []
  let nextIndex = 0

  async function worker () {
    while (nextIndex < items.length) {
      const index = nextIndex
      nextIndex += 1
      try {
        await fn(items[index], index)
      } catch (err) {
        errors.push(err ?? new Error('unknown error'))
      }
    }
  }

  await Promise.all(Array.from({ length: limit }, () => worker()))

  if (errors.length > 0) throw errors[0]
}

module.exports = {
  asyncIteratorConcurrentProcess,
  normalizeCopyConcurrency: normalizeConcurrency
}
