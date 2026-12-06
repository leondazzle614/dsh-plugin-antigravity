import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { gzipSync } from 'node:zlib'
import {
  createRegistryServer,
  inspectTarballStats,
  rewriteUpstreamTarballs,
} from '../scripts/npm-registry-server.mjs'

/**
 * Build a minimal valid POSIX ustar .tgz in memory for isolated unit testing.
 * @param {Array<{ name: string, content: string }>} entries
 */
function makeMinimalTgz(entries) {
  const chunks = []
  for (const entry of entries) {
    const data = Buffer.from(entry.content, 'utf8')
    const header = Buffer.alloc(512, 0)
    header.write(entry.name, 0, Math.min(entry.name.length, 100), 'utf8')
    header.write('0000644\0', 100, 8, 'utf8')
    header.write('0000000\0', 108, 8, 'utf8')
    header.write('0000000\0', 116, 8, 'utf8')
    header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'utf8')
    header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 12, 'utf8')
    header.fill(0x20, 148, 156)
    header[156] = 0x30 // regular file '0'
    header.write('ustar\0', 257, 6, 'utf8')
    header.write('00', 263, 2, 'utf8')
    let sum = 0
    for (let i = 0; i < 512; i++) sum += header[i]
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'utf8')
    chunks.push(header)
    if (data.length > 0) {
      chunks.push(data)
      const rem = data.length % 512
      if (rem !== 0) chunks.push(Buffer.alloc(512 - rem, 0))
    }
  }
  chunks.push(Buffer.alloc(1024, 0))
  return gzipSync(Buffer.concat(chunks))
}

test('npm-registry-server serves packument, version manifest, tarball, search, and honors proxy headers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-registry-test-'))
  try {
    const manifest = {
      name: 'dsh-plugin-antigravity',
      version: '0.2.1',
      description: 'Test plugin',
      license: 'MIT',
      keywords: ['dsh', 'antigravity'],
      engines: { dsh: '>=0.2.2-rc.1 <0.3.0', node: '>=22.0.0' },
      dsh: { bundle: { patch: './cordis.patch.yml' } },
      dependencies: { '@agentclientprotocol/sdk': '1.4.0', zod: '^4.0.0' },
    }
    writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest, null, 2))
    writeFileSync(join(dir, 'README.md'), '# Test Readme\n')

    const tgz = makeMinimalTgz([
      { name: 'package/package.json', content: JSON.stringify(manifest) },
      { name: 'package/lib/index.js', content: 'export const ok = true;\n' },
    ])
    const tgzPath = join(dir, 'dsh-plugin-antigravity-0.2.1.tgz')
    writeFileSync(tgzPath, tgz)

    const stats = inspectTarballStats(tgz)
    assert.equal(stats.fileCount, 2)
    assert.ok(stats.unpackedSize > 20)

    const { server } = createRegistryServer({
      packageDir: dir,
      tarballPath: tgzPath,
      port: 0,
      proxyUpstream: false,
    })

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const address = server.address()
      assert.ok(address && typeof address === 'object')
      const base = `http://127.0.0.1:${address.port}`

      const ping = await fetch(`${base}/-/ping`)
      assert.equal(ping.status, 200)
      assert.deepEqual(await ping.json(), {})

      const packumentRes = await fetch(`${base}/dsh-plugin-antigravity`)
      assert.equal(packumentRes.status, 200)
      const packument = await packumentRes.json()
      assert.equal(packument.name, 'dsh-plugin-antigravity')
      assert.equal(packument['dist-tags'].latest, '0.2.1')
      const v021 = packument.versions['0.2.1']
      assert.equal(v021.engines.dsh, '>=0.2.2-rc.1 <0.3.0')
      assert.equal(v021.dsh.bundle.patch, './cordis.patch.yml')
      assert.equal(v021.dist.tarball, `${base}/dsh-plugin-antigravity/-/dsh-plugin-antigravity-0.2.1.tgz`)
      assert.equal(v021.dist.shasum, createHash('sha1').update(tgz).digest('hex'))
      assert.equal(v021.dist.integrity, `sha512-${createHash('sha512').update(tgz).digest('base64')}`)
      assert.equal(v021.dist.fileCount, 2)

      // Reverse proxy headers (HTTPS + custom Host + X-Forwarded-Prefix)
      const proxiedRes = await fetch(`${base}/dsh-plugin-antigravity/latest`, {
        headers: {
          'x-forwarded-proto': 'https',
          'x-forwarded-host': 'npm.example.com',
          'x-forwarded-prefix': '/registry',
        },
      })
      assert.equal(proxiedRes.status, 200)
      const proxiedManifest = await proxiedRes.json()
      assert.equal(
        proxiedManifest.dist.tarball,
        'https://npm.example.com/registry/dsh-plugin-antigravity/-/dsh-plugin-antigravity-0.2.1.tgz',
      )

      // Tarball download integrity
      const tarballRes = await fetch(v021.dist.tarball)
      assert.equal(tarballRes.status, 200)
      const downloaded = Buffer.from(await tarballRes.arrayBuffer())
      assert.deepEqual(downloaded, tgz)

      // Search endpoint
      const searchRes = await fetch(`${base}/-/v1/search?text=antigravity`)
      assert.equal(searchRes.status, 200)
      const searchJson = await searchRes.json()
      assert.equal(searchJson.total, 1)
      assert.equal(searchJson.objects[0].package.name, 'dsh-plugin-antigravity')

      // Read-only enforcement
      const putRes = await fetch(`${base}/dsh-plugin-antigravity`, { method: 'PUT', body: '{}' })
      assert.equal(putRes.status, 405)

      // Unknown package returns 404 when proxy is disabled
      const missRes = await fetch(`${base}/nonexistent-pkg`)
      assert.equal(missRes.status, 404)
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('rewriteUpstreamTarballs rewrites npmmirror and npmjs tarball URLs to same origin', () => {
  const payload = {
    versions: {
      '1.4.0': {
        dist: {
          tarball: 'https://registry.npmmirror.com/@agentclientprotocol/sdk/-/sdk-1.4.0.tgz',
        },
      },
      '4.6.7': {
        dist: {
          tarball: 'https://registry.npmjs.org/zod/-/zod-4.6.7.tgz',
        },
      },
    },
  }
  rewriteUpstreamTarballs(payload, 'http://192.168.100.148:4873')
  assert.equal(
    payload.versions['1.4.0'].dist.tarball,
    'http://192.168.100.148:4873/@agentclientprotocol/sdk/-/sdk-1.4.0.tgz',
  )
  assert.equal(
    payload.versions['4.6.7'].dist.tarball,
    'http://192.168.100.148:4873/zod/-/zod-4.6.7.tgz',
  )
})
