// Optional SDK agent launched from an existing Agentic IDE terminal.
// The native IDE Codex integration remains the default.
import { Codex } from '@openai/codex-sdk'
import { createInterface } from 'node:readline/promises'
import { stdin, stdout } from 'node:process'

const env = Object.fromEntries(['HOME', 'PATH', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'TERM', 'CODEX_HOME', 'OPENAI_API_KEY', 'CODEX_API_KEY']
  .filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]]))
const codex = new Codex({ env })
const options = {
  workingDirectory: process.cwd(),
  sandboxMode: 'workspace-write',
  networkAccessEnabled: true
}
const thread = process.argv[2] ? codex.resumeThread(process.argv[2], options) : codex.startThread(options)
const input = createInterface({ input: stdin, output: stdout })
try {
  while (true) {
    const prompt = (await input.question('Codex> ')).trim()
    if (prompt === '/exit') break
    if (!prompt) continue
    const { events } = await thread.runStreamed(prompt)
    for await (const event of events) {
      if (event.type === 'item.completed') console.log(JSON.stringify(event.item))
      if (event.type === 'turn.completed') console.log('Usage:', JSON.stringify(event.usage))
      if (event.type === 'turn.failed' || event.type === 'error') console.error(event.type)
    }
    if (thread.id) console.log('Resume thread:', thread.id)
  }
} finally {
  input.close()
}
