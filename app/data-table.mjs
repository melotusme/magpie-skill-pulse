// Reusable server-backed DataTable component:
// - Keyword search + multi-dimension dropdown filters
// - Sortable columns with active direction arrows (asc / desc)
// - Pagination (10 / 20 / 50 / 100, default 20; first/prev/page-of-total/next/last; "第 a–b 条，共 N 条")
// - Independent localStorage persistence per tableKey for pageSize, sortBy, order
// - Explicit empty & no-results feedback

const PAGE_SIZES = [10, 20, 50, 100]

function loadPrefs(storageKey, defaults) {
  try {
    const raw = localStorage.getItem(storageKey)
    if (!raw) return { ...defaults }
    const parsed = JSON.parse(raw)
    return {
      pageSize: PAGE_SIZES.includes(Number(parsed.pageSize)) ? Number(parsed.pageSize) : defaults.pageSize,
      sortBy: typeof parsed.sortBy === "string" ? parsed.sortBy : defaults.sortBy,
      order: parsed.order === "asc" || parsed.order === "desc" ? parsed.order : defaults.order,
    }
  } catch {
    return { ...defaults }
  }
}

function savePrefs(storageKey, prefs) {
  try {
    localStorage.setItem(storageKey, JSON.stringify({
      pageSize: prefs.pageSize,
      sortBy: prefs.sortBy,
      order: prefs.order,
    }))
  } catch {
    // ignore storage quota errors
  }
}

