'use strict'

const crypto = require('crypto')
const nativeFs = require('fs')
const fs = require('../fs')
const path = require('path')
const { mkdirs } = require('../mkdirs')
const { pathExists } = require('../path-exists')
const { utimesMillis } = require('../util/utimes')
const stat = require('../util/stat')
const {
  asyncIteratorConcurrentProcess,
  normalizeCopyConcurrency
} = require('../util/async')

async function copyUnlocked (src, dest, opts = {}) {
  if (typeof opts === 'function') {
    opts = { filter: opts }
  }

  opts.clobber = 'clobber' in opts ? !!opts.clobber : true // default to true for now
  opts.overwrite = 'overwrite' in opts ? !!opts.overwrite : opts.clobber // overwrite falls back to clobber
  opts.concurrency = normalizeCopyConcurrency(opts.concurrency)

  // Warn about using preserveTimestamps on 32-bit node
  if (opts.preserveTimestamps && process.arch === 'ia32') {
    process.emitWarning(
      'Using the preserveTimestamps option in 32-bit node is not recommended;\n\n' +
      '\tsee https://github.com/jprichardson/node-fs-extra/issues/269',
      'Warning', 'fs-extra-WARN0001'
    )
  }

  const { srcStat, destStat } = await stat.checkPaths(src, dest, 'copy', opts)

  await stat.checkParentPaths(src, srcStat, dest, 'copy')

  const include = await runFilter(src, dest, opts)

  if (!include) return

  // check if the parent of dest exists, and create it if it doesn't exist
  const destParent = path.dirname(dest)
  const dirExists = await pathExists(destParent)
  if (!dirExists) {
    await mkdirs(destParent)
  }

  await getStatsAndPerformCopy(destStat, src, dest, opts, srcStat)
}

async function runFilter (src, dest, opts) {
  if (!opts.filter) return true
  return opts.filter(src, dest)
}

async function getStatsAndPerformCopy (destStat, src, dest, opts, providedSrcStat = null) {
  const statFn = opts.dereference ? fs.stat : fs.lstat
  const srcStat = providedSrcStat || await statFn(src)

  if (srcStat.isDirectory()) return onDir(srcStat, destStat, src, dest, opts)

  if (
    srcStat.isFile() ||
    srcStat.isCharacterDevice() ||
    srcStat.isBlockDevice()
  ) return onFile(srcStat, destStat, src, dest, opts)

  if (srcStat.isSymbolicLink()) return onLink(destStat, src, dest, opts)
  if (srcStat.isSocket()) throw new Error(`Cannot copy a socket file: ${src}`)
  if (srcStat.isFIFO()) throw new Error(`Cannot copy a FIFO pipe: ${src}`)
  throw new Error(`Unknown file: ${src}`)
}

async function onFile (srcStat, destStat, src, dest, opts) {
  if (!destStat) return copyFile(srcStat, src, dest, opts)

  if (opts.overwrite) {
    return copyFile(srcStat, src, dest, opts)
  }
  if (opts.errorOnExist) {
    throw new Error(`'${dest}' already exists`)
  }
}

async function copyFile (srcStat, src, dest, opts) {
  const srcMode = modeToNumber(srcStat.mode)
  const temporaryDest = createTemporaryPath(dest, 'file')

  try {
    await fs.copyFile(src, temporaryDest)
    if (opts.preserveTimestamps) {
      // Make sure the file is writable before setting the timestamp
      // otherwise open fails with EPERM when invoked with 'r+'
      // (through utimes call)
      if (fileIsNotWritable(srcMode)) {
        await makeFileWritable(temporaryDest, srcMode)
      }

      // Set timestamps and mode correspondingly

      // Note that The initial srcStat.atime cannot be trusted
      // because it is modified by the read(2) system call
      // (See https://nodejs.org/api/fs.html#fs_stat_time_values)
      const updatedSrcStat = await fs.stat(src)
      await utimesMillis(temporaryDest, updatedSrcStat.atime, updatedSrcStat.mtime)
    }

    await fs.chmod(temporaryDest, srcMode)
    await nativeFs.promises.rename(temporaryDest, dest)
  } catch (error) {
    await fs.unlink(temporaryDest).catch(() => {})
    throw error
  }
}

let temporaryPathCounter = 0

