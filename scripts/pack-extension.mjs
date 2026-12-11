#!/usr/bin/env node
// Packs an extension folder into a byte-for-byte reproducible .mousse-ext (a ZIP), so anyone can rebuild a release and
// check its sha256 against releases.json.
//
//   node scripts/pack-extension.mjs packages/mousse.gmail [--out dir]
//
// - `mousse-extension.json` must sit at the folder root. The file is named after the manifest id and version, dots
//   turned into dashes: mousse.gmail 2.0.0 → mousse-gmail-2.0.0-universal.mousse-ext.
// - Left out: test/, scripts/, node_modules/, dotfiles and *.mousse-ext. Everything else is packed, sorted by path.
// - Line endings come from the checkout: .gitattributes keeps packages/ at LF on every platform.
// - Entries are stored uncompressed with a fixed 1980-01-01 timestamp, so the bytes don't depend on the zlib build.
// - Files under bin/ get mode 0755, all others 0644, whatever the checkout says.
import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import zlib from 'node:zlib'

const SKIP_DIRS = new Set(['test', 'scripts', 'node_modules'])

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})
const crc32 =
  zlib.crc32 ??
  ((buf) => {
    let c = 0xffffffff
    for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  })

export function listFiles(root) {
  const out = []
  const walk = (dir, top) => {
    for (const name of readdirSync(dir)) {
      if (name.startsWith('.') || name.endsWith('.mousse-ext')) continue
      const path = join(dir, name)
      const stat = statSync(path)
      if (stat.isDirectory()) {
        if (top && SKIP_DIRS.has(name)) continue
        walk(path, false)
      } else if (stat.isFile()) out.push(relative(root, path).split(sep).join('/'))
    }
  }
  walk(root, true)
  return out.sort((a, b) => (Buffer.compare(Buffer.from(a), Buffer.from(b))))
}

export function zipStore(entries) {
  const DOS_DATE = (0 << 9) | (1 << 5) | 1 // 1980-01-01
  const locals = []
  const centrals = []
  let offset = 0
  for (const { name, data, mode } of entries) {
    const nameBytes = Buffer.from(name, 'utf8')
    const crc = crc32(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4) // version needed
    local.writeUInt16LE(0x0800, 6) // UTF-8 names
    local.writeUInt16LE(0, 8) // stored
    local.writeUInt16LE(0, 10) // time
    local.writeUInt16LE(DOS_DATE, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBytes.length, 26)
    local.writeUInt16LE(0, 28)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE((3 << 8) | 20, 4) // made by: Unix
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(DOS_DATE, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(nameBytes.length, 28)
    central.writeUInt32LE(((0o100000 | mode) << 16) >>> 0, 38) // regular file + permissions
    central.writeUInt32LE(offset, 42)
    locals.push(local, nameBytes, data)
    centrals.push(central, nameBytes)
    offset += local.length + nameBytes.length + data.length
  }
  const centralSize = centrals.reduce((sum, b) => sum + b.length, 0)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralSize, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, ...centrals, end])
}

export function packExtension(dir) {
  const root = resolve(dir)
  const manifest = JSON.parse(readFileSync(join(root, 'mousse-extension.json'), 'utf8'))
  const files = listFiles(root)
  const entries = files.map((name) => ({ name, data: readFileSync(join(root, name)), mode: name.startsWith('bin/') ? 0o755 : 0o644 }))
  const bytes = zipStore(entries)
  const fileName = `${manifest.id.replace(/\./g, '-')}-${manifest.version}-universal.mousse-ext`
  return { manifest, files, bytes, fileName, sha256: createHash('sha256').update(bytes).digest('hex') }
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('pack-extension.mjs')) {
  const args = process.argv.slice(2)
  const outIndex = args.indexOf('--out')
  const outDir = outIndex >= 0 ? args[outIndex + 1] : '.'
  const dir = args.find((a, i) => !a.startsWith('--') && !(outIndex >= 0 && i === outIndex + 1))
  if (!dir) {
    console.error('Usage: node scripts/pack-extension.mjs <extension folder> [--out dir]')
    process.exit(2)
  }
  const { files, bytes, fileName, sha256 } = packExtension(dir)
  mkdirSync(outDir, { recursive: true })
  const out = join(outDir, fileName)
  writeFileSync(out, bytes)
  console.log(`${out}\n  files: ${files.join(', ')}\n  size: ${bytes.length}\n  sha256: ${sha256}`)
}