export function createDataTable(config) {
  const {
    container,
    storageKey,
    dict,
    columns,
    searchPlaceholder,
    filters = [], // [{ key, options: [{ value, label }] }]
    defaultSortBy,
    defaultOrder = "desc",
    defaultPageSize = 20,
    fetchPage, // async ({ q, filters, sortBy, order, page, pageSize }) => { items, total, page, pageSize, totalPages }
    extraToolbarRender,
  } = config

  const saved = loadPrefs(storageKey, {
    pageSize: defaultPageSize,
    sortBy: defaultSortBy,
    order: defaultOrder,
  })

  const state = {
    q: "",
    filters: Object.fromEntries(filters.map((f) => [f.key, f.defaultValue ?? "all"])),
    sortBy: saved.sortBy,
    order: saved.order,
    page: 1,
    pageSize: saved.pageSize,
    total: 0,
    totalPages: 1,
    items: [],
    loading: false,
    extra: {},
  }

  let debounceTimer = null

  container.innerHTML = `
    <div class="dt-toolbar">
      <div class="dt-filters">
        <input type="search" class="dt-search" placeholder="${searchPlaceholder}" />
        <div class="dt-selects"></div>
        <div class="dt-extra"></div>
      </div>
    </div>
    <div class="dt-table-wrap">
      <table class="dt-table">
        <thead><tr></tr></thead>
        <tbody></tbody>
      </table>
      <div class="dt-empty hidden"></div>
    </div>
    <div class="dt-pagination">
      <div class="dt-page-info"></div>
      <div class="dt-page-controls">
        <label class="dt-size-wrap">
          <span>${dict.perPage}</span>
          <select class="dt-page-size">
            ${PAGE_SIZES.map((n) => `<option value="${n}" ${n === state.pageSize ? "selected" : ""}>${n}${dict.unitRows ? " " + dict.unitRows : ""}</option>`).join("")}
          </select>
        </label>
        <button type="button" class="dt-btn" data-nav="first">${dict.firstPage}</button>
        <button type="button" class="dt-btn" data-nav="prev">${dict.prevPage}</button>
        <span class="dt-page-num">1 / 1</span>
        <button type="button" class="dt-btn" data-nav="next">${dict.nextPage}</button>
        <button type="button" class="dt-btn" data-nav="last">${dict.lastPage}</button>
      </div>
    </div>
  `

  const searchEl = container.querySelector(".dt-search")
  const selectsEl = container.querySelector(".dt-selects")
  const extraEl = container.querySelector(".dt-extra")
  const theadRow = container.querySelector("thead tr")
  const tbody = container.querySelector("tbody")
  const emptyEl = container.querySelector(".dt-empty")
  const infoEl = container.querySelector(".dt-page-info")
  const pageNumEl = container.querySelector(".dt-page-num")
  const sizeEl = container.querySelector(".dt-page-size")
  const navBtns = {
    first: container.querySelector('[data-nav="first"]'),
    prev: container.querySelector('[data-nav="prev"]'),
    next: container.querySelector('[data-nav="next"]'),
    last: container.querySelector('[data-nav="last"]'),
  }

  // Render dimension filter dropdowns
  const selectMap = new Map()
  for (const f of filters) {
    const sel = document.createElement("select")
    sel.className = "dt-select"
    sel.dataset.key = f.key
    for (const opt of f.options) {
      const o = document.createElement("option")
      o.value = opt.value
      o.textContent = opt.label
      sel.appendChild(o)
    }
    sel.value = state.filters[f.key]
    sel.addEventListener("change", () => {
      state.filters[f.key] = sel.value
      state.page = 1
      reload()
    })
    selectsEl.appendChild(sel)
    selectMap.set(f.key, sel)
  }

  searchEl.addEventListener("input", () => {
    clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => {
      state.q = searchEl.value.trim()
      state.page = 1
      reload()
    }, 180)
  })

  sizeEl.addEventListener("change", () => {
    state.pageSize = Number(sizeEl.value)
    state.page = 1
    savePrefs(storageKey, state)
    reload()
  })

  navBtns.first.addEventListener("click", () => { state.page = 1; reload() })
  navBtns.prev.addEventListener("click", () => { state.page = Math.max(1, state.page - 1); reload() })
  navBtns.next.addEventListener("click", () => { state.page = Math.min(state.totalPages, state.page + 1); reload() })
  navBtns.last.addEventListener("click", () => { state.page = state.totalPages; reload() })

  function renderHeader() {
    theadRow.innerHTML = ""
    for (const col of columns) {
      const th = document.createElement("th")
      if (col.align) th.style.textAlign = col.align
      if (col.width) th.style.width = col.width
      if (col.sortable) {
        const active = state.sortBy === col.key
        th.className = active ? "sortable active" : "sortable"
        const arrow = active ? (state.order === "asc" ? "▲" : "▼") : "⇅"
        th.innerHTML = `<button type="button" class="dt-sort-btn"><span>${col.label}</span><span class="dt-sort-arrow">${arrow}</span></button>`
        th.querySelector("button").addEventListener("click", () => {
          if (state.sortBy === col.key) {
            state.order = state.order === "asc" ? "desc" : "asc"
          } else {
            state.sortBy = col.key
            state.order = col.defaultOrder || "desc"
          }
          state.page = 1
          savePrefs(storageKey, state)
          reload()
        })
      } else {
        th.textContent = col.label
      }
      theadRow.appendChild(th)
    }
  }

  function hasActiveFilter() {
    if (state.q) return true
    if (Object.values(state.extra).some(Boolean)) return true
    return Object.entries(state.filters).some(([, v]) => v && v !== "all")
  }

  function renderBody() {
    renderHeader()
    if (extraToolbarRender) {
      extraToolbarRender(extraEl, state, api)
    }
    tbody.innerHTML = ""

    if (!state.items.length) {
      emptyEl.classList.remove("hidden")
      emptyEl.textContent = hasActiveFilter() ? dict.emptyFiltered : dict.emptyData
    } else {
      emptyEl.classList.add("hidden")
      for (const item of state.items) {
        const tr = document.createElement("tr")
        for (const col of columns) {
          const td = document.createElement("td")
          if (col.align) td.style.textAlign = col.align
          const rendered = col.render ? col.render(item) : (item[col.key] ?? "")
          if (rendered instanceof Node) td.appendChild(rendered)
          else td.innerHTML = String(rendered)
          tr.appendChild(td)
        }
        tbody.appendChild(tr)
      }
    }

    if (state.total === 0) {
      infoEl.textContent = dict.pageZero
    } else {
      const a = (state.page - 1) * state.pageSize + 1
      const b = Math.min(state.total, state.page * state.pageSize)
      infoEl.textContent = dict.pageSummary(a, b, state.total)
    }
    pageNumEl.textContent = `${state.page} / ${state.totalPages}`
    navBtns.first.disabled = state.page <= 1
    navBtns.prev.disabled = state.page <= 1
    navBtns.next.disabled = state.page >= state.totalPages
    navBtns.last.disabled = state.page >= state.totalPages
  }

  async function reload() {
    state.loading = true
    try {
      const res = await fetchPage({
        q: state.q,
        filters: { ...state.filters },
        extra: { ...state.extra },
        sortBy: state.sortBy,
        order: state.order,
        page: state.page,
        pageSize: state.pageSize,
      })
      state.items = res.items || []
      state.total = res.total || 0
      state.page = res.page || 1
      state.pageSize = res.pageSize || state.pageSize
      state.totalPages = res.totalPages || 1
      renderBody()
    } finally {
      state.loading = false
    }
  }

  const api = {
    reload,
    setFilter(key, value) {
      if (selectMap.has(key)) {
        state.filters[key] = value
        selectMap.get(key).value = value
      }
      state.page = 1
      return reload()
    },
    setExtra(key, value) {
      state.extra[key] = value
      state.page = 1
      return reload()
    },
    resetPageAndReload() {
      state.page = 1
      return reload()
    },
    updateFilterOptions(key, options) {
      const sel = selectMap.get(key)
      if (!sel) return
      const prev = sel.value
      sel.innerHTML = ""
      for (const opt of options) {
        const o = document.createElement("option")
        o.value = opt.value
        o.textContent = opt.label
        sel.appendChild(o)
      }
      sel.value = options.some((o) => o.value === prev) ? prev : "all"
      state.filters[key] = sel.value
    },
  }

  renderHeader()
  return api
}
