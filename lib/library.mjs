import { readFile, stat } from "node:fs/promises"
import { dirname, join } from "node:path"
import { getLibraryPath } from "./paths.mjs"

/**
 * Load installed skills metadata from Magpie's library.json, including each
 * skill's local install timestamp (birthtime/mtime) so newly added skills are
 * not misclassified as unused zombies. Never returns credentials or private fields.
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

  const skillsDir = join(dirname(path), "library", "skills")
  const list = Array.isArray(parsed?.skills) ? parsed.skills : []

  const items = await Promise.all(
    list
      .filter((s) => s && typeof s.name === "string" && s.name.trim())
      .map(async (s) => {
        const name = s.name.trim()
        const src = s.source && typeof s.source === "object" ? s.source : null
        const kind = src?.kind || "local"
        const repo = src?.repo || (kind === "folder" ? "local-folder" : "")
        const agents = Array.isArray(s.agents) ? s.agents : []

        let installedAt = null
        try {
          const st = await stat(join(skillsDir, name, "SKILL.md"))
          const t = st.birthtimeMs && st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs
          if (Number.isFinite(t) && t > 0) installedAt = Math.floor(t)
        } catch {
          // fallback: leave null
        }

        return {
          name,
          category: kind === "github" ? "github" : kind === "folder" ? "folder" : "local",
          repo,
          enabled: agents.length > 0 && !s.hidden,
          agentsCount: agents.length,
          installedAt,
        }
      })
  )

  return items
}
