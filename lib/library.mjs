import { readdir, readFile, stat } from "node:fs/promises"
import { dirname, join } from "node:path"
import { getExternalSkillRoots, getLibraryPath } from "./paths.mjs"

async function getSkillMtime(skillMdPath) {
  try {
    const st = await stat(skillMdPath)
    const t = st.birthtimeMs && st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs
    return Number.isFinite(t) && t > 0 ? Math.floor(t) : null
  } catch {
    return null
  }
}

async function scanSkillDir(dir, sourceLabel, category) {
  const found = []
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return found
  }
  for (const ent of entries) {
    if (ent.name.startsWith(".")) continue
    const entryPath = join(dir, ent.name)
    const directSkillMd = join(entryPath, "SKILL.md")
    const installedAt = await getSkillMtime(directSkillMd)
    if (installedAt !== null) {
      found.push({
        name: ent.name,
        category,
        repo: sourceLabel,
        managedBy: category,
        enabled: true,
        agentsCount: 1,
        installedAt,
      })
      continue
    }
    // Check nested plugin-style bundle: <dir>/<bundle>/skills/<subskill>/SKILL.md
    const nestedDir = join(entryPath, "skills")
    let nestedEntries
    try {
      nestedEntries = await readdir(nestedDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const sub of nestedEntries) {
      if (sub.name.startsWith(".")) continue
      const subAt = await getSkillMtime(join(nestedDir, sub.name, "SKILL.md"))
      if (subAt !== null) {
        found.push({
          name: `${ent.name}-${sub.name}`,
          category,
          repo: `${sourceLabel}:${ent.name}`,
          managedBy: category,
          enabled: true,
          agentsCount: 1,
          installedAt: subAt,
        })
      }
    }
  }
  return found
}

async function scanEnabledClaudePlugins(roots) {
  let settings
  let installed
  try {
    settings = JSON.parse(await readFile(roots.claudeSettings, "utf8"))
    installed = JSON.parse(await readFile(roots.claudeInstalledPlugins, "utf8"))
  } catch {
    return []
  }

  const enabledMap = settings?.enabledPlugins || {}
  const pluginsMap = installed?.plugins || {}
  const found = []

  for (const [pluginKey, isEnabled] of Object.entries(enabledMap)) {
    if (isEnabled !== true) continue
    const installs = pluginsMap[pluginKey]
    const installPath = Array.isArray(installs) ? installs[0]?.installPath : null
    if (!installPath) continue
    const pluginShort = pluginKey.split("@")[0] || pluginKey
    const skillsDir = join(installPath, "skills")
    const items = await scanSkillDir(skillsDir, `claude-plugin:${pluginShort}`, "client")
    found.push(...items)
  }
  return found
}

/**
 * Load installed skills from BOTH Magpie's library.json AND unmanaged local
 * client/builtin/enabled-plugin skill directories.
 * Never returns credentials or private fields.
 */
export async function loadLibrarySkills(options = {}) {
  const byName = new Map()
  const path = getLibraryPath(options)

  // 1. Primary source: Magpie library.json
  try {
    const raw = await readFile(path, "utf8")
    const parsed = JSON.parse(raw)
    const skillsDir = join(dirname(path), "library", "skills")
    const list = Array.isArray(parsed?.skills) ? parsed.skills : []

    const magpieItems = await Promise.all(
      list
        .filter((s) => s && typeof s.name === "string" && s.name.trim())
        .map(async (s) => {
          const name = s.name.trim()
          const src = s.source && typeof s.source === "object" ? s.source : null
          const kind = src?.kind || "local"
          const repo = src?.repo || (kind === "folder" ? "local-folder" : "")
          const agents = Array.isArray(s.agents) ? s.agents : []
          const installedAt = await getSkillMtime(join(skillsDir, name, "SKILL.md"))

          return {
            name,
            category: kind === "github" ? "github" : kind === "folder" ? "folder" : "local",
            repo,
            managedBy: "magpie",
            enabled: agents.length > 0 && !s.hidden,
            agentsCount: agents.length,
            installedAt,
          }
        })
    )
    for (const item of magpieItems) byName.set(item.name, item)
  } catch {
    // library.json missing or unreadable; still discover unmanaged skills
  }

  // 2. Secondary sources: unmanaged client dirs, enabled Claude plugins, client builtins
  if (options.includeUnmanaged !== false) {
    const roots = getExternalSkillRoots(options)
    const batches = await Promise.all([
      ...roots.clientDirs.map((r) => scanSkillDir(r.dir, r.source, "client")),
      scanEnabledClaudePlugins(roots),
      ...roots.builtinDirs.map((r) => scanSkillDir(r.dir, r.source, "builtin")),
    ])
    for (const list of batches) {
      for (const item of list) {
        if (!byName.has(item.name)) {
          byName.set(item.name, item)
        }
      }
    }
  }

  return [...byName.values()]
}
