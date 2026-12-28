import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import {
  getSoundByPath,
  isScanIncomplete,
  openDatabase,
  searchSounds,
  setCategory,
  setScanInProgress
} from './db'
import { reindexFolder } from './indexer'

const dirs: string[] = []
const dbs: DatabaseSync[] = []

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

function open(folder: string): DatabaseSync {
  const db = openDatabase(folder)
  dbs.push(db)
  return db
}

// Minimal valid PCM WAV: `seconds` of silence at 1 kHz, 8-bit mono.
function wav(seconds: number): Buffer {
  const dataSize = 1000 * seconds
  const b = Buffer.alloc(44 + dataSize)
  b.write('RIFF', 0, 'ascii')
  b.writeUInt32LE(36 + dataSize, 4)
  b.write('WAVE', 8, 'ascii')
  b.write('fmt ', 12, 'ascii')
  b.writeUInt32LE(16, 16)
  b.writeUInt16LE(1, 20) // PCM
  b.writeUInt16LE(1, 22) // mono
  b.writeUInt32LE(1000, 24) // sample rate
  b.writeUInt32LE(1000, 28) // byte rate
  b.writeUInt16LE(1, 32) // block align
  b.writeUInt16LE(8, 34) // bits
  b.write('data', 36, 'ascii')
  b.writeUInt32LE(dataSize, 40)
  return b
}

function put(folder: string, rel: string, seconds = 1): string {
  const file = join(folder, rel)
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, wav(seconds))
  return file
}

const names = (rows: { filename: string }[]): string[] => rows.map((r) => r.filename).sort()

