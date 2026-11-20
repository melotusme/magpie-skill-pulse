import { detectLang, getDict } from "./i18n.mjs"
import { createDataTable } from "./data-table.mjs"

const TOKEN = document.querySelector('meta[name="skill-pulse-token"]')?.getAttribute("content") || ""
const lang = detectLang()
const dict = getDict(lang)

// Theme detection from Magpie query param or system preference
const spInit = new URLSearchParams(location.search)
const themeParam = spInit.get("theme")
if (themeParam === "dark" || themeParam === "light") {
  document.documentElement.dataset.theme = themeParam
} else if (window.matchMedia?.("(prefers-color-scheme: dark)").matches) {
  document.documentElement.dataset.theme = "dark"
}
document.documentElement.lang = lang === "zh" ? "zh-CN" : "en"

const GLOBAL_PREFS_KEY = "skill-pulse.global"
function loadGlobalPrefs() {
  try {
    const raw = localStorage.getItem(GLOBAL_PREFS_KEY)
    if (!raw) return {}
    return JSON.parse(raw) || {}
  } catch {
    return {}
  }
}
function saveGlobalPrefs(st) {
  try {
    localStorage.setItem(
      GLOBAL_PREFS_KEY,
      JSON.stringify({ days: st.days, scope: st.scope, triggerMode: st.triggerMode, agent: st.agent })
    )
  } catch {}
}

const savedGlobal = loadGlobalPrefs()
const globalState = {
  days: [0, 7, 30, 90].includes(Number(savedGlobal.days)) ? Number(savedGlobal.days) : 30,
  scope: ["installed", "enabled", "all", "deleted"].includes(savedGlobal.scope) ? savedGlobal.scope : "installed",
  triggerMode: ["all", "manual", "auto"].includes(savedGlobal.triggerMode) ? savedGlobal.triggerMode : "all",
  agent: typeof savedGlobal.agent === "string" ? savedGlobal.agent : "all",
  activeTab: "skills",
}

function esc(s) {
  return String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
}

function safeSessionGet(key) {
  try { return sessionStorage.getItem(key) } catch { return null }
}
function safeSessionSet(key, val) {
  try { sessionStorage.setItem(key, val) } catch {}
}
function safeSessionRemove(key) {
  try { sessionStorage.removeItem(key) } catch {}
}

function showError(msg) {
  const el = document.getElementById("error-banner")
  if (!el) return
  if (!msg) {
    el.classList.add("hidden")
    el.textContent = ""
  } else {
    el.textContent = msg
    el.classList.remove("hidden")
  }
}

async function apiFetch(path, { method = "GET" } = {}) {
  const sep = path.includes("?") ? "&" : "?"
  const url = `${path}${sep}k=${encodeURIComponent(TOKEN)}`
  const res = await fetch(url, { method })
  if (res.status === 403) {
    // Service restarted and rotated its token — reload once to get fresh HTML token
    if (!safeSessionGet("sp_reloaded")) {
      safeSessionSet("sp_reloaded", "1")
      location.reload()
    }
    throw new Error("invalid_token")
  }
  safeSessionRemove("sp_reloaded")
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  showError("")
  return res.json()
}

