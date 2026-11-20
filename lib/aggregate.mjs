const VALID_PAGE_SIZES = new Set([10, 20, 50, 100])
const VALID_SCOPES = new Set(["installed", "enabled", "all", "deleted"])
const VALID_MODES = new Set(["all", "manual", "auto"])

export function clampPageSize(v) {
  const n = Number(v)
  return VALID_PAGE_SIZES.has(n) ? n : 20
}

export function normalizeScope(v) {
  return VALID_SCOPES.has(v) ? v : "installed"
}

export function normalizeTriggerMode(v) {
  return VALID_MODES.has(v) ? v : "all"
}

export function extractPrefix(name) {
  const idx = String(name || "").indexOf("-")
  if (idx <= 0) return ""
  return name.slice(0, idx + 1)
}

/**
 * Dynamically detect prefix groups (e.g. "foo-" shared by >= 3 skills)
 * without hardcoding any user-specific names.
 */
export function computePrefixGroups(librarySkills) {
  const counts = new Map()
  for (const s of librarySkills) {
    const p = extractPrefix(s.name)
    if (p) counts.set(p, (counts.get(p) || 0) + 1)
  }
  return [...counts.entries()]
    .filter(([, count]) => count >= 3)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([prefix, count]) => ({ prefix, count }))
}

export function applyAliases(events, aliases = {}) {
  if (!aliases || typeof aliases !== "object") return events
  const entries = Object.entries(aliases).filter(([k, v]) => k && v && k !== v)
  if (!entries.length) return events
  const map = new Map(entries)
  return events.map((e) => {
    const target = map.get(e.skill)
    return target ? { ...e, skill: target, originalSkill: e.skill } : e
  })
}

export function filterEventsByWindow(events, days, agent = "all", triggerMode = "all", nowMs = Date.now()) {
  const daysNum = Number(days)
  const cutoff = Number.isFinite(daysNum) && daysNum > 0 ? nowMs - daysNum * 86_400_000 : 0
  const mode = normalizeTriggerMode(triggerMode)
  return events.filter((e) => {
    if (cutoff && e.ts < cutoff) return false
    if (agent && agent !== "all" && e.agent !== agent) return false
    const evMode = e.triggerMode === "manual" ? "manual" : "auto"
    if (mode !== "all" && evMode !== mode) return false
    return true
  })
}

function matchesScope(skillMeta, scope) {
  if (scope === "all") return true
  if (scope === "installed") return Boolean(skillMeta?.installed)
  if (scope === "enabled") return Boolean(skillMeta?.installed && skillMeta?.enabled)
  if (scope === "deleted") return !skillMeta?.installed
  return true
}

