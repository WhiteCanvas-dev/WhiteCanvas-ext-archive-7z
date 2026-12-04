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
 * Large files kept out of Git (.wcefetch.json):
 *   A file too large for the repository (a bundled library, a model) can be downloaded when packing instead.
 *   Put .wcefetch.json at the top of the folder:
 *     { "files": [ { "path": "bin/windows/big.dll", "url": "https://…/big.dll", "sha256": "<64 hex digits>" } ] }
 *   Before packing, each file is checked against its sha256. A file that is missing or different is downloaded
 *   from url (with curl) and checked again; packing fails if it still does not match. A file that is already
 *   there with the right sha256 is used as is, so packing works offline once you have it.
 *   Add the path to .gitignore so the file is not committed.
 *
 * Bundle packs ("type": "bundle"):
 *   A bundle pack is a .wce that carries other .wce files and installs them together. List them in manifest.json
 *   as "bundles": [ { "file": "bundles/a.wce" }, … ] and put the files at those paths. They are packed as they are;
 *   packing fails if one is missing. A bundle pack cannot contain another bundle pack.
 *
 * Left out of the .wce:
 *   - target, node_modules, .git, .github, .gitattributes, .gitignore, .wceignore, .wcefetch.json, AGENTS.md, CLAUDE.md
 *     (at any depth)
 *   - *.wce (earlier builds), except the files a bundle pack lists in "bundles"
 *   - Names listed in .wceignore at the top of the folder (one per line, # for comments;
 *     any folder or file with a matching name, at any depth)
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { crc32, deflateRawSync } from 'node:zlib'

// Build output, Git and CI settings, and notes for AI coding agents are not part of an extension
const DEFAULT_EXCLUDE = new Set([
  'target', 'node_modules', '.git', '.github', '.gitattributes', '.gitignore', '.wceignore', '.wcefetch.json',
  'AGENTS.md', 'CLAUDE.md',
])

function loadWceIgnore(src) {
  const path = join(src, '.wceignore')
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
}

function sha256Of(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

/**
 * Makes sure every file listed in .wcefetch.json is in place with the right sha256, downloading the ones that
 * are missing or different. Returns the paths it checked (relative to src). Does nothing without .wcefetch.json
 */
export function fetchExternalFiles(src, { log = () => {} } = {}) {
  const configPath = join(src, '.wcefetch.json')
  if (!existsSync(configPath)) return []
  const config = JSON.parse(readFileSync(configPath, 'utf8'))
  if (!Array.isArray(config.files)) throw new Error('.wcefetch.json needs a "files" array')
  const done = []
  for (const entry of config.files) {
    const { path, url, sha256 } = entry ?? {}
    if (typeof path !== 'string' || typeof url !== 'string' || typeof sha256 !== 'string') {
      throw new Error('.wcefetch.json: every entry needs "path", "url" and "sha256"')
    }
    if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error(`.wcefetch.json: sha256 of ${path} must be 64 lowercase hex digits`)
    if (!url.startsWith('https://')) throw new Error(`.wcefetch.json: url of ${path} must start with https://`)
    // The file must land inside the extension folder
    const target = resolve(src, path)
    if (isAbsolute(path) || !target.startsWith(resolve(src) + sep)) {
      throw new Error(`.wcefetch.json: path must be inside the folder: ${path}`)
    }
    if (existsSync(target) && sha256Of(target) === sha256) {
      done.push(path)
      continue
    }
    log(`fetch: ${path} <- ${url}`)
    mkdirSync(dirname(target), { recursive: true })
    // Download next to the target and move it into place only after the sha256 matches,
    // so a broken download never replaces a good file or ends up in the package
    const tmp = `${target}.download`
    try {
      execFileSync('curl', ['-fL', '--retry', '3', '--silent', '--show-error', '-o', tmp, url], { stdio: ['ignore', 'ignore', 'pipe'] })
    } catch (e) {
      rmSync(tmp, { force: true })
      const detail = String(e.stderr ?? e.message ?? '').trim()
      throw new Error(`could not download ${path} from ${url}${detail ? `: ${detail}` : ''}`)
    }
    const got = sha256Of(tmp)
    if (got !== sha256) {
      rmSync(tmp, { force: true })
      throw new Error(`sha256 of ${path} does not match .wcefetch.json (expected ${sha256}, got ${got})`)
    }
    renameSync(tmp, target)
    done.push(path)
  }
  return done
}

/**
 * The .wce files a bundle pack carries: the "file" of each entry in manifest.bundles, as paths relative to the
 * folder (separated by /). Empty for anything that is not a bundle pack
 */
export function bundledWceFiles(manifest) {
  if (manifest?.type !== 'bundle') return []
  if (!Array.isArray(manifest.bundles) || manifest.bundles.length === 0) {
    throw new Error('a bundle pack needs "bundles": [ { "file": "bundles/<name>.wce" }, … ] in manifest.json')
  }
  return manifest.bundles.map((b) => {
    const file = typeof b?.file === 'string' ? b.file.replaceAll('\\', '/').replace(/^\.\//, '') : ''
    const bad = !file.toLowerCase().endsWith('.wce') || file.startsWith('/') || file.includes(':') || file.split('/').some((s) => s === '' || s === '.' || s === '..')
    if (bad) throw new Error(`bundles: "file" must be a relative path to a .wce inside the folder: ${JSON.stringify(b?.file)}`)
    return file
  })
}

/**
 * Files to pack, as paths relative to src (separated by /), sorted by name.
 * keepWce lists the .wce files to include (the ones a bundle pack carries); every other .wce is left out
 */
export function collectFiles(src, keepWce = []) {
  const excludes = new Set([...DEFAULT_EXCLUDE, ...loadWceIgnore(src)])
  const keep = new Set(keepWce)
  const out = []
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      if (excludes.has(name)) continue
      const full = join(dir, name)
      if (statSync(full).isDirectory()) {
        walk(full)
        continue
      }
      const rel = relative(src, full).replaceAll('\\', '/')
      if (name.endsWith('.wce') && !keep.has(rel)) continue
      out.push(rel)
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
  const fetched = fetchExternalFiles(src, { log: (line) => console.log(line) })
  const bundled = bundledWceFiles(manifest)
  const files = collectFiles(src, bundled)
  if (!files.includes('manifest.json')) throw new Error('manifest.json is excluded from the package (check .wceignore)')
  for (const rel of bundled) {
    if (!files.includes(rel)) throw new Error(`${rel} is listed in "bundles" but is not in the folder`)
  }
  for (const path of fetched) {
    const rel = path.replaceAll('\\', '/')
    if (!files.includes(rel)) throw new Error(`${path} is listed in .wcefetch.json but excluded from the package (check .wceignore)`)
  }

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
