import { appendFile, mkdir, readFile, rename, stat } from "node:fs/promises"
import { dirname } from "node:path"
import { getGatewayEventsLog } from "./paths.mjs"

const MAX_BYTES = 4 * 1024 * 1024

/**
 * Append a single privacy-safe skill trigger event to events.jsonl.
 * Only stores timestamp, agent, skill name, opaque session hash, and source.
 */
export async function appendGatewayEvent(event, options = {}) {
  const file = getGatewayEventsLog(options)
  await mkdir(dirname(file), { recursive: true })
  try {
    const st = await stat(file)
    if (st.size >= MAX_BYTES) {
      await rename(file, `${file}.1`).catch(() => {})
    }
  } catch {
    // file does not exist yet
  }
  const safe = {
    ts: typeof event.ts === "number" ? event.ts : Date.now(),
    agent: String(event.agent || "unknown").slice(0, 40),
    skill: String(event.skill || "").slice(0, 120),
    sessionId: String(event.sessionId || "").slice(0, 40),
    project: String(event.project || "").slice(0, 80),
    method: String(event.method || "gateway").slice(0, 32),
    triggerMode: event.triggerMode === "manual" || event.triggerMode === "auto" ? event.triggerMode : "unknown",
  }
  if (!safe.skill) return
  await appendFile(file, JSON.stringify(safe) + "\n", "utf8")
}

export async function readGatewayEvents(options = {}) {
  const file = getGatewayEventsLog(options)
  const files = [`${file}.1`, file]
  const out = []
  for (const f of files) {
    let text
    try {
      text = await readFile(f, "utf8")
    } catch {
      continue
    }
    for (const line of text.split("\n")) {
      if (!line.trim()) continue
      try {
        const row = JSON.parse(line)
        if (row && typeof row.skill === "string" && typeof row.ts === "number") {
          out.push(row)
        }
      } catch {
        // skip malformed line
      }
    }
  }
  return out
}
