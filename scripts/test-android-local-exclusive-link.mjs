import assert from 'node:assert/strict'
import { mkdtemp, writeFile, readFile, copyFile, open, rm, lstat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { androidLocalExclusiveLink } from './android-local-exclusive-link.mjs'

const root = await mkdtemp(join(tmpdir(), 'dsh-local-link-test-'))
try {
  const staged = join(root, 'staged')
  const target = join(root, 'target')
  const fallback = join(root, 'fallback')
  await writeFile(staged, 'test payload', { mode: 0o600 })
  await androidLocalExclusiveLink(staged, target)
  assert.equal((await lstat(staged)).ino, (await lstat(target)).ino)
  const failedLink = code => async () => { throw Object.assign(new Error(code), { code }) }
  const io = { link: failedLink('EPERM'), copyFile, open }
  await androidLocalExclusiveLink(staged, fallback, io)
  assert.equal(await readFile(fallback, 'utf8'), 'test payload')
  assert.notEqual((await lstat(fallback)).ino, (await lstat(staged)).ino)
  await writeFile(fallback, 'existing data')
  await assert.rejects(androidLocalExclusiveLink(staged, fallback, io), { code: 'EEXIST' })
  assert.equal(await readFile(fallback, 'utf8'), 'existing data')
  let copied = false
  for (const code of ['SANDBOX_DENIED', 'EEXIST', 'EIO']) {
    await assert.rejects(androidLocalExclusiveLink(staged, join(root, 'denied'),
      { link: failedLink(code), copyFile() { copied = true }, open }), { code })
  }
  assert.equal(copied, false)
  const concurrent = join(root, 'concurrent')
  const outcomes = await Promise.allSettled([androidLocalExclusiveLink(staged, concurrent, io),
    androidLocalExclusiveLink(staged, concurrent, io)])
  assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 1)
  const rejected = outcomes.find(result => result.status === 'rejected')
  assert.equal(rejected.reason.code, 'EEXIST')
  assert.equal(await readFile(concurrent, 'utf8'), 'test payload')
  console.log('[DSH] Android local exclusive publication, conflict and denial semantics: OK')
} finally { await rm(root, { recursive: true, force: true }) }
