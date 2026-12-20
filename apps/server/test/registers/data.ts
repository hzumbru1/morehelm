/**
 * The pure data-owners checker, plus the two source readers it cross-checks.
 *
 * The checker takes plain data — a register, a schema description, and the
 * transient, cold and cleanup lists — because a guard nobody can feed a
 * doctored schema is a guard nobody has actually tested. The real test
 * builds those inputs from PGlite's information_schema and from the source
 * itself; the self-tests mutate copies and watch each rule bite.
 */
import { ownerColumns, type DataOwner } from '../../src/data-owners.js'
import { callsIn, resolveFunction, ts, type SourceSet } from './source.js'

export interface SchemaTable {
  table: string
  columns: Array<{ name: string; nullable: boolean }>
}

export type SensitiveColumnCategory = 'identity' | 'org-scope' | 'device-scope' | 'credential'

const REGISTER_PATH = 'apps/server/src/data-owners.ts'

/**
 * Classify columns that carry user identity, org/device scope, or credential
 * material. Any matching column MUST be declared as an owner/scope column or
 * explicitly explained in `explainedColumns` — and `instance`/`org` entries
 * cannot waive scope-breaking columns.
 */
export function classifySensitiveColumn(name: string): SensitiveColumnCategory | undefined {
  if (name === 'user_id' || name.endsWith('_user_id') || name === 'created_by' || name.endsWith('_by')) {
    return 'identity'
  }
  if (name === 'org_id' || name.endsWith('_org_id')) {
    return 'org-scope'
  }
  if (name === 'device_id' || name.endsWith('_device_id')) {
    return 'device-scope'
  }
  if (
    name.endsWith('_ciphertext') ||
    name === 'token_hash' ||
    name.endsWith('_token_hash') ||
    name === 'code_hash' ||
    name.endsWith('_code_hash') ||
    name === 'password_hash' ||
    name.endsWith('_password_hash') ||
    name === 'code_verifier' ||
    name === 'recovery_hashes_json' ||
    name.endsWith('_token') ||
    name.endsWith('_secret') ||
    (/(?:^|_)(?:password|api_key|secret)(?:_|$)/.test(name) && !name.endsWith('_sha256'))
  ) {
    return 'credential'
  }
  return undefined
}