function fmtDate(ts) {
  if (!ts) return dict.never
  const d = new Date(ts)
  const pad = (n) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function statusBadge(status) {
  const map = {
    active: [dict.statusActive, "badge-active"],
    occasional: [dict.statusOccasional, "badge-occasional"],
    new: [dict.statusNew, "badge-new"],
    unused: [dict.statusUnused, "badge-unused"],
    disabled: [dict.statusDisabled, "badge-disabled"],
    uninstalled: [dict.statusUninstalled, "badge-uninstalled"],
  }
  const [label, cls] = map[status] || [status, "badge-disabled"]
  return `<span class="badge ${cls}">${esc(label)}</span>`
}

function categoryLabel(cat) {
  const map = {
    local: dict.catLocal,
    github: dict.catGithub,
    folder: dict.catFolder,
    client: dict.catClient,
    builtin: dict.catBuiltin,
    external: dict.catExternal,
  }
  return map[cat] || cat
}

function initStaticText() {
  document.getElementById("page-title").textContent = dict.title
  document.getElementById("page-subtitle").textContent = dict.subtitle
  document.getElementById("refresh-btn").textContent = dict.refresh
  document.getElementById("lbl-installed").textContent = dict.kpiInstalled
  document.getElementById("lbl-used").textContent = dict.kpiUsed
  document.getElementById("lbl-unused").textContent = dict.kpiUnused
  document.getElementById("lbl-triggers").textContent = dict.kpiTriggers
  document.getElementById("title-top").textContent = dict.chartTopTitle
  document.getElementById("title-trend").textContent = dict.chartTrendTitle
  document.getElementById("title-agents").textContent = dict.chartAgentTitle
  document.getElementById("tab-skills").textContent = dict.tabSkills
  document.getElementById("tab-events").textContent = dict.tabEvents

  const dayBtns = document.querySelectorAll("#days-control button")
  const dayLabels = { "7": dict.days7, "30": dict.days30, "90": dict.days90, "0": dict.daysAll }
  for (const b of dayBtns) {
    b.textContent = dayLabels[b.dataset.days] || b.dataset.days
    b.classList.toggle("active", Number(b.dataset.days) === globalState.days)
  }

  const scopeEl = document.getElementById("global-scope")
  scopeEl.innerHTML = [
    ["installed", dict.scopeInstalled],
    ["enabled", dict.scopeEnabled],
    ["all", dict.scopeAll],
    ["deleted", dict.scopeDeleted],
  ].map(([v, l]) => `<option value="${v}">${esc(l)}</option>`).join("")
  scopeEl.value = globalState.scope

  const modeEl = document.getElementById("global-mode")
  modeEl.innerHTML = [
    ["all", dict.modeAll],
    ["manual", dict.modeManual],
    ["auto", dict.modeAuto],
  ].map(([v, l]) => `<option value="${v}">${esc(l)}</option>`).join("")
  modeEl.value = globalState.triggerMode
}

function renderTopChart(topSkills) {
  const el = document.getElementById("chart-top")
  if (!topSkills.length) {
    el.innerHTML = `<div class="empty-chart">${esc(dict.noChartData)}</div>`
    return
  }
  const maxVal = Math.max(1, ...topSkills.map((s) => s.sessions || s.triggers))
  el.innerHTML = ""
  for (const s of topSkills) {
    const pct = Math.round(((s.sessions || s.triggers) / maxVal) * 100)
    const row = document.createElement("div")
    row.className = "bar-row"
    row.title = `${s.name}: ${s.sessions} ${dict.sessionsUnit} / ${s.triggers} ${dict.triggersUnit}`
    row.innerHTML = `
      <span class="bar-name">${esc(s.name)}</span>
      <div class="bar-track"><div class="bar-fill" style="width:${pct}%"></div></div>
      <span class="bar-num">${s.sessions} ${esc(dict.sessionsUnit)} · ${s.triggers}</span>
    `
    row.addEventListener("click", () => openSkillEvents(s.name))
    el.appendChild(row)
  }
}

function renderTrendChart(dailyTrend) {
  const el = document.getElementById("chart-trend")
  const maxT = Math.max(0, ...dailyTrend.map((d) => d.triggers))
  if (!dailyTrend.length || maxT === 0) {
    el.innerHTML = `<div class="empty-chart">${esc(dict.noChartData)}</div>`
    return
  }
  const w = 440
  const h = 118
  const padB = 20
  const barGap = 2
  const barW = Math.max(4, (w - barGap * dailyTrend.length) / dailyTrend.length)
  const bars = dailyTrend.map((d, i) => {
    const bh = Math.max(d.triggers > 0 ? 3 : 0, Math.round((d.triggers / maxT) * (h - padB - 8)))
    const x = i * (barW + barGap)
    const y = h - padB - bh
    return `<rect x="${x.toFixed(1)}" y="${y}" width="${barW.toFixed(1)}" height="${bh}" rx="2" fill="var(--accent)" opacity="${d.triggers ? 0.85 : 0.15}"><title>${d.date}: ${d.triggers} ${dict.triggersUnit} (${d.sessions} ${dict.sessionsUnit})</title></rect>`
  }).join("")
  const firstDate = dailyTrend[0]?.date?.slice(5) || ""
  const lastDate = dailyTrend[dailyTrend.length - 1]?.date?.slice(5) || ""
  el.innerHTML = `
    <svg class="trend-svg" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">
      <line x1="0" y1="${h - padB}" x2="${w}" y2="${h - padB}" stroke="var(--border)" stroke-width="1"/>
      ${bars}
      <text x="0" y="${h - 4}" fill="var(--fg-muted)" font-size="10">${esc(firstDate)}</text>
      <text x="${w}" y="${h - 4}" text-anchor="end" fill="var(--fg-muted)" font-size="10">${esc(lastDate)} (max ${maxT})</text>
    </svg>
  `
}

function renderAgentChart(agentBreakdown) {
  const el = document.getElementById("chart-agents")
  if (!agentBreakdown.length) {
    el.innerHTML = `<div class="empty-chart">${esc(dict.noChartData)}</div>`
    return
  }
  const total = Math.max(1, agentBreakdown.reduce((acc, a) => acc + a.triggers, 0))
  el.innerHTML = agentBreakdown.map((a) => {
    const pct = Math.round((a.triggers / total) * 100)
    return `
      <div class="agent-row">
        <span class="agent-pill">${esc(a.name)}</span>
        <div class="bar-track"><div class="bar-fill" style="width:${pct}%"></div></div>
        <span class="bar-num">${a.triggers} (${pct}%)</span>
      </div>
    `
  }).join("")
}

function updateGlobalAgentSelect(availableAgents) {
  const sel = document.getElementById("global-agent")
  const prev = globalState.agent
  const opts = [{ value: "all", label: dict.agentAll }, ...availableAgents.map((a) => ({ value: a, label: a }))]
  sel.innerHTML = opts.map((o) => `<option value="${esc(o.value)}">${esc(o.label)}</option>`).join("")
  sel.value = opts.some((o) => o.value === prev) ? prev : "all"
  globalState.agent = sel.value
}

async function copyText(text, btn) {
  try {
    await navigator.clipboard.writeText(text)
    const old = btn.textContent
    btn.textContent = dict.copied
    setTimeout(() => { btn.textContent = old }, 1400)
  } catch {
    prompt("Copy command:", text)
  }
}

initStaticText()

// Table 1: Skill breakdown (server-side filtered, sorted, paginated + localStorage memory)
const skillsTable = createDataTable({
  container: document.getElementById("pane-skills"),
  storageKey: "skill-pulse.table.skills",
  dict,
  searchPlaceholder: dict.searchSkillPlaceholder,
  defaultSortBy: "sessions",
  defaultOrder: "desc",
  defaultPageSize: 20,
  filters: [
    {
      key: "category",
      options: [
        { value: "all", label: dict.catAll },
        { value: "local", label: dict.catLocal },
        { value: "github", label: dict.catGithub },
        { value: "folder", label: dict.catFolder },
        { value: "client", label: dict.catClient },
        { value: "builtin", label: dict.catBuiltin },
        { value: "external", label: dict.catExternal },
      ],
    },
    {
      key: "status",
      options: [
        { value: "all", label: dict.statusAll },
        { value: "active", label: dict.statusActive },
        { value: "occasional", label: dict.statusOccasional },
        { value: "new", label: dict.statusNew },
        { value: "unused", label: dict.statusUnused },
        { value: "disabled", label: dict.statusDisabled },
        { value: "uninstalled", label: dict.statusUninstalled },
      ],
    },
    {
      key: "prefix",
      options: [{ value: "all", label: dict.prefixAll }],
    },
  ],
  columns: [
    {
      key: "name",
      label: dict.colSkill,
      sortable: true,
      defaultOrder: "asc",
      render: (r) => {
        const sub = []
        if (r.repo) sub.push(r.repo)
        if (r.mergedFrom?.length) sub.push(dict.mergedFrom(r.mergedFrom.join(", ")))
        return `<span class="mono">${esc(r.name)}</span>${sub.length ? `<span class="repo-sub">${esc(sub.join(" · "))}</span>` : ""}`
      },
    },
    {
      key: "category",
      label: dict.colCategory,
      sortable: true,
      defaultOrder: "asc",
      render: (r) => esc(categoryLabel(r.category)),
    },
    {
      key: "status",
      label: dict.colStatus,
      sortable: true,
      defaultOrder: "asc",
      render: (r) => statusBadge(r.status),
    },
    {
      key: "sessions",
      label: dict.colSessions,
      sortable: true,
      align: "right",
      render: (r) => `<strong class="mono">${r.sessions}</strong>`,
    },
    {
      key: "triggers",
      label: dict.colTriggers,
      sortable: true,
      align: "right",
      render: (r) => `<span class="mono">${r.triggers}</span>`,
    },
    {
      key: "manualTriggers",
      label: dict.colModeRatio,
      sortable: true,
      align: "right",
      render: (r) => r.triggers > 0
        ? `<span class="mode-split"><span class="m-num">${r.manualTriggers}</span> / <span class="a-num">${r.autoTriggers}</span></span>`
        : `<span class="repo-sub">-</span>`,
    },
    {
      key: "topAgent",
      label: dict.colTopAgent,
      render: (r) => r.topAgent ? `<span class="agent-pill">${esc(r.topAgent)}</span>` : `<span class="repo-sub">-</span>`,
    },
    {
      key: "lastUsed",
      label: dict.colLastUsed,
      sortable: true,
      render: (r) => `<span class="mono">${esc(fmtDate(r.lastUsed))}</span>`,
    },
    {
      key: "action",
      label: dict.colAction,
      align: "right",
      render: (r) => {
        const wrap = document.createElement("div")
        wrap.className = "action-group"
        if (r.triggers > 0) {
          const histBtn = document.createElement("button")
          histBtn.type = "button"
          histBtn.className = "mini-btn"
          histBtn.textContent = dict.viewEvents
          histBtn.addEventListener("click", () => openSkillEvents(r.name))
          wrap.appendChild(histBtn)
        }
        if (r.installed && r.enabled && r.managedBy === "magpie") {
          const disBtn = document.createElement("button")
          disBtn.type = "button"
          disBtn.className = "mini-btn"
          disBtn.textContent = dict.copyDisable
          disBtn.addEventListener("click", () => copyText(`magpie library skill agents ${r.name} none`, disBtn))
          wrap.appendChild(disBtn)
        }
        return wrap
      },
    },
  ],
  fetchPage: async ({ q, filters, sortBy, order, page, pageSize }) => {
    const qs = new URLSearchParams({
      days: String(globalState.days),
      scope: globalState.scope,
      triggerMode: globalState.triggerMode,
      agent: globalState.agent,
      q,
      category: filters.category,
      status: filters.status,
      prefix: filters.prefix,
      sortBy,
      order,
      page: String(page),
      pageSize: String(pageSize),
    })
    return apiFetch(`api/skills?${qs}`)
  },
})

// Table 2: Recent triggers log (reuses the exact same DataTable component!)
const eventsTable = createDataTable({
  container: document.getElementById("pane-events"),
  storageKey: "skill-pulse.table.events",
  dict,
  searchPlaceholder: dict.searchEventPlaceholder,
  defaultSortBy: "ts",
  defaultOrder: "desc",
  defaultPageSize: 20,
  extraToolbarRender: (el, state, api) => {
    if (!state.extra.skill) {
      el.innerHTML = ""
      return
    }
    el.innerHTML = `<span class="badge badge-occasional">Skill: ${esc(state.extra.skill)}</span>`
    const btn = document.createElement("button")
    btn.type = "button"
    btn.className = "mini-btn"
    btn.textContent = dict.clearSkillFilter
    btn.addEventListener("click", () => api.setExtra("skill", ""))
    el.appendChild(btn)
  },
  columns: [
    {
      key: "ts",
      label: dict.colTime,
      sortable: true,
      render: (e) => `<span class="mono">${esc(fmtDate(e.ts))}</span>`,
    },
    {
      key: "skill",
      label: dict.colSkill,
      sortable: true,
      defaultOrder: "asc",
      render: (e) => `<span class="mono">${esc(e.skill)}</span>`,
    },
    {
      key: "agent",
      label: dict.colAgent,
      sortable: true,
      defaultOrder: "asc",
      render: (e) => `<span class="agent-pill">${esc(e.agent)}</span>`,
    },
    {
      key: "triggerMode",
      label: dict.colTriggerMode,
      sortable: true,
      defaultOrder: "asc",
      render: (e) => e.triggerMode === "manual"
        ? `<span class="badge badge-manual">${esc(dict.modeManualTag)}</span>`
        : `<span class="badge badge-auto">${esc(dict.modeAutoTag)}</span>`,
    },
    {
      key: "method",
      label: dict.colMethod,
      sortable: true,
      defaultOrder: "asc",
      render: (e) => `<span class="mono">${esc(e.method || "-")}</span>`,
    },
    {
      key: "project",
      label: dict.colProject,
      sortable: true,
      defaultOrder: "asc",
      render: (e) => esc(e.project || "-"),
    },
  ],
  fetchPage: async ({ q, extra, sortBy, order, page, pageSize }) => {
    const qs = new URLSearchParams({
      days: String(globalState.days),
      scope: globalState.scope,
      triggerMode: globalState.triggerMode,
      agent: globalState.agent,
      skill: extra.skill || "",
      q,
      sortBy,
      order,
      page: String(page),
      pageSize: String(pageSize),
    })
    return apiFetch(`api/events?${qs}`)
  },
})

function switchTab(tab) {
  globalState.activeTab = tab
  document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab))
  document.getElementById("pane-skills").classList.toggle("hidden", tab !== "skills")
  document.getElementById("pane-events").classList.toggle("hidden", tab !== "events")
}