afterEach(() => {
  for (const db of dbs.splice(0)) db.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('incremental reindex', () => {
  it('only reads new and changed files on a second pass', () => {
    const folder = tempDir('slip-sound-incr-')
    put(folder, 'kick.wav')
    put(folder, 'snare.wav')
    const hat = put(folder, 'hat.wav')
    const db = open(folder)

    expect(reindexFolder(db, folder).readCount).toBe(3)
    expect(reindexFolder(db, folder).readCount).toBe(0)

    writeFileSync(hat, wav(3)) // changed
    put(folder, 'clap.wav') // new
    rmSync(join(folder, 'snare.wav')) // removed
    const result = reindexFolder(db, folder)

    expect(result.readCount).toBe(2)
    expect(result.fileCount).toBe(3)
    expect(names(searchSounds(db, { query: '' }))).toEqual(['clap.wav', 'hat.wav', 'kick.wav'])
    expect(getSoundByPath(db, hat)?.duration).toBeCloseTo(3)
  })

  it('re-reads a file whose size is the same but whose modification time changed', () => {
    const folder = tempDir('slip-sound-incr-')
    const kick = put(folder, 'kick.wav')
    const db = open(folder)
    reindexFolder(db, folder)

    const later = new Date(Date.now() + 60_000)
    utimesSync(kick, later, later)

    expect(reindexFolder(db, folder).readCount).toBe(1)
  })

  it('re-reads everything when a full reindex is asked for', () => {
    const folder = tempDir('slip-sound-incr-')
    put(folder, 'kick.wav')
    put(folder, 'snare.wav')
    const db = open(folder)
    reindexFolder(db, folder)

    expect(reindexFolder(db, folder, undefined, true, { full: true }).readCount).toBe(2)
  })

  it('backfills modification times on rows from before they were tracked, without re-reading', () => {
    const folder = tempDir('slip-sound-incr-')
    const kick = put(folder, 'kick.wav', 2)
    const db = open(folder)
    reindexFolder(db, folder)
    db.exec('UPDATE sounds SET mtime_ms = NULL')

    expect(reindexFolder(db, folder).readCount).toBe(0)
    const row = db.prepare('SELECT mtime_ms, duration FROM sounds WHERE path = ?').get(kick) as {
      mtime_ms: number | null
      duration: number
    }
    expect(row.mtime_ms).not.toBeNull()
    expect(row.duration).toBeCloseTo(2)
  })

  it('still applies a changed auto-categorization setting to unchanged files, but keeps manual categories', () => {
    const folder = tempDir('slip-sound-incr-')
    const kick = put(folder, 'kick.wav')
    const door = put(folder, 'door slam.wav')
    const db = open(folder)
    reindexFolder(db, folder)
    setCategory(db, door, 'Foley', 'Doors')

    const result = reindexFolder(db, folder, undefined, false)

    expect(result.readCount).toBe(0)
    expect(getSoundByPath(db, kick)?.category).toBe('Uncategorized')
    expect(getSoundByPath(db, door)?.category).toBe('Foley')
  })

  it('keeps favorites across incremental reindexes', () => {
    const folder = tempDir('slip-sound-incr-')
    const kick = put(folder, 'kick.wav')
    const db = open(folder)
    reindexFolder(db, folder)
    db.prepare('UPDATE sounds SET favorite = 1 WHERE path = ?').run(kick)

    writeFileSync(kick, wav(2))
    reindexFolder(db, folder)

    expect(getSoundByPath(db, kick)?.favorite).toBe(true)
  })
})

describe('batched writes and resume', () => {
  it('writes every file when the scan spans several batches', () => {
    const folder = tempDir('slip-sound-batch-')
    for (let i = 0; i < 7; i++) put(folder, `hit ${i}.wav`)
    const db = open(folder)

    reindexFolder(db, folder, undefined, true, { batchSize: 2 })

    expect(searchSounds(db, { query: '' })).toHaveLength(7)
    expect(isScanIncomplete(db)).toBe(false)
  })

  it('marks a scan as incomplete until it finishes', () => {
    const folder = tempDir('slip-sound-batch-')
    put(folder, 'kick.wav')
    const db = open(folder)

    setScanInProgress(db, true) // as if the app had quit mid-scan
    expect(isScanIncomplete(db)).toBe(true)

    reindexFolder(db, folder)
    expect(isScanIncomplete(db)).toBe(false)
  })
})

describe('linked folders', () => {
  it('indexes folders reached through junctions or symlinks, as one library', () => {
    const libA = tempDir('slip-sound-libA-')
    const libB = tempDir('slip-sound-libB-')
    put(libA, 'Drums/kick.wav')
    put(libB, 'Foley/door slam.wav')
    const all = tempDir('slip-sound-all-')
    // 'junction' needs no admin rights on Windows and is ignored elsewhere.
    symlinkSync(libA, join(all, 'Library A'), 'junction')
    symlinkSync(libB, join(all, 'Library B'), 'junction')
    const db = open(all)

    reindexFolder(db, all)

    expect(names(searchSounds(db, { query: '' }))).toEqual(['door slam.wav', 'kick.wav'])
    expect(names(searchSounds(db, { query: 'door' }))).toEqual(['door slam.wav'])
    expect(names(searchSounds(db, { query: '', folder: join(all, 'Library A') }))).toEqual([
      'kick.wav'
    ])
    // Paths go through the link, so the library stays self-contained.
    expect(getSoundByPath(db, join(all, 'Library A', 'Drums', 'kick.wav'))).not.toBeNull()
  })

  it('does not loop on a link that points back up the tree', () => {
    const folder = tempDir('slip-sound-loop-')
    put(folder, 'Sub/kick.wav')
    symlinkSync(folder, join(folder, 'Sub', 'back to root'), 'junction')
    const db = open(folder)

    const result = reindexFolder(db, folder)

    expect(result.fileCount).toBe(1)
  })

  it('skips broken links', () => {
    const folder = tempDir('slip-sound-broken-')
    put(folder, 'kick.wav')
    const gone = tempDir('slip-sound-gone-')
    symlinkSync(gone, join(folder, 'dangling'), 'junction')
    rmSync(gone, { recursive: true, force: true })
    const db = open(folder)

    expect(reindexFolder(db, folder).fileCount).toBe(1)
  })
})
