// Runs ONE sql statement against the database named by E2E_DATABASE_URL and prints the rows like
// `psql -tA` (cells joined by "|", booleans as t/f). Used by support/db.ts when E2E_TARGET=test
// (no psql binary, no docker). The URL is read from the environment and never printed.
const { Client } = require('pg')

async function main() {
  const sql = require('fs').readFileSync(0, 'utf8')
  const client = new Client({ connectionString: process.env.E2E_DATABASE_URL })
  await client.connect()
  try {
    const res = await client.query({ text: sql, rowMode: 'array' })
    const rows = Array.isArray(res) ? res[res.length - 1].rows : res.rows
    for (const row of rows) {
      console.log(row.map((c) => (c === true ? 't' : c === false ? 'f' : c === null ? '' : String(c))).join('|'))
    }
  } finally {
    await client.end()
  }
}
main().catch((err) => {
  console.error(String(err.message || err).split('\n')[0])
  process.exit(1)
})