function openSkillEvents(skillName) {
  switchTab("events")
  eventsTable.setExtra("skill", skillName)
}

async function loadOverview() {
  const qs = new URLSearchParams({
    days: String(globalState.days),
    scope: globalState.scope,
    triggerMode: globalState.triggerMode,
    agent: globalState.agent,
  })
  const data = await apiFetch(`api/overview?${qs}`)
  updateGlobalAgentSelect(data.availableAgents || [])

  const groups = data.prefixGroups || []
  skillsTable.updateFilterOptions("prefix", [
    { value: "all", label: dict.prefixAll },
    ...groups.map((g) => ({ value: g.prefix, label: `${g.prefix}* (${g.count})` })),
    { value: "__other__", label: dict.prefixOther },
  ])

  const k = data.kpis
  document.getElementById("val-installed").textContent = `${k.totalInstalled} / ${k.totalEnabled}`
  document.getElementById("sub-installed").textContent = k.deletedWithHistoryCount
    ? dict.kpiDeletedNote(k.deletedWithHistoryCount)
    : (k.topSkill ? `Top: ${k.topSkill} (${k.topSkillSessions} ${dict.sessionsUnit})` : "-")
  document.getElementById("val-used").textContent = String(k.usedEnabledCount)
  const pct = k.totalEnabled ? Math.round((k.usedEnabledCount / k.totalEnabled) * 100) : 0
  document.getElementById("sub-used").textContent = `${pct}%`
  document.getElementById("val-unused").textContent = String(k.unusedEnabledCount)
  document.getElementById("sub-unused").textContent = k.newEnabledCount
    ? dict.kpiNewNote(k.newEnabledCount)
    : (k.totalEnabled ? `${100 - pct}%` : "-")
  document.getElementById("val-triggers").textContent = `${k.totalTriggers} / ${k.totalSessions}`
  const manualPct = k.totalTriggers ? Math.round((k.manualTriggers / k.totalTriggers) * 100) : 0
  document.getElementById("sub-triggers").textContent = dict.modeSummary(k.manualTriggers, manualPct, k.autoTriggers)

  renderTopChart(data.topSkills || [])
  renderTrendChart(data.dailyTrend || [])
  renderAgentChart(data.agentBreakdown || [])
}

