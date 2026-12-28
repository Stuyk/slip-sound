import { readdirSync, realpathSync, statSync, type Dirent, type Stats } from 'fs'
import { join, extname, basename } from 'path'
import { DatabaseSync } from 'node:sqlite'
import {
  getIndexedFiles,
  insertSounds,
  pruneMissingSounds,
  relativeFolder,
  setScanInProgress,
  type IndexedFile,
  type InsertableSound
} from './db'
import { readAudioMeta } from './audioMeta'
import { DB_FILENAME } from './db'
import { classifySound } from './classifier'

const AUDIO_EXTS = new Set(['.wav', '.mp3', '.ogg', '.flac', '.aiff', '.aif', '.m4a'])

// Rows are written to the database every this many changed files, so an
// interrupted scan keeps what it has done instead of losing everything.
const DEFAULT_BATCH_SIZE = 1000

function isAudioFile(name: string): boolean {
  return AUDIO_EXTS.has(extname(name).toLowerCase())
}

function realKey(dir: string): string | null {
  try {
    const real = realpathSync.native(dir)
    return process.platform === 'win32' ? real.toLowerCase() : real
  } catch {
    return null
  }
}

// Collects audio files under `dir`. Symbolic links and Windows junctions are
// followed, so a library folder can be a set of links to sample folders on
// other drives and search them all at once. `seen` holds the real path of
// every directory already walked: it stops a link that points back up the
// tree from looping forever, and keeps a folder reachable through two links
// from being indexed twice.
function walk(dir: string, out: string[], seen: Set<string>): void {
  const key = realKey(dir)
  if (key === null || seen.has(key)) return
  seen.add(key)

  let entries: Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (entry.name === DB_FILENAME || entry.name.startsWith('.')) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      walk(full, out, seen)
    } else if (entry.isSymbolicLink()) {
      let target: Stats
      try {
        target = statSync(full) // follows the link; throws if it's broken
      } catch {
        continue
      }
      if (target.isDirectory()) {
        walk(full, out, seen)
      } else if (target.isFile() && isAudioFile(entry.name)) {
        out.push(full)
      }
    } else if (entry.isFile() && isAudioFile(entry.name)) {
      out.push(full)
    }
  }
}

export interface ReindexResult {
  fileCount: number
  durationMs: number
  // Files whose audio header was read on this pass (new or changed files).
  readCount: number
}

export interface ReindexOptions {
  // Re-read every file even if its size and modification time are unchanged.
  full?: boolean
  batchSize?: number
}

interface Classification {
  category: string
  subcategory: string | null
  confidence: number
  matchedTerms: string[]
}

function classify(filePath: string, autoCategorizationEnabled: boolean): Classification {
  if (!autoCategorizationEnabled) {
    return { category: 'Uncategorized', subcategory: null, confidence: 0, matchedTerms: [] }
  }
  const c = classifySound(filePath)
  return { ...c, subcategory: c.subcategory ?? null }
}

// A file is unchanged when its size and modification time match what the
// last scan stored. Rows written before modification times were tracked have
// no mtime; for those a matching size is taken as unchanged, and the mtime is
// filled in, so upgrading doesn't force a full re-read of a large library.
function isUnchanged(stat: Stats, mtimeMs: number, existing: IndexedFile | undefined): boolean {
  if (!existing || existing.filesize !== stat.size) return false
  return existing.mtime_ms === null || existing.mtime_ms === mtimeMs
}

function classificationChanged(existing: IndexedFile, next: Classification): boolean {
  if (existing.category_manual) return false // a manual choice is never overwritten anyway
  return (
    existing.category !== next.category ||
    existing.subcategory !== next.subcategory ||
    existing.confidence !== next.confidence
  )
}

export function reindexFolder(
  db: DatabaseSync,
  folder: string,
  onProgress?: (done: number, total: number) => void,
  autoCategorizationEnabled = true,
  options: ReindexOptions = {}
): ReindexResult {
  const start = Date.now()
  const batchSize = Math.max(1, options.batchSize ?? DEFAULT_BATCH_SIZE)
  setScanInProgress(db, true)

  const files: string[] = []
  walk(folder, files, new Set())
  const known = options.full ? new Map<string, IndexedFile>() : getIndexedFiles(db)

  let batch: InsertableSound[] = []
  let readCount = 0
  const present: string[] = []
  for (let i = 0; i < files.length; i++) {
    const filePath = files[i]
    let stat: Stats
    try {
      stat = statSync(filePath)
    } catch {
      continue // vanished since the walk; pruned below
    }
    present.push(filePath)
    const mtimeMs = Math.trunc(stat.mtimeMs)
    const existing = known.get(filePath)
    const classification = classify(filePath, autoCategorizationEnabled)

    let meta: { duration: number | null; channels: number | null; sampleRate: number | null }
    if (existing && isUnchanged(stat, mtimeMs, existing)) {
      // Only the stored row may need touching: a missing mtime to backfill, or
      // a new auto-category (the setting or the classifier changed). The audio
      // header itself isn't read again — on a spinning disk that read is
      // nearly all of the time a scan takes.
      if (existing.mtime_ms !== null && !classificationChanged(existing, classification)) {
        reportProgress(onProgress, i, files.length)
        continue
      }
      meta = {
        duration: existing.duration,
        channels: existing.channels,
        sampleRate: existing.sample_rate
      }
    } else {
      meta = readAudioMeta(filePath)
      readCount++
    }

    batch.push({
      path: filePath,
      // path.basename handles both '/' and '\' correctly per-platform — a
      // hand-rolled lastIndexOf('/') split silently broke on Windows paths
      // (backslash-separated), making every indexed "filename" the full
      // absolute path instead of just the leaf name.
      filename: basename(filePath),
      duration: meta.duration,
      channels: meta.channels,
      sample_rate: meta.sampleRate,
      filesize: stat.size,
      mtime_ms: mtimeMs,
      category: classification.category,
      subcategory: classification.subcategory,
      confidence: classification.confidence,
      matched_terms: classification.matchedTerms,
      folder: relativeFolder(folder, filePath)
    })
    if (batch.length >= batchSize) {
      insertSounds(db, batch)
      batch = []
    }
    reportProgress(onProgress, i, files.length)
  }

  if (batch.length > 0) insertSounds(db, batch)
  pruneMissingSounds(db, present)
  setScanInProgress(db, false)

  return { fileCount: present.length, durationMs: Date.now() - start, readCount }
}

function reportProgress(
  onProgress: ((done: number, total: number) => void) | undefined,
  i: number,
  total: number
): void {
  if (onProgress && (i % 500 === 0 || i === total - 1)) {
    onProgress(i + 1, total)
  }
}