export function checkDataOwners(input: {
  register: readonly DataOwner[]
  schema: readonly SchemaTable[]
  transientTables: ReadonlySet<string>
  /** Cold-archive table name to whether new archival still takes it. */
  coldTables: ReadonlyMap<string, boolean>
  cleanupTables: ReadonlySet<string>
}): string[] {
  const problems: string[] = []
  const declared = new Map<string, DataOwner>()
  for (const entry of input.register) {
    if (declared.has(entry.table)) {
      problems.push(
        `[duplicate-entry] ${REGISTER_PATH} (${entry.table}): declared twice in DATA_OWNERS. Remove the duplicate entry.`,
      )
    }
    declared.set(entry.table, entry)
    if (entry.access.trim().length < 20) {
      problems.push(
        `[missing-access] ${REGISTER_PATH} (${entry.table}): needs a real access rule (>= 20 chars), not a placeholder.`,
      )
    }
    if (entry.retention.trim().length < 15) {
      problems.push(
        `[missing-retention] ${REGISTER_PATH} (${entry.table}): needs to declare how long its rows live (>= 15 chars).`,
      )
    }
    if (entry.offboarding.note.trim().length < 15) {
      problems.push(
        `[missing-offboarding] ${REGISTER_PATH} (${entry.table}): needs to declare what offboarding does, or why it leaves the table alone (>= 15 chars).`,
      )
    }
  }
  const actual = new Map(input.schema.map((t) => [t.table, t]))
  for (const table of input.schema) {
    if (!declared.has(table.table)) {
      problems.push(
        `[undeclared-table] ${REGISTER_PATH} (${table.table}): exists in the migrated schema but is missing from DATA_OWNERS. Add an entry declaring its scope, columns, access, retention, and offboarding.`,
      )
    }
  }
  for (const entry of input.register) {
    const table = actual.get(entry.table)
    if (!table) {
      problems.push(
        `[stale-entry] ${REGISTER_PATH} (${entry.table}): declared in DATA_OWNERS but no longer exists in the schema. Remove the stale entry.`,
      )
      continue
    }
    const columns = new Map(table.columns.map((c) => [c.name, c]))
    const owned = new Set(ownerColumns(entry))
    for (const column of owned) {
      if (!columns.has(column)) {
        problems.push(
          `[missing-owner-column] ${REGISTER_PATH} (${entry.table}.${column}): declared as an owner column but does not exist in the schema. Update columns on the entry.`,
        )
      }
    }
    const nullable = [...owned].filter((c) => columns.get(c)?.nullable)
    if (nullable.length > 0 && !entry.nullOwner) {
      problems.push(
        `[null-owner] ${REGISTER_PATH} (${entry.table}): allows NULL in owner column(s) ${nullable.join(', ')}. Add nullOwner explaining what a NULL owner means.`,
      )
    }
    if (entry.scope === 'parent' && !declared.has(entry.parentTable)) {
      problems.push(
        `[missing-parent] ${REGISTER_PATH} (${entry.table}): inherits its owner from ${entry.parentTable}, which is not declared in DATA_OWNERS.`,
      )
    }

    // Column tripwire: every identity, scope, or credential column must be
    // accounted for as an owner column or explained in explainedColumns, and
    // instance/org entries cannot wave away scope-breaking columns.
    const explained = entry.explainedColumns ?? {}
    for (const [colName, note] of Object.entries(explained)) {
      if (!columns.has(colName)) {
        problems.push(
          `[stale-explained-column] ${REGISTER_PATH} (${entry.table}.${colName}): listed in explainedColumns but does not exist in the schema. Remove the stale key.`,
        )
      } else if (owned.has(colName)) {
        problems.push(
          `[redundant-explained-column] ${REGISTER_PATH} (${entry.table}.${colName}): already declared in columns; remove it from explainedColumns.`,
        )
      } else if (note.trim().length < 15) {
        problems.push(
          `[weak-explained-column] ${REGISTER_PATH} (${entry.table}.${colName}): explainedColumns note must be a real explanation (>= 15 chars).`,
        )
      }
    }

    for (const col of table.columns) {
      const category = classifySensitiveColumn(col.name)
      if (!category) continue

      if (entry.scope === 'instance' && (category === 'identity' || category === 'org-scope' || category === 'device-scope')) {
        problems.push(
          `[scope-mismatch] ${REGISTER_PATH} (${entry.table}.${col.name}): ${category} column cannot live in an 'instance'-scoped table. Declare the table with a user/org/device/parent/mixed scope instead.`,
        )
        continue
      }
      if (entry.scope === 'org' && category === 'device-scope') {
        problems.push(
          `[scope-mismatch] ${REGISTER_PATH} (${entry.table}.${col.name}): ${category} column cannot live in a plain 'org'-scoped table. Declare the table as 'device', 'user-in-org', 'parent', or 'mixed' instead.`,
        )
        continue
      }
      if (owned.has(col.name)) continue
      if (Object.prototype.hasOwnProperty.call(explained, col.name)) continue

      problems.push(
        `[sensitive-column] ${REGISTER_PATH} (${entry.table}.${col.name}): undeclared ${category} column. Either declare it as an owner column in ${entry.table}'s scope or explain why it does not widen ownership in explainedColumns: { ${col.name}: '...' }.`,
      )
    }
  }

  // Backup: live credentials never travel, and the register has to agree
  // with the list backup.ts actually uses.
  const registerTransient = new Set(input.register.filter((e) => e.backup === 'transient').map((e) => e.table))
  for (const table of input.transientTables) {
    if (!registerTransient.has(table)) {
      problems.push(
        `[backup-mismatch] ${REGISTER_PATH} (${table}): backup.ts treats ${table} as transient, so declare backup: 'transient' in DATA_OWNERS.`,
      )
    }
  }
  for (const table of registerTransient) {
    if (!input.transientTables.has(table)) {
      problems.push(
        `[backup-mismatch] ${REGISTER_PATH} (${table}): declared backup: 'transient' in DATA_OWNERS, but backup.ts would export it. Add ${table} to TRANSIENT_TABLES or change backup.`,
      )
    }
  }
  for (const entry of input.register.filter((e) => e.backup === 'claimed-rows-only')) {
    if (entry.table !== 'pairing_codes') {
      problems.push(
        `[backup-mismatch] ${REGISTER_PATH} (${entry.table}): claims backup: 'claimed-rows-only', a shape only pairing_codes implements.`,
      )
    }
  }

  // Cold archive: what retention compresses, what it only thaws from old
  // payloads, and what stays hot.
  for (const [table, archived] of input.coldTables) {
    const entry = declared.get(table)
    const expected = archived ? 'archived' : 'legacy-payload-only'
    if (entry && entry.cold !== expected) {
      problems.push(
        `[cold-archive-mismatch] ${REGISTER_PATH} (${table}): conversation-cold-archive.ts treats ${table} as '${expected}', so declare cold: '${expected}' (currently '${entry.cold}').`,
      )
    }
  }
  for (const entry of input.register) {
    if ((entry.cold === 'archived' || entry.cold === 'legacy-payload-only') && !input.coldTables.has(entry.table)) {
      problems.push(
        `[cold-archive-mismatch] ${REGISTER_PATH} (${entry.table}): declared cold: '${entry.cold}', but COLD_TABLES in conversation-cold-archive.ts does not list it.`,
      )
    }
  }

  // Offboarding, both directions. A table cleanup touches without the
  // register saying so is a surprise; a table the register says cleanup
  // touches when it doesn't is a promise nobody kept.
  const registerCleanup = new Set(input.register.filter((e) => e.offboarding.cleanup).map((e) => e.table))
  for (const table of input.cleanupTables) {
    if (!registerCleanup.has(table)) {
      problems.push(
        `[offboarding-mismatch] ${REGISTER_PATH} (${table}): member-cleanup.ts writes ${table}, so declare offboarding with cleaned(...) in DATA_OWNERS.`,
      )
    }
  }
  for (const table of registerCleanup) {
    if (!input.cleanupTables.has(table)) {
      problems.push(
        `[offboarding-mismatch] ${REGISTER_PATH} (${table}): DATA_OWNERS claims offboarding cleans up ${table}, but member-cleanup.ts never writes it. Use kept(...) or add cleanup.`,
      )
    }
  }
  return problems
}