async function reloadAll() {
  try {
    await Promise.all([
      loadOverview(),
      skillsTable.resetPageAndReload(),
      eventsTable.resetPageAndReload(),
    ])
  } catch (err) {
    showError(`加载数据失败: ${err?.message || err}`)
  }
}

// Wire global controls
document.querySelectorAll("#days-control button").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll("#days-control button").forEach((b) => b.classList.remove("active"))
    btn.classList.add("active")
    globalState.days = Number(btn.dataset.days)
    saveGlobalPrefs(globalState)
    reloadAll()
  })
})

document.getElementById("global-scope").addEventListener("change", (e) => {
  globalState.scope = e.target.value
  saveGlobalPrefs(globalState)
  reloadAll()
})

document.getElementById("global-mode").addEventListener("change", (e) => {
  globalState.triggerMode = e.target.value
  saveGlobalPrefs(globalState)
  reloadAll()
})

document.getElementById("global-agent").addEventListener("change", (e) => {
  globalState.agent = e.target.value
  saveGlobalPrefs(globalState)
  reloadAll()
})

document.getElementById("refresh-btn").addEventListener("click", async (e) => {
  const btn = e.currentTarget
  btn.disabled = true
  btn.textContent = dict.refreshing
  try {
    await apiFetch("api/refresh", { method: "POST" })
    await reloadAll()
  } finally {
    btn.disabled = false
    btn.textContent = dict.refresh
  }
})

document.querySelectorAll(".tab").forEach((btn) => {
  btn.addEventListener("click", () => switchTab(btn.dataset.tab))
})

document.getElementById("card-unused").addEventListener("click", () => {
  switchTab("skills")
  skillsTable.setFilter("status", "unused")
})

document.getElementById("card-used").addEventListener("click", () => {
  switchTab("skills")
  skillsTable.setFilter("status", "active")
})

reloadAll()
