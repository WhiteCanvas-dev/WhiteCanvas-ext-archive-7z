#!/usr/bin/env node
/**
 * Packs a WhiteCanvas extension or skin folder into a .wce file (a ZIP archive).
 * Needs only Node (no extra packages) and runs on Windows, macOS, and Linux.
 *
 *   node pack-wce.mjs [folder] [--out <path>] [--expect-version <version>]
 *
 *   folder            The folder that contains manifest.json (default: the current folder)
 *   --out             Where to write. A folder gets <id>-<version>.wce inside it; a path ending in .wce is used as is
 *                     (default: <folder name>.wce next to the folder)
 *   --expect-version  Fail unless manifest.json's version equals this (a leading "v" is ignored).
 *                     The release workflow uses it to check that the tag matches the manifest
 *
 * The same contents always produce the same file, wherever and whenever it is built
 * (entries are sorted by name and timestamps are fixed), so a .wce can be verified by its SHA-256.
 *
 * This file is self-contained. Copy it as is into your repository as .github/scripts/pack-wce.mjs.
 *
 * SPDX-License-Identifier: MIT-0
 * Use, change, and share it freely, with no need to keep this notice or credit WhiteCanvas.
 *
 * Left out of the .wce:
 *   - target, node_modules, .git, .github, .gitattributes, .gitignore, .wceignore (at any depth)
 *   - *.wce (earlier builds)
 *   - Names listed in .wceignore at the top of the folder (one per line, # for comments;
 *     any folder or file with a matching name, at any depth)
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { crc32, deflateRawSync } from 'node:zlib'

// Build output, Git and CI settings are not part of an extension
const DEFAULT_EXCLUDE = new Set(['target', 'node_modules', '.git', '.github', '.gitattributes', '.gitignore', '.wceignore'])

function loadWceIgnore(src) {
  const path = join(src, '.wceignore')
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
}

/** Files to pack, as paths relative to src (separated by /), sorted by name */
export function collectFiles(src) {
  const excludes = new Set([...DEFAULT_EXCLUDE, ...loadWceIgnore(src)])
  const out = []
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      if (excludes.has(name) || name.endsWith('.wce')) continue
      const full = join(dir, name)
      if (statSync(full).isDirectory()) walk(full)
      else out.push(relative(src, full).replaceAll('\\', '/'))
    }
  }
  walk(src)
  // Locale-independent order, so every environment produces the same sequence
  return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

/** Builds a ZIP from [path, Buffer] pairs. Timestamps are fixed (1980-01-01), so the same contents give the same bytes */
export function buildZip(entries) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const [name, data] of entries) {
    const nameBuf = Buffer.from(name, 'utf8')
    const deflated = deflateRawSync(data, { level: 9 })
    // Store files that don't shrink (images and the like) as they are
    const stored = deflated.length >= data.length
    const body = stored ? data : deflated
    const crc = crc32(data)
    const common = (buf, at) => {
      buf.writeUInt16LE(0x0800, at) // file names are UTF-8
      buf.writeUInt16LE(stored ? 0 : 8, at + 2)
      buf.writeUInt16LE(0, at + 4) // time
      buf.writeUInt16LE(0x21, at + 6) // 1980-01-01
      buf.writeUInt32LE(crc, at + 8)
      buf.writeUInt32LE(body.length, at + 12)
      buf.writeUInt32LE(data.length, at + 16)
      buf.writeUInt16LE(nameBuf.length, at + 20)
    }
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    common(local, 6)
    locals.push(local, nameBuf, body)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    common(central, 8)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, nameBuf)
    offset += 30 + nameBuf.length + body.length
  }
  const centralBuf = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralBuf.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, centralBuf, end])
}

/**
 * Packs a folder into a .wce. Returns { file, id, version, files, sha256, size }.
 * If out is a folder, writes <id>-<version>.wce in it; if it ends in .wce, uses that name;
 * if it is omitted, writes <folder name>.wce next to the folder
 */
export function packDir(srcPath, { out = null, expectVersion = null } = {}) {
  const src = resolve(srcPath)
  const manifestPath = join(src, 'manifest.json')
  if (!existsSync(manifestPath)) throw new Error(`manifest.json not found: ${src}`)
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  if (!manifest.id || !manifest.version) throw new Error('manifest.json needs both "id" and "version"')
  if (expectVersion !== null && String(expectVersion).replace(/^v/, '') !== manifest.version) {
    throw new Error(`manifest.json's version (${manifest.version}) does not match the expected version (${expectVersion})`)
  }
  const files = collectFiles(src)
  if (!files.includes('manifest.json')) throw new Error('manifest.json is excluded from the package (check .wceignore)')

  let file
  if (!out) file = join(dirname(src), `${basename(src)}.wce`)
  else if (out.toLowerCase().endsWith('.wce')) file = resolve(out)
  else file = join(resolve(out), `${manifest.id}-${manifest.version}.wce`)
  mkdirSync(dirname(file), { recursive: true })

  const zip = buildZip(files.map((rel) => [rel, readFileSync(join(src, rel))]))
  writeFileSync(file, zip)
  return { file, id: manifest.id, version: manifest.version, files: files.length, sha256: createHash('sha256').update(zip).digest('hex'), size: zip.length }
}

function main(argv) {
  let dir = '.'
  const opts = {}
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out') opts.out = argv[++i]
    else if (argv[i] === '--expect-version') opts.expectVersion = argv[++i]
    else if (argv[i].startsWith('--')) throw new Error(`Unknown option: ${argv[i]}`)
    else dir = argv[i]
  }
  const r = packDir(dir, opts)
  console.log(`packed: ${r.file.replaceAll('\\', '/')} (${r.files} files, ${r.size} bytes)`)
  console.log(`sha256: ${r.sha256}`)
  // Inside GitHub Actions, write the results as step outputs for later steps
  if (process.env.GITHUB_OUTPUT) {
    writeFileSync(process.env.GITHUB_OUTPUT, `file=${r.file}\nid=${r.id}\nversion=${r.version}\nsha256=${r.sha256}\n`, { flag: 'a' })
  }
}

// Only run when executed directly (not when imported, as WhiteCanvas's own pack-ext.mjs does)
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2))
  } catch (e) {
    console.error(`error: ${e.message}`)
    process.exit(1)
  }
}
