#!/usr/bin/env node
/**
 * Extension / Skin のフォルダを .wce（ZIP）に固める。Node だけで動く（追加のパッケージ不要。Windows / macOS / Linux）。
 *
 *   node pack-wce.mjs [フォルダ] [--out <出力先>] [--expect-version <版>]
 *
 *   フォルダ           manifest.json のあるフォルダ（省略時はカレント）
 *   --out             出力先。フォルダを渡すとその中に <id>-<version>.wce、ファイル名を渡すとその名前で作る
 *                     （省略時はフォルダと同じ場所に <フォルダ名>.wce）
 *   --expect-version  manifest.json の version がこれと違えば失敗する（リリースのタグと合っているかの確認用。先頭の v は無視）
 *
 * 同じ中身なら、いつ・どこで作っても同じファイルになる（並びは名前順、日時は固定）。
 * 配るときに sha256 で照合できるようにするため。
 *
 * このファイルは 1 つで完結していて、WhiteCanvas 本体のリポジトリ（scripts/）と、
 * Extension ごとのリポジトリ（.github/scripts/）で同じものを使う（T179）。
 *
 * 入れないもの:
 *   - target / node_modules / .git / .github / .gitattributes / .gitignore / .wceignore（どの階層でも）
 *   - *.wce（前に作ったもの）
 *   - フォルダ直下の .wceignore に書いた名前（1 行 1 つ。# でコメント。フォルダ名・ファイル名の一致）
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { crc32, deflateRawSync } from 'node:zlib'

// ビルドの産物・Git・CI の設定は Extension の中身ではない
const DEFAULT_EXCLUDE = new Set(['target', 'node_modules', '.git', '.github', '.gitattributes', '.gitignore', '.wceignore'])

function loadWceIgnore(src) {
  const path = join(src, '.wceignore')
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
}

/** 固める対象のファイル（src からの相対パス。区切りは /。名前順） */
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
  // ロケールに左右されない並び（どの環境でも同じ順になるように）
  return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

/** { パス: Buffer } を ZIP にする。日時は固定（1980-01-01）で、同じ中身なら同じバイト列になる */
export function buildZip(entries) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const [name, data] of entries) {
    const nameBuf = Buffer.from(name, 'utf8')
    const deflated = deflateRawSync(data, { level: 9 })
    // 縮まないもの（画像など）はそのまま入れる
    const stored = deflated.length >= data.length
    const body = stored ? data : deflated
    const crc = crc32(data)
    const common = (buf, at) => {
      buf.writeUInt16LE(0x0800, at) // ファイル名は UTF-8
      buf.writeUInt16LE(stored ? 0 : 8, at + 2)
      buf.writeUInt16LE(0, at + 4) // 時刻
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
 * フォルダを .wce に固める。戻り値: { file, id, version, files, sha256, size }
 * out がフォルダなら <id>-<version>.wce、ファイル名ならその名前、無ければ <フォルダ名>.wce をフォルダの隣に作る
 */
export function packDir(srcPath, { out = null, expectVersion = null } = {}) {
  const src = resolve(srcPath)
  const manifestPath = join(src, 'manifest.json')
  if (!existsSync(manifestPath)) throw new Error(`manifest.json がありません: ${src}`)
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  if (!manifest.id || !manifest.version) throw new Error('manifest.json に id と version が必要です')
  if (expectVersion !== null && String(expectVersion).replace(/^v/, '') !== manifest.version) {
    throw new Error(`manifest.json の version（${manifest.version}）が、期待した版（${expectVersion}）と違います`)
  }
  const files = collectFiles(src)
  if (!files.includes('manifest.json')) throw new Error('manifest.json が対象から外れています（.wceignore を確かめてください）')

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
    else if (argv[i].startsWith('--')) throw new Error(`不明な引数: ${argv[i]}`)
    else dir = argv[i]
  }
  const r = packDir(dir, opts)
  console.log(`packed: ${r.file.replaceAll('\\', '/')} (${r.files} files, ${r.size} bytes)`)
  console.log(`sha256: ${r.sha256}`)
  // GitHub Actions の中では、後のステップが使えるように結果を出力に書く
  if (process.env.GITHUB_OUTPUT) {
    writeFileSync(process.env.GITHUB_OUTPUT, `file=${r.file}\nid=${r.id}\nversion=${r.version}\nsha256=${r.sha256}\n`, { flag: 'a' })
  }
}

// import されたとき（本体の pack-ext.mjs から使うとき）は実行しない
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2))
  } catch (e) {
    console.error(`error: ${e.message}`)
    process.exit(1)
  }
}