export function buildSkillStats(
  librarySkills,
  rawEvents,
  {
    days = 30,
    agent = "all",
    scope = "installed",
    triggerMode = "all",
    aliases = {},
    newSkillGraceDays = 7,
    nowMs = Date.now(),
  } = {}
) {
  const normScope = normalizeScope(scope)
  const normMode = normalizeTriggerMode(triggerMode)
  const events = applyAliases(rawEvents, aliases)
  const windowedAll = filterEventsByWindow(events, days, agent, normMode, nowMs)
  const graceMs = Math.max(0, Number(newSkillGraceDays) || 0) * 86_400_000

  const aliasSources = new Map()
  if (aliases && typeof aliases === "object") {
    for (const [oldName, newName] of Object.entries(aliases)) {
      if (oldName && newName && oldName !== newName) {
        if (!aliasSources.has(newName)) aliasSources.set(newName, [])
        aliasSources.get(newName).push(oldName)
      }
    }
  }

  const bySkill = new Map()
  for (const s of librarySkills) {
    bySkill.set(s.name, {
      name: s.name,
      category: s.category,
      repo: s.repo || "",
      managedBy: s.managedBy || "magpie",
      installed: true,
      enabled: s.enabled,
      agentsCount: s.agentsCount,
      installedAt: s.installedAt || null,
      mergedFrom: aliasSources.get(s.name) || [],
      triggers: 0,
      manualTriggers: 0,
      autoTriggers: 0,
      sessionsSet: new Set(),
      agents: {},
      lastUsed: 0,
      firstUsed: 0,
    })
  }

  for (const ev of windowedAll) {
    let row = bySkill.get(ev.skill)
    if (!row) {
      row = {
        name: ev.skill,
        category: "external",
        repo: "",
        managedBy: "none",
        installed: false,
        enabled: false,
        agentsCount: 0,
        installedAt: null,
        mergedFrom: [],
        triggers: 0,
        manualTriggers: 0,
        autoTriggers: 0,
        sessionsSet: new Set(),
        agents: {},
        lastUsed: 0,
        firstUsed: 0,
      }
      bySkill.set(ev.skill, row)
    }
    row.triggers += 1
    if (ev.triggerMode === "manual") row.manualTriggers += 1
    else row.autoTriggers += 1
    if (ev.sessionId) row.sessionsSet.add(`${ev.agent}:${ev.sessionId}`)
    row.agents[ev.agent] = (row.agents[ev.agent] || 0) + 1
    if (ev.ts > row.lastUsed) row.lastUsed = ev.ts
    if (!row.firstUsed || ev.ts < row.firstUsed) row.firstUsed = ev.ts
  }

  const allRows = []
  for (const r of bySkill.values()) {
    const sessions = r.sessionsSet.size
    const isRecentlyInstalled =
      r.installed &&
      r.enabled &&
      r.triggers === 0 &&
      graceMs > 0 &&
      r.installedAt &&
      nowMs - r.installedAt < graceMs

    let status
    if (!r.installed) status = "uninstalled"
    else if (!r.enabled) status = "disabled"
    else if (isRecentlyInstalled) status = "new"
    else if (r.triggers === 0) status = "unused"
    else if (sessions >= 3 || r.triggers >= 5) status = "active"
    else status = "occasional"

    allRows.push({
      name: r.name,
      category: r.category,
      repo: r.repo,
      managedBy: r.managedBy,
      installed: r.installed,
      enabled: r.enabled,
      agentsCount: r.agentsCount,
      installedAt: r.installedAt,
      mergedFrom: r.mergedFrom,
      triggers: r.triggers,
      manualTriggers: r.manualTriggers,
      autoTriggers: r.autoTriggers,
      sessions,
      agents: r.agents,
      topAgent: Object.entries(r.agents).sort((a, b) => b[1] - a[1])[0]?.[0] || "",
      lastUsed: r.lastUsed || null,
      status,
    })
  }

  const scopedRows = allRows.filter((r) => matchesScope(r, normScope))
  const allowedNames = new Set(scopedRows.map((r) => r.name))
  const scopedEvents = windowedAll.filter((e) => allowedNames.has(e.skill))

  return { rows: scopedRows, allRows, windowed: scopedEvents, allEventsAliased: events }
}

