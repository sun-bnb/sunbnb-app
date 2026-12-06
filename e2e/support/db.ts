import { execFileSync, execSync } from 'child_process'
import path from 'path'
import { databaseUrl, isRemote } from './env'

// Direct SQL against the database the suite is bound to, synchronously: the LOCAL dev Postgres
// (docker) by default, the shared TEST database with E2E_TARGET=test (via remote-psql.cjs, which
// needs no psql binary). e2e specs must create their own rows and delete them afterwards — never
// depend on (or litter) shared data.

export function psql(sql: string): string {
  if (isRemote()) {
    return execFileSync(process.execPath, [path.join(__dirname, 'remote-psql.cjs')], {
      input: sql,
      encoding: 'utf8',
      env: { ...process.env, E2E_DATABASE_URL: databaseUrl() },
    })
  }
  return execSync(`docker exec -i sunbnb-postgres psql -U postgres -d postgres -v ON_ERROR_STOP=1 -tA`, {
    input: sql,
    encoding: 'utf8',
  })
}
