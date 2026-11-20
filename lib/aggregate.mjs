const VALID_PAGE_SIZES = new Set([10, 20, 50, 100])

export function clampPageSize(v) {
  const n = Number(v)
  return VALID_PAGE_SIZES.has(n) ? n : 20
}

export function filterEventsByWindow(events, days, agent = "all", nowMs = Date.now()) {
  const daysNum = Number(days)
  const cutoff = Number.isFinite(daysNum) && daysNum > 0 ? nowMs - daysNum * 86_400_000 : 0
  return events.filter((e) => {
    if (cutoff && e.ts < cutoff) return false
    if (agent && agent !== "all" && e.agent !== agent) return false
    return true
  })
}

/**
 * Build combined per-skill statistics joining Magpie library inventory with observed trigger events.
 */
export function buildSkillStats(librarySkills, events, { days = 30, agent = "all", nowMs = Date.now() } = {}) {
  const windowed = filterEventsByWindow(events, days, agent, nowMs)
  const bySkill = new Map()

  for (const s of librarySkills) {
    bySkill.set(s.name, {
      name: s.name,
      category: s.category,
      repo: s.repo || "",
      installed: true,
      enabled: s.enabled,
      agentsCount: s.agentsCount,
      triggers: 0,
      sessionsSet: new Set(),
      agents: {},
      lastUsed: 0,
      firstUsed: 0,
    })
  }

  for (const ev of windowed) {
    let row = bySkill.get(ev.skill)
    if (!row) {
      row = {
        name: ev.skill,
        category: "external",
        repo: "",
        installed: false,
        enabled: false,
        agentsCount: 0,
        triggers: 0,
        sessionsSet: new Set(),
        agents: {},
        lastUsed: 0,
        firstUsed: 0,
      }
      bySkill.set(ev.skill, row)
    }
    row.triggers += 1
    if (ev.sessionId) row.sessionsSet.add(`${ev.agent}:${ev.sessionId}`)
    row.agents[ev.agent] = (row.agents[ev.agent] || 0) + 1
    if (ev.ts > row.lastUsed) row.lastUsed = ev.ts
    if (!row.firstUsed || ev.ts < row.firstUsed) row.firstUsed = ev.ts
  }

  const rows = []
  for (const r of bySkill.values()) {
    const sessions = r.sessionsSet.size
    let status
    if (!r.installed) status = "uninstalled"
    else if (!r.enabled) status = "disabled"
    else if (r.triggers === 0) status = "unused"
    else if (sessions >= 3 || r.triggers >= 5) status = "active"
    else status = "occasional"

    rows.push({
      name: r.name,
      category: r.category,
      repo: r.repo,
      installed: r.installed,
      enabled: r.enabled,
      agentsCount: r.agentsCount,
      triggers: r.triggers,
      sessions,
      agents: r.agents,
      topAgent: Object.entries(r.agents).sort((a, b) => b[1] - a[1])[0]?.[0] || "",
      lastUsed: r.lastUsed || null,
      status,
    })
  }

  return { rows, windowed }
}

export function buildOverview(librarySkills, events, { days = 30, agent = "all", nowMs = Date.now() } = {}) {
  const { rows, windowed } = buildSkillStats(librarySkills, events, { days, agent, nowMs })

  const installedRows = rows.filter((r) => r.installed)
  const enabledRows = installedRows.filter((r) => r.enabled)
  const activeInstalled = enabledRows.filter((r) => r.triggers > 0)
  const unusedEnabled = enabledRows.filter((r) => r.triggers === 0)

  const uniqueSessions = new Set(windowed.map((e) => `${e.agent}:${e.sessionId}`))

  // Agent breakdown
  const agentCounts = {}
  for (const e of windowed) {
    agentCounts[e.agent] = (agentCounts[e.agent] || 0) + 1
  }
  const allAgents = [...new Set(events.map((e) => e.agent))].sort()

  // Top 15 skills by sessions then triggers
  const topSkills = [...rows]
    .filter((r) => r.triggers > 0)
    .sort((a, b) => b.sessions - a.sessions || b.triggers - a.triggers || a.name.localeCompare(b.name))
    .slice(0, 15)

  // Daily trend (last N days, capped at 30 buckets for readability)
  const bucketDays = Number(days) > 0 ? Math.min(Number(days), 30) : 30
  const dayBuckets = new Map()
  const todayStart = new Date(nowMs)
  todayStart.setHours(0, 0, 0, 0)
  for (let i = bucketDays - 1; i >= 0; i--) {
    const d = new Date(todayStart.getTime() - i * 86_400_000)
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
    dayBuckets.set(key, { date: key, triggers: 0, sessions: new Set() })
  }
  for (const e of windowed) {
    const d = new Date(e.ts)
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
    const b = dayBuckets.get(key)
    if (b) {
      b.triggers += 1
      b.sessions.add(`${e.agent}:${e.sessionId}`)
    }
  }
  const dailyTrend = [...dayBuckets.values()].map((b) => ({
    date: b.date,
    triggers: b.triggers,
    sessions: b.sessions.size,
  }))

  return {
    generatedAt: nowMs,
    days: Number(days) || 0,
    agent,
    availableAgents: allAgents,
    kpis: {
      totalInstalled: installedRows.length,
      totalEnabled: enabledRows.length,
      usedEnabledCount: activeInstalled.length,
      unusedEnabledCount: unusedEnabled.length,
      totalTriggers: windowed.length,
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

export function querySkillsPage(librarySkills, events, params = {}) {
  const days = params.days ?? 30
  const agent = params.agent || "all"
  const q = String(params.q || "").trim().toLowerCase()
  const category = params.category || "all"
  const status = params.status || "all"
  const sortBy = params.sortBy || "sessions"
  const order = params.order === "asc" ? "asc" : "desc"
  const pageSize = clampPageSize(params.pageSize)
  const rawPage = Math.max(1, parseInt(params.page, 10) || 1)

  const { rows } = buildSkillStats(librarySkills, events, { days, agent, nowMs: params.nowMs || Date.now() })

  const filtered = rows.filter((r) => {
    if (q && !r.name.toLowerCase().includes(q) && !r.repo.toLowerCase().includes(q)) return false
    if (category !== "all" && r.category !== category) return false
    if (status !== "all" && r.status !== status) return false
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

export function queryEventsPage(events, params = {}) {
  const days = params.days ?? 30
  const agent = params.agent || "all"
  const skill = String(params.skill || "").trim().toLowerCase()
  const q = String(params.q || "").trim().toLowerCase()
  const sortBy = params.sortBy || "ts"
  const order = params.order === "asc" ? "asc" : "desc"
  const pageSize = clampPageSize(params.pageSize)
  const rawPage = Math.max(1, parseInt(params.page, 10) || 1)

  const windowed = filterEventsByWindow(events, days, agent, params.nowMs || Date.now())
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
