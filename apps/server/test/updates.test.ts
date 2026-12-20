/**
 * Hub-served desktop update feed tests (`GET /updates/*`, slice 2).
 *
 * Runs against the production app factory with an isolated in-memory PGlite
 * database and a throwaway feed directory, so the wiring in `app.ts` is
 * exercised, not just the route module.
 *
 * Covered:
 *  - feed disabled (no `OVERSEEKER_UPDATES_DIR`) → 404 on both routes;
 *  - `latest.json` served verbatim when a release is published;
 *  - artifacts served by basename with the right content type;
 *  - traversal / dotfile / non-artifact names → 404, never a file outside
 *    the feed directory;
 *  - malformed `latest.json` → 500 (operator misconfiguration, not a 404).
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import type { Db } from '../src/db.js'
import { createTestDb } from './helpers/db.js'

const FEED = {
  version: '0.2.1',
  notes: 'test release',
  pub_date: '2026-12-09T00:00:00.000Z',
  platforms: {
    'darwin-aarch64': {
      signature: 'test-signature',
      url: 'http://127.0.0.1:8787/updates/Overseeker_0.2.1_aarch64.app.tar.gz',
    },
  },
}

describe('desktop update feed', () => {
  let db: Db
  let app: FastifyInstance
  let dir: string

  const buildFeedApp = async (updatesDir: string | null) => {
    db = await createTestDb()
    app = buildApp(db, { updatesDir })
    await app.ready()
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'overseeker-updates-'))
  })

  afterEach(async () => {
    await app?.close()
    await db?.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('answers 404 when no updates directory is configured', async () => {
    await buildFeedApp(null)
    const feed = await app.inject({ method: 'GET', url: '/updates/latest.json' })
    expect(feed.statusCode).toBe(404)
    const artifact = await app.inject({ method: 'GET', url: '/updates/Overseeker_0.2.1_aarch64.app.tar.gz' })
    expect(artifact.statusCode).toBe(404)
  })

  it('answers 404 when the directory exists but no release is published', async () => {
    await buildFeedApp(dir)
    const res = await app.inject({ method: 'GET', url: '/updates/latest.json' })
    expect(res.statusCode).toBe(404)
    expect(res.json()).toEqual({ error: 'not found: GET /updates/latest.json' })
  })

  it('serves latest.json and its artifact once published', async () => {
    writeFileSync(join(dir, 'latest.json'), JSON.stringify(FEED))
    const artifact = 'Overseeker_0.2.1_aarch64.app.tar.gz'
    writeFileSync(join(dir, artifact), 'fake-tarball')
    writeFileSync(join(dir, `${artifact}.sig`), 'fake-signature')
    await buildFeedApp(dir)

    const feed = await app.inject({ method: 'GET', url: '/updates/latest.json' })
    expect(feed.statusCode).toBe(200)
    expect(feed.headers['content-type']).toContain('application/json')
    expect(feed.json()).toEqual(FEED)

    const bundle = await app.inject({ method: 'GET', url: `/updates/${artifact}` })
    expect(bundle.statusCode).toBe(200)
    expect(bundle.headers['content-type']).toBe('application/gzip')
    expect(bundle.body).toBe('fake-tarball')

    const sig = await app.inject({ method: 'GET', url: `/updates/${artifact}.sig` })
    expect(sig.statusCode).toBe(200)
    expect(sig.headers['content-type']).toContain('text/plain')
    expect(sig.body).toBe('fake-signature')
  })

  it('refuses traversal, dotfiles and non-artifact names with 404', async () => {
    writeFileSync(join(dir, 'latest.json'), JSON.stringify(FEED))
    writeFileSync(join(dir, 'secret.txt'), 'must not leak')
    await buildFeedApp(dir)

    for (const url of [
      '/updates/..%2Flatest.json',
      '/updates/%2e%2e%2fsecret.txt',
      '/updates/.hidden.tar.gz',
      '/updates/secret.txt',
      '/updates/latest.json.bak',
    ]) {
      const res = await app.inject({ method: 'GET', url })
      expect(res.statusCode).toBe(404)
    }
    // The file exists on disk but its extension is not servable.
    const direct = await app.inject({ method: 'GET', url: '/updates/secret.txt' })
    expect(direct.statusCode).toBe(404)
  })

  it('answers 500 when latest.json is malformed', async () => {
    writeFileSync(join(dir, 'latest.json'), '{not json')
    await buildFeedApp(dir)
    const res = await app.inject({ method: 'GET', url: '/updates/latest.json' })
    expect(res.statusCode).toBe(500)
    expect(res.json()).toEqual({ error: 'update feed is misconfigured' })
  })
})