export function buildOverview(
  librarySkills,
  rawEvents,
  {
    days = 30,
    agent = "all",
    scope = "installed",
    triggerMode = "all",
    aliases = {},
    newSkillGraceDays = 7,
    nowMs = Date.now(),
  } = {}
) {
  const normScope = normalizeScope(scope)
  const normMode = normalizeTriggerMode(triggerMode)
  const { rows, allRows, windowed, allEventsAliased } = buildSkillStats(librarySkills, rawEvents, {
    days,
    agent,
    scope: normScope,
    triggerMode: normMode,
    aliases,
    newSkillGraceDays,
    nowMs,
  })

  const installedRows = allRows.filter((r) => r.installed)
  const enabledRows = installedRows.filter((r) => r.enabled)
  const activeInstalled = enabledRows.filter((r) => r.triggers > 0)
  const unusedEnabled = enabledRows.filter((r) => r.status === "unused")
  const newEnabled = enabledRows.filter((r) => r.status === "new")
  const deletedInWindow = allRows.filter((r) => !r.installed && r.triggers > 0)

  const uniqueSessions = new Set(windowed.map((e) => `${e.agent}:${e.sessionId}`))
  let manualTriggers = 0
  let autoTriggers = 0
  for (const e of windowed) {
    if (e.triggerMode === "manual") manualTriggers += 1
    else autoTriggers += 1
  }

  const agentCounts = {}
  for (const e of windowed) {
    agentCounts[e.agent] = (agentCounts[e.agent] || 0) + 1
  }
  const allAgents = [...new Set(allEventsAliased.map((e) => e.agent))].sort()

  const topSkills = [...rows]
    .filter((r) => r.triggers > 0)
    .sort((a, b) => b.sessions - a.sessions || b.triggers - a.triggers || a.name.localeCompare(b.name))
    .slice(0, 15)

  const bucketDays = Number(days) > 0 ? Math.min(Number(days), 30) : 30
  const dayBuckets = new Map()
  const todayStart = new Date(nowMs)
  todayStart.setHours(0, 0, 0, 0)
  for (let i = bucketDays - 1; i >= 0; i--) {
    const d = new Date(todayStart.getTime() - i * 86_400_000)
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
    dayBuckets.set(key, { date: key, triggers: 0, manual: 0, auto: 0, sessions: new Set() })
  }
  for (const e of windowed) {
    const d = new Date(e.ts)
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
    const b = dayBuckets.get(key)
    if (b) {
      b.triggers += 1
      if (e.triggerMode === "manual") b.manual += 1
      else b.auto += 1
      b.sessions.add(`${e.agent}:${e.sessionId}`)
    }
  }
  const dailyTrend = [...dayBuckets.values()].map((b) => ({
    date: b.date,
    triggers: b.triggers,
    manual: b.manual,
    auto: b.auto,
    sessions: b.sessions.size,
  }))

  return {
    generatedAt: nowMs,
    days: Number(days) || 0,
    agent,
    scope: normScope,
    triggerMode: normMode,
    availableAgents: allAgents,
    prefixGroups: computePrefixGroups(librarySkills),
    kpis: {
      totalInstalled: installedRows.length,
      totalEnabled: enabledRows.length,
      usedEnabledCount: activeInstalled.length,
      unusedEnabledCount: unusedEnabled.length,
      newEnabledCount: newEnabled.length,
      deletedWithHistoryCount: deletedInWindow.length,
      totalTriggers: windowed.length,
      manualTriggers,
      autoTriggers,
      totalSessions: uniqueSessions.size,
      topSkill: topSkills[0]?.name || "",
      topSkillSessions: topSkills[0]?.sessions || 0,
    },
    agentBreakdown: Object.entries(agentCounts)
      .map(([name, triggers]) => ({ name, triggers }))
      .sort((a, b) => b.triggers - a.triggers),
    topSkills,
    dailyTrend,
  }
}

