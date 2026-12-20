/**
 * v40 SCIM group index migration (#58).
 *
 * `scim_groups` carried a case-sensitive `UNIQUE (org_id, display_name)`, so
 * a hub could legally hold 'Admins' and 'admins' in one org. v40 then created
 * a unique index on `(org_id, LOWER(display_name))` inside the single startup
 * transaction, which made such a hub unstartable on every boot until someone
 * edited the database by hand.
 *
 * This suite builds that pre-v40 world by dropping the index and seeding
 * colliding rows, then runs `migrate()` and asserts the hub boots with a
 * deterministic merge: earliest group survives with its casing, memberships
 * union, a role mapping survives only when every colliding group agreed on
 * it (a startup migration never hands out admin), org roles don't move, and
 * the index is in place and enforcing afterwards.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { createDb, migrate, type Db } from '../src/db.js'

let db: Db | undefined

afterEach(async () => {
  await db?.close()
  db = undefined
})

interface GroupSeed {
  id: string
  orgId: string
  displayName: string
  externalId?: string | null
  mappedRole?: string | null
  createdAt: string
  members?: Array<{ userId: string; addedAt: string }>
}

/** A database in the pre-v40 shape for SCIM groups: no case-insensitive index. */
async function preV40Db(): Promise<Db> {
  const fresh = await createDb(':memory:')
  await fresh.exec('DROP INDEX IF EXISTS idx_scim_groups_org_lower_name')
  return fresh
}

async function seedOrg(target: Db, orgId: string, users: Array<[string, string]>): Promise<void> {
  await target.run('INSERT INTO orgs (id, name, slug, created_at) VALUES ($1, $2, $3, $4)', [
    orgId,
    orgId,
    orgId,
    '2026-01-01T00:00:00.000Z',
  ])
  for (const [userId, role] of users) {
    await target.run(
      'INSERT INTO users (id, email, name, password_hash, created_at) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (id) DO NOTHING',
      [userId, `${userId}@mig.test`, userId, 'x', '2026-01-01T00:00:00.000Z'],
    )
    await target.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
      orgId,
      userId,
      role,
    ])
  }
}

async function seedGroup(target: Db, group: GroupSeed): Promise<void> {
  await target.run(
    `INSERT INTO scim_groups (id, org_id, display_name, external_id, mapped_role, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $6)`,
    [
      group.id,
      group.orgId,
      group.displayName,
      group.externalId ?? null,
      group.mappedRole ?? null,
      group.createdAt,
    ],
  )
  for (const member of group.members ?? []) {
    await target.run(
      'INSERT INTO scim_group_members (org_id, group_id, user_id, added_at) VALUES ($1, $2, $3, $4)',
      [group.orgId, group.id, member.userId, member.addedAt],
    )
  }
}

async function groups(target: Db) {
  return target.all<{
    id: string
    org_id: string
    display_name: string
    external_id: string | null
    mapped_role: string | null
    created_at: string
  }>('SELECT id, org_id, display_name, external_id, mapped_role, created_at FROM scim_groups ORDER BY org_id, id')
}