function createTemporaryPath (dest, kind) {
  temporaryPathCounter += 1
  const unique = `${process.pid}-${Date.now().toString(36)}-${temporaryPathCounter}-${crypto.randomBytes(6).toString('hex')}`
  return path.join(path.dirname(dest), `.${path.basename(dest)}.${kind}.${unique}.tmp`)
}

async function replaceSymlinkAtomically (resolvedSrc, dest) {
  const temporaryDest = createTemporaryPath(dest, 'link')

  try {
    await fs.symlink(resolvedSrc, temporaryDest)
    await nativeFs.promises.rename(temporaryDest, dest)
  } catch (error) {
    await fs.unlink(temporaryDest).catch(() => {})
    throw error
  }
}

function fileIsNotWritable (srcMode) {
  return (srcMode & 0o200) === 0
}

function makeFileWritable (dest, srcMode) {
  return fs.chmod(dest, srcMode | 0o200)
}

function modeToNumber (mode) {
  return typeof mode === 'bigint' ? Number(mode) : mode
}

async function onDir (srcStat, destStat, src, dest, opts) {
  // the dest directory might not exist, create it
  if (!destStat) {
    await mkdirs(dest)
  }

  // iterate through the files in the current directory to copy everything
  await asyncIteratorConcurrentProcess(await fs.opendir(src), async (item) => {
    const srcItem = path.join(src, item.name)
    const destItem = path.join(dest, item.name)

    const include = await runFilter(srcItem, destItem, opts)
    // only copy the item if it matches the filter function
    if (include) {
      const { srcStat: itemSrcStat, destStat: itemDestStat } = await stat.checkPaths(srcItem, destItem, 'copy', opts)
      // If the item is a copyable file, `getStatsAndPerformCopy` will copy it
      // If the item is a directory, `getStatsAndPerformCopy` will call `onDir` recursively
      await getStatsAndPerformCopy(itemDestStat, srcItem, destItem, opts, itemSrcStat)
    }
  }, opts.concurrency)

  if (!destStat) {
    await fs.chmod(dest, modeToNumber(srcStat.mode))
  }
}

async function onLink (destStat, src, dest, opts) {
  let resolvedSrc = await fs.readlink(src)
  if (opts.dereference) {
    resolvedSrc = path.resolve(process.cwd(), resolvedSrc)
  }

  if (destStat && !opts.overwrite) {
    if (opts.errorOnExist) {
      throw new Error(`'${dest}' already exists`)
    }
    return
  }

  let resolvedDest = null
  if (destStat) {
    try {
      resolvedDest = await fs.readlink(dest)
    } catch (e) {
      // The destination can be a regular file or directory on platforms where
      // readlink() rejects non-symlinks with EINVAL or UNKNOWN. Atomic rename
      // below replaces that existing entry according to the overwrite option.
      if (e.code !== 'EINVAL' && e.code !== 'UNKNOWN') throw e
    }
  }

  if (resolvedDest && opts.dereference) {
    resolvedDest = path.resolve(process.cwd(), resolvedDest)
  }
  // If both symlinks resolve to the same target, they are still distinct symlinks
  // that can be copied/overwritten. Only check subdirectory constraints when
  // the resolved paths are different.
  if (resolvedDest && resolvedSrc !== resolvedDest) {
    if (stat.isSrcSubdir(resolvedSrc, resolvedDest)) {
      throw new Error(`Cannot copy '${resolvedSrc}' to a subdirectory of itself, '${resolvedDest}'.`)
    }

    // do not copy if src is a subdir of dest since unlinking
    // dest in this case would result in removing src contents
    // and therefore a broken symlink would be created.
    if (stat.isSrcSubdir(resolvedDest, resolvedSrc)) {
      throw new Error(`Cannot overwrite '${resolvedDest}' with '${resolvedSrc}'.`)
    }
  }

  return replaceSymlinkAtomically(resolvedSrc, dest)
}

const destinationCopyLocks = new Map()

function withDestinationLock (key, task) {
  const previous = destinationCopyLocks.get(key) || Promise.resolve()
  const current = previous.then(task)
  const tail = current.then(() => undefined, () => undefined)
  destinationCopyLocks.set(key, tail)

  tail.then(() => {
    if (destinationCopyLocks.get(key) === tail) {
      destinationCopyLocks.delete(key)
    }
  })

  return current
}

async function copy (src, dest, opts = {}) {
  return withDestinationLock(path.resolve(dest), () => copyUnlocked(src, dest, opts))
}

module.exports = copy