export function querySkillsPage(librarySkills, rawEvents, params = {}) {
  const days = params.days ?? 30
  const agent = params.agent || "all"
  const scope = normalizeScope(params.scope)
  const triggerMode = normalizeTriggerMode(params.triggerMode)
  const q = String(params.q || "").trim().toLowerCase()
  const category = params.category || "all"
  const status = params.status || "all"
  const prefix = params.prefix || "all"
  const sortBy = params.sortBy || "sessions"
  const order = params.order === "asc" ? "asc" : "desc"
  const pageSize = clampPageSize(params.pageSize)
  const rawPage = Math.max(1, parseInt(params.page, 10) || 1)

  const { rows } = buildSkillStats(librarySkills, rawEvents, {
    days,
    agent,
    scope,
    triggerMode,
    aliases: params.aliases || {},
    newSkillGraceDays: params.newSkillGraceDays ?? 7,
    nowMs: params.nowMs || Date.now(),
  })

  const knownPrefixes = new Set(computePrefixGroups(librarySkills).map((g) => g.prefix))

  const filtered = rows.filter((r) => {
    if (q && !r.name.toLowerCase().includes(q) && !r.repo.toLowerCase().includes(q)) return false
    if (category !== "all" && r.category !== category) return false
    if (status !== "all" && r.status !== status) return false
    if (prefix !== "all") {
      const p = extractPrefix(r.name)
      if (prefix === "__other__") {
        if (knownPrefixes.has(p)) return false
      } else if (p !== prefix) {
        return false
      }
    }
    return true
  })

  const dir = order === "asc" ? 1 : -1
  filtered.sort((a, b) => {
    let cmp = 0
    switch (sortBy) {
      case "name":
        cmp = a.name.localeCompare(b.name)
        break
      case "category":
        cmp = a.category.localeCompare(b.category)
        break
      case "status":
        cmp = a.status.localeCompare(b.status)
        break
      case "triggers":
        cmp = a.triggers - b.triggers
        break
      case "manualTriggers":
        cmp = a.manualTriggers - b.manualTriggers
        break
      case "lastUsed":
        cmp = (a.lastUsed || 0) - (b.lastUsed || 0)
        break
      case "sessions":
      default:
        cmp = a.sessions - b.sessions
        break
    }
    if (cmp !== 0) return cmp * dir
    return b.triggers - a.triggers || a.name.localeCompare(b.name)
  })

  const total = filtered.length
  const totalPages = Math.max(1, Math.ceil(total / pageSize))
  const page = Math.min(rawPage, totalPages)
  const start = (page - 1) * pageSize
  const items = filtered.slice(start, start + pageSize)

  return { items, total, page, pageSize, totalPages, sortBy, order }
}

export function queryEventsPage(librarySkills, rawEvents, params = {}) {
  const days = params.days ?? 30
  const agent = params.agent || "all"
  const scope = normalizeScope(params.scope)
  const triggerMode = normalizeTriggerMode(params.triggerMode)
  const skill = String(params.skill || "").trim().toLowerCase()
  const q = String(params.q || "").trim().toLowerCase()
  const sortBy = params.sortBy || "ts"
  const order = params.order === "asc" ? "asc" : "desc"
  const pageSize = clampPageSize(params.pageSize)
  const rawPage = Math.max(1, parseInt(params.page, 10) || 1)

  const { windowed } = buildSkillStats(librarySkills, rawEvents, {
    days,
    agent,
    scope,
    triggerMode,
    aliases: params.aliases || {},
    newSkillGraceDays: params.newSkillGraceDays ?? 7,
    nowMs: params.nowMs || Date.now(),
  })

  const filtered = windowed.filter((e) => {
    if (skill && e.skill.toLowerCase() !== skill) return false
    if (q && !e.skill.toLowerCase().includes(q) && !e.agent.toLowerCase().includes(q) && !(e.project || "").toLowerCase().includes(q)) {
      return false
    }
    return true
  })

  const dir = order === "asc" ? 1 : -1
  filtered.sort((a, b) => {
    let cmp = 0
    switch (sortBy) {
      case "skill":
        cmp = a.skill.localeCompare(b.skill)
        break
      case "agent":
        cmp = a.agent.localeCompare(b.agent)
        break
      case "triggerMode":
        cmp = (a.triggerMode || "auto").localeCompare(b.triggerMode || "auto")
        break
      case "method":
        cmp = (a.method || "").localeCompare(b.method || "")
        break
      case "project":
        cmp = (a.project || "").localeCompare(b.project || "")
        break
      case "ts":
      default:
        cmp = a.ts - b.ts
        break
    }
    return cmp !== 0 ? cmp * dir : b.ts - a.ts
  })

  const total = filtered.length
  const totalPages = Math.max(1, Math.ceil(total / pageSize))
  const page = Math.min(rawPage, totalPages)
  const start = (page - 1) * pageSize
  const items = filtered.slice(start, start + pageSize)

  return { items, total, page, pageSize, totalPages, sortBy, order }
}
