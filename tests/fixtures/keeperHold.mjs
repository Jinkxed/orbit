// Imported ahead of a keeper run from source (`--import`), it holds the keeper's start, as an endpoint-security agent
// holds a program's exec, until `keeper.hold` exists in its ORBIT_HOME. It writes its pid to `keeper.hold.pid` first, so a
// test sees the held keeper run. With the file there it lets the keeper start at once. Once its ORBIT_HOME is gone (its
// test is over), it exits, so a keeper its test never got to stop is not left held.
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const home = process.env.ORBIT_HOME ?? '/nonexistent'
const hold = join(home, 'keeper.hold')
writeFileSync(`${hold}.pid`, String(process.pid))
while (!existsSync(hold)) {
  if (!existsSync(home)) process.exit(1)
  await new Promise((r) => setTimeout(r, 50))
}
