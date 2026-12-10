import { appendFile } from 'node:fs/promises'
import { join } from 'node:path'

import { app } from 'electron'

/**
 * Best-effort diagnostic trail for the voice adapters.
 *
 * Edge read-aloud never needed the cloud configuration, so this stays a standalone helper that only
 * needs `userData`: remove the cloud adapter and the Edge path keeps its failure log. Never throws and
 * never blocks the voice pipeline; failures are ignored on purpose.
 */
export async function logVoiceFailure(label: string, detail: Record<string, unknown>): Promise<void> {
  let directory: string | undefined
  try {
    directory = app.getPath('userData')
  } catch {
    return
  }
  const line = `${new Date().toISOString()} ${label} ${JSON.stringify(detail).slice(0, 2000)}\n`
  try {
    await appendFile(join(directory, 'voice-error.log'), line, { mode: 0o600 })
  } catch {
    // diagnostics only
  }
}