describe('case-duplicate SCIM groups at startup (#58)', () => {
  it('boots with Admins/admins merged, and never grants admin by merging', async () => {
    db = await preV40Db()
    await seedOrg(db, 'org-1', [
      ['ann', 'admin'],
      ['ben', 'member'],
      ['cid', 'member'],
    ])
    // Ann holds admin through the mapped half. Ben and Cid are only in the
    // unmapped half: keeping 'admin' on the merged group would promote them
    // at the next reconciliation, silently, because the hub restarted.
    await seedGroup(db, {
      id: 'g-admins-later',
      orgId: 'org-1',
      displayName: 'admins',
      externalId: 'idp-admins-2',
      mappedRole: 'admin',
      createdAt: '2026-02-01T00:00:00.000Z',
      members: [{ userId: 'ann', addedAt: '2026-02-02T00:00:00.000Z' }],
    })
    await seedGroup(db, {
      id: 'g-admins-first',
      orgId: 'org-1',
      displayName: 'Admins',
      externalId: null,
      mappedRole: null,
      createdAt: '2026-01-15T00:00:00.000Z',
      members: [
        { userId: 'ben', addedAt: '2026-01-16T00:00:00.000Z' },
        { userId: 'cid', addedAt: '2026-01-17T00:00:00.000Z' },
        // Ann is in both; her earliest seat is the one that should remain.
        { userId: 'ann', addedAt: '2026-01-20T00:00:00.000Z' },
      ],
    })

    // The whole point: this used to throw, on every start.
    await migrate(db)

    const merged = await groups(db)
    expect(merged).toHaveLength(1)
    expect(merged[0]).toMatchObject({
      id: 'g-admins-first',
      display_name: 'Admins',
      created_at: '2026-01-15T00:00:00.000Z',
      // Disagreement leaves the survivor unmapped for an admin to map again.
      mapped_role: null,
      // The survivor had no external id, so the IdP reference is not lost.
      external_id: 'idp-admins-2',
    })
    const members = await db.all<{ user_id: string; added_at: string }>(
      'SELECT user_id, added_at FROM scim_group_members WHERE group_id = $1 ORDER BY user_id',
      ['g-admins-first'],
    )
    expect(members).toEqual([
      { user_id: 'ann', added_at: '2026-01-20T00:00:00.000Z' },
      { user_id: 'ben', added_at: '2026-01-16T00:00:00.000Z' },
      { user_id: 'cid', added_at: '2026-01-17T00:00:00.000Z' },
    ])
    // Org roles did not move in either direction.
    expect(
      await db.all('SELECT user_id, role FROM memberships ORDER BY user_id'),
    ).toEqual([
      { user_id: 'ann', role: 'admin' },
      { user_id: 'ben', role: 'member' },
      { user_id: 'cid', role: 'member' },
    ])

    // The index exists now and enforces case-insensitive uniqueness.
    await expect(
      seedGroup(db, {
        id: 'g-again',
        orgId: 'org-1',
        displayName: 'ADMINS',
        createdAt: '2026-03-01T00:00:00.000Z',
      }),
    ).rejects.toThrow()

    // Re-running startup is a no-op.
    await migrate(db)
    expect(await groups(db)).toEqual(merged)
  })

  it('keeps a mapping every colliding group agreed on, and scopes merges to one org', async () => {
    db = await preV40Db()
    await seedOrg(db, 'org-1', [
      ['ann', 'admin'],
      ['ben', 'admin'],
    ])
    await seedOrg(db, 'org-2', [['cid', 'member']])

    // Three-way collision, all admin-mapped: nobody is in a non-admin half,
    // so the mapping is not an escalation and it survives.
    for (const [id, displayName, createdAt, userId] of [
      ['g1', 'Ops', '2026-01-01T00:00:00.000Z', 'ann'],
      ['g2', 'ops', '2026-01-02T00:00:00.000Z', 'ben'],
      ['g3', 'OPS', '2026-01-03T00:00:00.000Z', 'ben'],
    ] as const) {
      await seedGroup(db, {
        id,
        orgId: 'org-1',
        displayName,
        externalId: id === 'g1' ? 'idp-ops' : `idp-${id}`,
        mappedRole: 'admin',
        createdAt,
        members: [{ userId, addedAt: createdAt }],
      })
    }
    // Admin against member is still a disagreement.
    await seedGroup(db, {
      id: 'h1',
      orgId: 'org-1',
      displayName: 'Staff',
      mappedRole: 'member',
      createdAt: '2026-01-01T00:00:00.000Z',
    })
    await seedGroup(db, {
      id: 'h2',
      orgId: 'org-1',
      displayName: 'staff',
      mappedRole: 'admin',
      createdAt: '2026-01-02T00:00:00.000Z',
    })
    // The same name in another org is not a collision at all.
    await seedGroup(db, {
      id: 'g-other',
      orgId: 'org-2',
      displayName: 'ops',
      mappedRole: 'member',
      createdAt: '2026-01-04T00:00:00.000Z',
      members: [{ userId: 'cid', addedAt: '2026-01-04T00:00:00.000Z' }],
    })
    // Equal creation times break on id, so the survivor never depends on
    // the order rows happen to come back in.
    await seedGroup(db, {
      id: 't-b',
      orgId: 'org-2',
      displayName: 'team',
      createdAt: '2026-01-05T00:00:00.000Z',
    })
    await seedGroup(db, {
      id: 't-a',
      orgId: 'org-2',
      displayName: 'Team',
      createdAt: '2026-01-05T00:00:00.000Z',
    })

    await migrate(db)

    const all = await groups(db)
    expect(all.map((g) => [g.org_id, g.id, g.display_name, g.mapped_role])).toEqual([
      ['org-1', 'g1', 'Ops', 'admin'],
      ['org-1', 'h1', 'Staff', null],
      ['org-2', 'g-other', 'ops', 'member'],
      ['org-2', 't-a', 'Team', null],
    ])
    // The survivor's own external id wins over the losers'.
    expect(all[0]?.external_id).toBe('idp-ops')
    expect(
      await db.all('SELECT user_id FROM scim_group_members WHERE group_id = $1 ORDER BY user_id', [
        'g1',
      ]),
    ).toEqual([{ user_id: 'ann' }, { user_id: 'ben' }])
  })
})
