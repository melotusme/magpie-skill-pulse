import { readFile } from "node:fs/promises"
import { getLibraryPath } from "./paths.mjs"

/**
 * Load installed skills metadata from Magpie's library.json.
 * Never returns credentials or private fields.
 */
export async function loadLibrarySkills(options = {}) {
  const path = getLibraryPath(options)
  let raw
  try {
    raw = await readFile(path, "utf8")
  } catch {
    return []
  }

  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }

  const list = Array.isArray(parsed?.skills) ? parsed.skills : []
  return list
    .filter((s) => s && typeof s.name === "string" && s.name.trim())
    .map((s) => {
      const src = s.source && typeof s.source === "object" ? s.source : null
      const kind = src?.kind || "local"
      const repo = src?.repo || (kind === "folder" ? "local-folder" : "")
      const agents = Array.isArray(s.agents) ? s.agents : []
      return {
        name: s.name.trim(),
        category: kind === "github" ? "github" : kind === "folder" ? "folder" : "local",
        repo,
        enabled: agents.length > 0 && !s.hidden,
        agentsCount: agents.length,
      }
    })
}