/** Tables member-cleanup.ts writes, including through the helpers it calls. */
export function cleanupTablesFromSource(set: SourceSet): Set<string> {
  const file = set.files.get('member-cleanup.ts')
  if (!file) throw new Error('member-cleanup.ts is missing, which is its own emergency')
  let text = file.text
  for (const call of callsIn(file.sf)) {
    if (call.name.startsWith('.')) continue
    const fn = resolveFunction(set, file, call.name)
    if (fn && fn.file !== file.rel) text += `\n${fn.node.getText()}`
  }
  const tables = new Set<string>()
  for (const match of text.matchAll(/\b(?:DELETE FROM|UPDATE|INSERT INTO)\s+([a-z_]+)/g)) {
    if (match[1]) tables.add(match[1])
  }
  return tables
}

/** The cold archiver's own table list, read from its source. */
export function coldTablesFromSource(set: SourceSet): Map<string, boolean> {
  const file = set.files.get('conversation-cold-archive.ts')
  const init = file?.topVars.get('COLD_TABLES')
  const out = new Map<string, boolean>()
  if (!init || !ts.isArrayLiteralExpression(init)) throw new Error("couldn't read COLD_TABLES")
  for (const element of init.elements) {
    if (!ts.isObjectLiteralExpression(element)) continue
    const prop = (name: string) =>
      element.properties.find((p) => p.name?.getText() === name) as ts.PropertyAssignment | undefined
    const name = prop('name')?.initializer
    if (name && ts.isStringLiteral(name)) {
      out.set(name.text, prop('archive')?.initializer.kind !== ts.SyntaxKind.FalseKeyword)
    }
  }
  return out
}
