import type {} from 'orca/frame'
import type {
  AgentFilter,
  ContextCategory,
  OverviewPeriod,
  PanelTab,
  PowertoolsSnapshot,
  QuotaBucketItem,
  RequestFilter,
  ScopeFilter,
  SessionDetail,
  SnapshotQueryInput
} from '../protocol'
import { createContextRingSvg, createDaily7dSvg, createDualTurnChartSvg } from './charts'
import {
  formatCost,
  formatCountdown,
  formatTokensShort,
  getStrings,
  type PanelStrings,
  resolvePanelLocale
} from './i18n'

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function makeBadge(text: string, variant?: 'dsh' | 'agy' | 'codex' | 'warn' | 'danger' | 'ok'): HTMLSpanElement {
  return el('span', variant ? `pt-badge pt-badge-${variant}` : 'pt-badge', text)
}

function makeMetaPair(label: string, valueText: string, valueClass?: string): HTMLDivElement {
  const row = el('div', 'pt-meta-pair')
  row.appendChild(el('span', undefined, label))
  const val = el('strong', valueClass ? `pt-mono ${valueClass}` : 'pt-mono', valueText)
  row.appendChild(val)
  return row
}

function formatTimeShort(ms: number): string {
  const d = new Date(ms)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  const ss = String(d.getSeconds()).padStart(2, '0')
  return `${hh}:${mm}:${ss}`
}

function toneColorForCategory(tone: ContextCategory['tone']): string {
  switch (tone) {
    case 'cached':
      return 'var(--pt-cached)'
    case 'uncached':
      return 'var(--pt-uncached)'
    case 'output':
      return 'var(--pt-warn)'
    case 'active':
      return 'var(--orca-primary)'
    case 'free':
    default:
      return 'var(--orca-border)'
  }
}

function segClassForCategory(tone: ContextCategory['tone']): string {
  switch (tone) {
    case 'cached':
      return 'pt-seg-cached'
    case 'uncached':
      return 'pt-seg-uncached'
    case 'output':
      return 'pt-seg-output'
    case 'active':
      return 'pt-seg-active'
    case 'free':
    default:
      return 'pt-seg-free'
  }
}

function bootPanel(): void {
  const container = document.getElementById('app')
  if (!container) return
  const root = container

  const locale = resolvePanelLocale(typeof orca !== 'undefined' ? orca.locale : navigator.language)
  const msg = getStrings(locale)

  const expandedByKey = new Map<string, boolean>()
  const expandedChildren = new Set<string>()
  let intensityDate = ''
  function disclosure(button: HTMLButtonElement, body: HTMLElement, key: string, defaultExpanded = true) {
    button.type = 'button'
    button.classList.add('pt-disclosure')
    const sync = () => {
      body.hidden = !(expandedByKey.get(key) ?? defaultExpanded)
      button.setAttribute('aria-expanded', String(!body.hidden))
    }
    button.addEventListener('click', () => {
      expandedByKey.set(key, body.hidden)
      sync()
    })
    sync()
  }

  let activeTab: PanelTab = 'context'
  let overviewPeriod: OverviewPeriod = 'day'
  let reqFilter: RequestFilter = 'all'
  let snapshot: PowertoolsSnapshot | null = null
  let exportFeedback = ''
  let requestError = ''
  let pendingExport: { sessionKey: string; filename: string; markdown: string } | null = null
  let requestId = 0

  async function requestSnapshot(opts: SnapshotQueryInput = {}): Promise<void> {
    const id = ++requestId
    try {
      const next = await orca.plugin.request(
        opts.forceRefresh ? 'powertools.refresh' : 'powertools.getSnapshot',
        // Only send explicit changes. Orca rejects undefined and null clears the selection.
        opts
      )
      if (id !== requestId) return
      requestError = ''
      if (!snapshot || snapshot.updatedAt <= next.updatedAt) snapshot = next
      render()
    } catch (err) {
      if (id !== requestId) return
      requestError = err instanceof Error ? err.message : String(err)
      render()
    }
  }

  async function saveMarkdownWithGesture(suggestedName: string, data: string): Promise<void> {
    if (!orca.files) {
      exportFeedback = msg.exportFailed
      render()
      return
    }
    const res = await orca.files.saveAs({
      suggestedName,
      mimeType: 'text/markdown',
      data
    })
    pendingExport = null
    exportFeedback = res.status === 'saved' ? msg.exportSaved : msg.exportCancelled
    render()
  }

  async function handleExportClick(sessionKey: string): Promise<void> {
    if (pendingExport && pendingExport.sessionKey === sessionKey) {
      try {
        await saveMarkdownWithGesture(pendingExport.filename, pendingExport.markdown)
      } catch {
        exportFeedback = msg.exportFailed
        render()
      }
      return
    }

    try {
      const res = await orca.plugin.request('powertools.exportMarkdown', { sessionKey })
      if (!res.ok) {
        exportFeedback = res.error || msg.exportFailed
        render()
        return
      }
      pendingExport = { sessionKey, filename: res.filename, markdown: res.markdown }
      try {
        await saveMarkdownWithGesture(res.filename, res.markdown)
      } catch {
        // User activation expired across async RPC; next click calls saveAs immediately
        exportFeedback = msg.exportSaveReady
        render()
      }
    } catch {
      exportFeedback = msg.exportFailed
      render()
    }
  }

  function buildHeader(): HTMLElement {
    const header = el('header', 'pt-header')
    const top = el('div', 'pt-header-top')

    const brand = el('div', 'pt-brand')
    brand.appendChild(el('span', 'pt-brand-dot'))
    brand.appendChild(el('span', undefined, msg.title))
    top.appendChild(brand)

    const actions = el('div', 'pt-header-actions')
    if (requestError || exportFeedback) {
      actions.appendChild(el('span', 'pt-feedback', requestError || exportFeedback))
    }
    const refreshBtn = el('button', 'pt-btn', `↻ ${msg.refresh}`)
    refreshBtn.type = 'button'
    refreshBtn.addEventListener('click', () => {
      exportFeedback = ''
      void requestSnapshot({ forceRefresh: true })
    })
    actions.appendChild(refreshBtn)
    top.appendChild(actions)
    header.appendChild(top)

    const tabs = el('nav', 'pt-tabs')
    const tabEntries: Array<[PanelTab, string]> = [
      ['context', msg.tabs.context],
      ['requests', msg.tabs.requests],
      ['quotas', msg.tabs.quotas],
      ['overview', msg.tabs.overview]
    ]
    for (const [id, label] of tabEntries) {
      const btn = el('button', activeTab === id ? 'pt-tab is-active' : 'pt-tab', label)
      btn.type = 'button'
      btn.addEventListener('click', () => {
        activeTab = id
        render()
      })
      tabs.appendChild(btn)
    }
    header.appendChild(tabs)

    return header
  }

  function buildSessionToolbar(snap: PowertoolsSnapshot): HTMLElement {
    const bar = el('div', 'pt-toolbar')
    const row = el('div', 'pt-chip-row')

    // Scope switcher
    const scopeGroup = el('div', 'pt-segmented')
    const scopes: Array<[ScopeFilter, string]> = [
      ['workspace', msg.scopeWorkspace],
      ['all', msg.scopeAll]
    ]
    for (const [sc, label] of scopes) {
      const b = el('button', snap.scope === sc ? 'pt-seg-btn is-active' : 'pt-seg-btn', label)
      b.type = 'button'
      b.addEventListener('click', () => {
        pendingExport = null
        exportFeedback = ''
        void requestSnapshot({ scope: sc, selectedSessionKey: null })
      })
      scopeGroup.appendChild(b)
    }
    row.appendChild(scopeGroup)

    // Agent filter
    const agentGroup = el('div', 'pt-segmented')
    const engines: Array<[AgentFilter, string]> = [
      ['all', msg.filterAll],
      ['antigravity', msg.filterAgy],
      ['codex', msg.filterCodex], ['dsh', 'DSH']
    ]
    for (const [ag, label] of engines) {
      const b = el('button', snap.agentFilter === ag ? 'pt-seg-btn is-active' : 'pt-seg-btn', label)
      b.type = 'button'
      b.addEventListener('click', () => {
        pendingExport = null
        exportFeedback = ''
        void requestSnapshot({ agentFilter: ag, selectedSessionKey: null })
      })
      agentGroup.appendChild(b)
    }
    row.appendChild(agentGroup)
    bar.appendChild(row)

    if (snap.sessions.length > 0) {
      const sRow = el('div', 'pt-session-row')
      const select = el('select', 'pt-select')
      for (const s of snap.sessions) {
        const opt = document.createElement('option')
        opt.value = s.sessionKey
        const tag = s.agent === 'dsh' ? 'DSH' : s.agent === 'antigravity' ? 'AGY' : 'CDX'
        const auxTag = s.isAuxiliary ? ' [Aux]' : ''
        const liveDot = s.running ? '● ' : ''
        const pct = s.contextPercent !== null ? ` · ${s.postCompact ? '≈' : ''}${Math.round(s.contextPercent)}%` : ''
        opt.textContent = `${liveDot}[${tag}] ${s.title}${auxTag}${pct}`
        if (s.sessionKey === snap.selectedSessionKey) opt.selected = true
        select.appendChild(opt)
      }
      select.addEventListener('change', () => {
        pendingExport = null
        exportFeedback = ''
        select.blur()
        void requestSnapshot({ selectedSessionKey: select.value })
      })
      sRow.appendChild(select)

      const active = snap.activeSession?.summary
      if (active?.terminalId) {
        const focusBtn = el('button', 'pt-btn', '↗')
        focusBtn.type = 'button'
        focusBtn.title = msg.focusTerminal
        focusBtn.addEventListener('click', () => {
          void orca.plugin.request('powertools.focusTerminal', { terminalId: active.terminalId! })
        })
        sRow.appendChild(focusBtn)
      }

      if (active) {
        const isReady = pendingExport?.sessionKey === active.sessionKey
        const expBtn = el(
          'button',
          isReady ? 'pt-btn pt-btn-primary' : 'pt-btn',
          isReady ? msg.exportSaveReady : msg.exportMd
        )
        expBtn.type = 'button'
        expBtn.addEventListener('click', () => {
          void handleExportClick(active.sessionKey)
        })
        sRow.appendChild(expBtn)
      }
      bar.appendChild(sRow)
    }

    return bar
  }

  function renderEmptySessions(snap: PowertoolsSnapshot): HTMLElement {
    const box = el('div', 'pt-empty')
    box.appendChild(el('div', 'pt-empty-title', msg.noSessionsTitle))
    box.appendChild(el('div', undefined, msg.noSessionsHint))
    if (snap.scope === 'workspace') {
      const btn = el('button', 'pt-btn pt-btn-primary', msg.switchToAll)
      btn.type = 'button'
      btn.addEventListener('click', () => {
        void requestSnapshot({ scope: 'all', selectedSessionKey: null })
      })
      box.appendChild(btn)
    }
    return box
  }

  function renderSubagents(detail: SessionDetail, s: PanelStrings): HTMLElement {
    const zh = locale === 'zh-CN'
    const card = el('section', 'pt-card')
    const header = el('button', 'pt-card-hdr')
    header.append(el('span', 'pt-card-title', zh ? '子代理' : 'Subagents'), makeBadge(String(detail.subagents.length)))
    const list = el('div', 'pt-sub-list')
    disclosure(header, list, 'subagents', false)
    const labels = [zh ? '子代理' : 'Agent', zh ? '上下文' : 'Context', 'KV', 'TPS']
    const titles = el('div', 'pt-sub-row pt-feedback')
    for (const text of labels) titles.appendChild(el('span', undefined, text))
    list.appendChild(titles)
    const pct = (v: number | null) => v === null ? '—' : v.toFixed(1) + '%'
    const states = zh ? { working: '运行中', waiting: '等待中', blocked: '受阻', done: '已完成' }
      : { working: 'Working', waiting: 'Waiting', blocked: 'Blocked', done: 'Done' }
    for (const child of detail.subagents) {
      const sub = child.summary
      const row = el('button', 'pt-sub-row pt-sub-button')
      row.type = 'button'
      const name = el('span', 'pt-sub-name', child.name)
      name.title = child.key
      row.append(name, el('span', undefined, sub ? (sub.postCompact === 'estimated' ? '≈' : '') + pct(sub.contextPercent) : '—'),
        el('span', undefined, sub ? pct(sub.latestKvHitPercent) : '—'),
        el('span', undefined, sub?.latestTps?.toFixed(1) ?? '—'))
      const meta = el('span', 'pt-sub-meta', sub
        ? states[sub.state] + ' · ' + sub.shortModel + ' · ' + sub.turnCount + (zh ? ' 轮' : ' turns')
        : (zh ? '暂无独立记录' : 'No local transcript'))
      row.appendChild(meta)
      list.appendChild(row)
      if (!sub) { row.disabled = true; continue }
      const body = el('div', 'pt-sub-detail')
      const sync = () => {
        body.hidden = !expandedChildren.has(child.key)
        row.setAttribute('aria-expanded', String(!body.hidden))
        if (body.hidden || body.childElementCount) return
        body.appendChild(makeMetaPair(zh ? '上下文' : 'Context', (sub.postCompact === 'pending' ? '—' : (sub.postCompact ? '≈' : '') + formatTokensShort(sub.contextUsed)) +
          ' / ' + (sub.contextWindow ? formatTokensShort(sub.contextWindow) : '—')))
        body.appendChild(makeMetaPair(s.ttft, sub.latestTtftMs === null ? '—' : Math.round(sub.latestTtftMs) + ' ms'))
        if (child.turns.length) {
          const caption = el('div', 'pt-legend-row')
          for (const [text, color] of [[s.dualChartLegendCtx, 'var(--orca-primary)'],
            [s.dualChartLegendKv, 'var(--pt-cached)'], ['TPS →', 'var(--pt-tps)']]) {
            const item = el('span', undefined, text)
            item.style.color = color
            caption.appendChild(item)
          }
          body.append(caption, createDualTurnChartSvg(child.turns, Boolean(sub.postCompact)))
        } else body.appendChild(el('div', 'pt-feedback', zh ? '暂无曲线数据' : 'History unavailable'))
      }
      row.addEventListener('click', () => {
        if (!expandedChildren.delete(child.key)) expandedChildren.add(child.key)
        sync()
      })
      sync()
      list.appendChild(body)
    }
    card.append(header, list)
    return card
  }

  function renderContextTab(snap: PowertoolsSnapshot, detail: SessionDetail, s: PanelStrings): HTMLElement[] {
    const cards: HTMLElement[] = []
    const sum = detail.summary
    const approx = sum.postCompact === 'estimated' ? '≈' : ''
    const pending = sum.postCompact === 'pending'
    const warnPct = snap.settings.contextWarnPercent
    const dangerPct = snap.settings.contextDangerPercent

    const toneClass: 'ok' | 'warn' | 'danger' =
      sum.contextPercent !== null && sum.contextPercent >= dangerPct
        ? 'danger'
        : sum.contextPercent !== null && sum.contextPercent >= warnPct
          ? 'warn'
          : 'ok'

    // Hero 2-column grid: Context Ring + KV Health
    const hero = el('div', 'pt-hero-grid')

    const ctxCard = el('section', 'pt-card')
    const ctxHdr = el('div', 'pt-card-hdr')
    ctxHdr.appendChild(el('span', 'pt-card-title', s.contextTitle))
    ctxHdr.appendChild(
      makeBadge(
        sum.agent === 'dsh' ? 'DSH' : sum.agent === 'antigravity' ? 'AGY' : 'Codex',
        sum.agent === 'dsh' ? 'dsh' : sum.agent === 'antigravity' ? 'agy' : 'codex'
      )
    )
    ctxCard.appendChild(ctxHdr)

    const ringWrap = el('div', 'pt-ring-wrap')
    ringWrap.appendChild(
      createContextRingSvg({
        percent: sum.contextPercent,
        toneClass,
        centerTop: sum.contextPercent !== null ? `${approx}${sum.contextPercent.toFixed(0)}%` : '--',
        centerSub: pending ? '—' : approx + formatTokensShort(sum.contextUsed)
      })
    )
    const ctxMeta = el('div', 'pt-stat-col')
    ctxMeta.appendChild(el('div', 'pt-mono', sum.shortModel))
    ctxMeta.appendChild(
      makeMetaPair(
        'Cap',
        sum.contextWindow ? formatTokensShort(sum.contextWindow) : '--'
      )
    )
    ctxMeta.appendChild(
      makeMetaPair(
        s.compactions,
        String(sum.compactionCount),
        sum.compactionCount > 0 ? 'pt-badge-warn' : undefined
      )
    )
    ringWrap.appendChild(ctxMeta)
    ctxCard.appendChild(ringWrap)
    hero.appendChild(ctxCard)

    // KV Cache Health card
    const kvCard = el('section', 'pt-card')
    const kvHdr = el('div', 'pt-card-hdr')
    kvHdr.appendChild(el('span', 'pt-card-title', s.kvHealthTitle))
    if (sum.cacheDropCount > 0) {
      kvHdr.appendChild(makeBadge(`${s.cacheDrops} ${sum.cacheDropCount}`, 'danger'))
    }
    kvCard.appendChild(kvHdr)

    const kvClass =
      sum.latestKvHitPercent === null
        ? 'pt-kv-big'
        : sum.latestKvHitPercent < 50
          ? 'pt-kv-big is-low'
          : 'pt-kv-big is-ok'
    kvCard.appendChild(
      el(
        'div',
        kvClass,
        sum.latestKvHitPercent !== null ? `${sum.latestKvHitPercent.toFixed(1)}%` : '--'
      )
    )
    kvCard.appendChild(
      makeMetaPair(s.avgKv, sum.avgKvHitPercent !== null ? `${sum.avgKvHitPercent.toFixed(1)}%` : '--')
    )
    kvCard.appendChild(
      makeMetaPair(
        s.latestTps,
        sum.latestTps !== null ? `${sum.latestTps.toFixed(1)}/s` : '--'
      )
    )
    kvCard.appendChild(
      makeMetaPair(
        s.ttft,
        sum.latestTtftMs !== null ? `${(sum.latestTtftMs / 1000).toFixed(2)}s` : '--'
      )
    )
    hero.appendChild(kvCard)
    cards.push(hero)

    if (detail.subagents?.length) cards.push(renderSubagents(detail, s))

    // Context composition stacked bar + categories
    const compCard = el('section', 'pt-card')
    const compHdr = el('button', 'pt-card-hdr')
    compHdr.appendChild(el('span', 'pt-card-title', s.compositionTitle))
    compHdr.appendChild(makeBadge(s.estimatedBadge))
    compCard.appendChild(compHdr)

    const zh = locale === 'zh-CN'
    const labels: Record<string, string> = {
      'Chat Messages': '对话', Tools: '工具', Skills: '技能 (Skills)', 'System Prompt': '系统指令',
      'Mcp Tools': 'MCP 工具', Subagents: '子代理', Rules: '规则', Plugins: '插件', Unspecified: '未分类'
    }
    const colors: Record<string, string> = {
      'Chat Messages': '#3897e9', Tools: '#e99b36', Skills: '#9d75ea', 'System Prompt': '#28b394',
      'Mcp Tools': '#de7762', Subagents: '#cf72af', Rules: '#78ac4c', Plugins: '#55bbc9', Unspecified: '#8993a3'
    }
    const label = (cat: ContextCategory) => zh ? labels[cat.label] ?? cat.label : cat.label
    const color = (cat: ContextCategory) => colors[cat.label] ?? toneColorForCategory(cat.tone)
    const categories = detail.contextCategories.filter(c => c.key !== 'free').sort((a, b) => b.tokens - a.tokens)
    const share = (cat: ContextCategory) => 100 * cat.tokens / Math.max(1, sum.contextUsed)
    const pctLabel = (cat: ContextCategory) => share(cat) < 0.05 ? '<0.1%' : share(cat).toFixed(1) + '%'
    if (sum.postCompact) {
      const text = pending
        ? (zh ? '已压缩，等待下次推理报告用量' : 'Compacted · awaiting next request for usage')
        : (zh ? '已压缩 · 摘要与常驻分类合计约 ' : 'Compacted · summary + retained categories ≈ ') +
          sum.contextUsed.toLocaleString() + ' tokens'
      compCard.appendChild(el('div', 'pt-feedback', text))
    } else compCard.appendChild(el('div', 'pt-feedback',
      zh ? `占已用上下文的比例 · 共 ${sum.contextUsed.toLocaleString()} tokens`
         : `Share of used context · ${sum.contextUsed.toLocaleString()} tokens`))
    const bar = el('div', 'pt-stack-bar')
    for (const cat of categories) {
      const seg = el('div', segClassForCategory(cat.tone))
      seg.style.width = `${share(cat)}%`
      seg.style.background = color(cat)
      seg.title = `${label(cat)} · ${pctLabel(cat)} · ${cat.tokens.toLocaleString()} tokens`
      bar.appendChild(seg)
    }
    if (!pending) compCard.appendChild(bar)

    const details = el('div', 'pt-comp-details')
    disclosure(compHdr, details, sum.agent)
    const catList = el('div', 'pt-cat-list')
    for (const cat of categories) {
      const toggle = cat.children.length ? el('button', 'pt-cat-row') : null
      const row = toggle ?? el('div', 'pt-cat-row')
      const left = el('span', 'pt-cat-left')
      const dot = el('span', 'pt-dot')
      dot.style.background = color(cat)
      left.appendChild(dot)
      left.appendChild(el('span', undefined, label(cat)))
      row.appendChild(left)
      const valStr = `${formatTokensShort(cat.tokens)} · ${pctLabel(cat)}`
      row.appendChild(el('span', 'pt-mono', valStr))
      catList.appendChild(row)

      if (!toggle) continue
      const children = el('div', 'pt-cat-list')
      disclosure(toggle, children, sum.agent + ':' + cat.key, false)
      catList.appendChild(children)
      for (const child of cat.children) {
        const cRow = el('div', 'pt-cat-row pt-cat-child')
        cRow.appendChild(el('span', undefined, `↳ ${child.label}`))
        cRow.appendChild(el('span', 'pt-mono', formatTokensShort(child.tokens)))
        children.appendChild(cRow)
      }
    }
    details.appendChild(catList)
    const note = detail.contextSource === 'sqlite'
      ? (zh ? '按数据库分类比例折算' : 'Scaled from database categories')
      : (zh ? '按可见文本估算，未识别到的技能不单列' : 'Estimated from visible text. Only detected skills are listed.')
    if (sum.postCompact) {
      details.appendChild(el('div', 'pt-feedback', zh ? '下一次推理后自动校准。' : 'Updates with measured usage on the next request.'))
    } else details.appendChild(el('div', 'pt-feedback', `${s.sourceLabel[detail.contextSource]} · ${note}`))
    compCard.appendChild(details)
    cards.push(compCard)

    // Per-turn dual chart (Context % & KV Hit %)
    const chartCard = el('section', 'pt-card')
    const chartHdr = el('div', 'pt-card-hdr')
    chartHdr.appendChild(el('span', 'pt-card-title', s.dualChartTitle))
    chartHdr.appendChild(makeBadge(`${detail.turns.length} turns`))
    chartCard.appendChild(chartHdr)
    chartCard.appendChild(createDualTurnChartSvg(detail.turns, Boolean(sum.postCompact)))

    const legend = el('div', 'pt-legend-row')
    const legendDefs: Array<[string, string]> = [
      ['var(--orca-primary)', s.dualChartLegendCtx],
      ['var(--pt-cached)', s.dualChartLegendKv],
      ['var(--pt-tps)', 'TPS →'],
      ['var(--pt-danger)', s.dualChartLegendDrop],
      ['var(--pt-warn)', s.dualChartLegendCompact]
    ]
    for (const [color, text] of legendDefs) {
      const item = el('span', 'pt-legend-item')
      const dot = el('span', 'pt-dot')
      dot.style.background = color
      item.appendChild(dot)
      item.appendChild(el('span', undefined, text))
      legend.appendChild(item)
    }
    chartCard.appendChild(legend)
    cards.push(chartCard)

    return cards
  }

  function renderRequestsTab(snap: PowertoolsSnapshot, detail: SessionDetail, s: PanelStrings): HTMLElement[] {
    const out: HTMLElement[] = []

    const filterRow = el('div', 'pt-chip-row')
    const seg = el('div', 'pt-segmented')
    const filters: Array<[RequestFilter, string]> = [
      ['all', s.reqFilters.all],
      ['cacheDrop', s.reqFilters.cacheDrop],
      ['compacted', s.reqFilters.compacted],
      ['modelChanged', s.reqFilters.modelChanged]
    ]
    for (const [f, label] of filters) {
      const btn = el('button', reqFilter === f ? 'pt-seg-btn is-active' : 'pt-seg-btn', label)
      btn.type = 'button'
      btn.addEventListener('click', () => {
        reqFilter = f
        render()
      })
      seg.appendChild(btn)
    }
    filterRow.appendChild(seg)
    out.push(filterRow)

    const reversed = [...detail.turns].reverse().filter((t) => {
      if (reqFilter === 'cacheDrop') return t.flags.cacheDrop
      if (reqFilter === 'compacted') return t.flags.compacted
      if (reqFilter === 'modelChanged') return t.flags.modelChanged
      return true
    })

    if (reversed.length === 0) {
      const empty = el('div', 'pt-empty')
      empty.appendChild(el('div', undefined, s.reqEmpty))
      out.push(empty)
      return out
    }

    const list = el('div', 'pt-req-list')
    for (const t of reversed.slice(0, 80)) {
      const cls = [
        'pt-req-item',
        t.flags.cacheDrop ? 'has-drop' : '',
        t.flags.compacted ? 'has-compact' : ''
      ]
        .filter(Boolean)
        .join(' ')
      const row = el('div', cls)

      const top = el('div', 'pt-req-top')
      const left = el('span', 'pt-cat-left')
      left.appendChild(el('span', 'pt-mono', `#${t.index}`))
      left.appendChild(el('span', undefined, t.shortModel))
      if (t.flags.cacheDrop) left.appendChild(makeBadge(s.flagCacheDrop, 'danger'))
      if (t.flags.compacted) left.appendChild(makeBadge(s.flagCompacted, 'warn'))
      if (t.flags.modelChanged) left.appendChild(makeBadge(s.flagModelChanged, 'agy'))
      top.appendChild(left)
      top.appendChild(el('span', 'pt-feedback pt-mono', formatTimeShort(t.timestampMs)))
      row.appendChild(top)

      const metrics = el('div', 'pt-req-metrics pt-mono')
      const addM = (lbl: string, val: string) => {
        const sp = el('span')
        sp.appendChild(document.createTextNode(`${lbl} `))
        sp.appendChild(el('strong', undefined, val))
        metrics.appendChild(sp)
      }
      addM(
        'Ctx',
        `${formatTokensShort(t.contextUsed)}${t.contextPercent !== null ? ` (${t.contextPercent.toFixed(0)}%)` : ''}`
      )
      addM('KV', t.kvHitPercent !== null ? `${t.kvHitPercent.toFixed(0)}%` : '--')
      addM('In', formatTokensShort(t.uncachedInput))
      addM('Hit', formatTokensShort(t.cacheRead))
      addM('Out', formatTokensShort(t.output + t.reasoning))
      if (t.tps !== null) addM('TPS', `${t.tps.toFixed(1)}/s`)
      if (t.costUsd !== null) {
        addM('$', formatCost(t.costUsd, snap.settings.currency, snap.settings.usdToCnyRate))
      }
      row.appendChild(metrics)
      list.appendChild(row)
    }

    out.push(list)
    return out
  }

  function buildQuotaSection(
    title: string,
    variant: 'agy' | 'codex',
    accountLabel: string | null,
    subBadge: string | null,
    buckets: readonly QuotaBucketItem[],
    errText: string | null,
    s: PanelStrings
  ): HTMLElement {
    const card = el('section', 'pt-card')
    const hdr = el('div', 'pt-card-hdr')
    const left = el('div', 'pt-cat-left')
    left.appendChild(el('span', 'pt-card-title', title))
    if (subBadge) left.appendChild(makeBadge(subBadge, variant))
    hdr.appendChild(left)
    if (accountLabel) {
      hdr.appendChild(el('span', 'pt-feedback', accountLabel))
    }
    card.appendChild(hdr)

    if (buckets.length === 0) {
      card.appendChild(el('div', 'pt-feedback', errText || s.quotasUnavailable))
      return card
    }

    for (const b of buckets) {
      const item = el('div', 'pt-quota-item')
      const top = el('div', 'pt-meta-pair')
      top.appendChild(el('span', undefined, b.label))
      top.appendChild(
        el(
          'strong',
          'pt-mono',
          `${s.usedLabel} ${b.usedPercent.toFixed(0)}% · ${s.leftLabel} ${b.remainingPercent.toFixed(0)}%`
        )
      )
      item.appendChild(top)

      const track = el('div', 'pt-quota-track')
      const fillTone = b.usedPercent >= 90 ? 'is-danger' : b.usedPercent >= 75 ? 'is-warn' : ''
      const fill = el('div', `pt-quota-fill ${fillTone}`.trim())
      fill.style.width = `${Math.max(0, Math.min(100, b.usedPercent)).toFixed(1)}%`
      track.appendChild(fill)

      if (b.pace) {
        const tick = el('div', 'pt-pace-tick')
        tick.style.left = `${Math.max(0, Math.min(100, b.pace.elapsedPercent)).toFixed(1)}%`
        tick.title = s.paceLabel[b.pace.status](b.pace.deltaPercent)
        track.appendChild(tick)
      }
      item.appendChild(track)

      const bottom = el('div', 'pt-meta-pair')
      const countdown = formatCountdown(b.resetsAt)
      const resetTxt = countdown
        ? s.resetsIn(countdown)
        : b.resetDescription || s.resetSoon
      bottom.appendChild(el('span', undefined, resetTxt))
      if (b.pace) {
        const paceBadgeVariant =
          b.pace.status === 'ahead' ? 'warn' : b.pace.status === 'on-track' ? 'ok' : undefined
        bottom.appendChild(makeBadge(s.paceLabel[b.pace.status](b.pace.deltaPercent), paceBadgeVariant))
      }
      item.appendChild(bottom)

      card.appendChild(item)
    }

    return card
  }

  function renderQuotasTab(snap: PowertoolsSnapshot, s: PanelStrings): HTMLElement[] {
    const out: HTMLElement[] = []

    const topRow = el('div', 'pt-chip-row')
    topRow.appendChild(el('span', 'pt-feedback', s.offlineNote))
    const btn = el('button', 'pt-btn', `↻ ${s.quotasRefresh}`)
    btn.type = 'button'
    btn.addEventListener('click', () => {
      void requestSnapshot({ forceRefresh: true })
    })
    topRow.appendChild(btn)
    out.push(topRow)

    const meter = snap.quotas.dshMeter
    if (meter) {
      const zh = locale === 'zh-CN'
      const card = el('section', 'pt-card')
      const header = el('div', 'pt-card-hdr')
      header.append(el('span', 'pt-card-title', 'DeepSeek Harness'), makeBadge('Cost Meter', 'dsh'))
      card.appendChild(header)
      if (meter.reference) {
        const r = meter.reference
        card.appendChild(makeMetaPair(zh ? '历史对账余额' : 'Historical balance', r.currency + ' ' + r.total.toFixed(4)))
        card.appendChild(el('div', 'pt-feedback', new Date(r.at).toLocaleString() +
          (zh ? ' · 非实时余额' : ' · Not live')))
      }
      if (meter.day) {
        const d = meter.day
        const cost = snap.settings.currency === 'CNY' && d.cny !== null
          ? '¥' + d.cny.toFixed(4) : '$' + d.usd.toFixed(4)
        card.appendChild(makeMetaPair(d.date + (zh ? ' 账本估算' : ' estimate'), cost))
        card.appendChild(el('div', 'pt-feedback', d.calls + (zh ? ' 次调用 · 仅含 Cost Meter 已记录的用量' : ' calls · Cost Meter records only')))
      }
      out.push(card)
    }
    const agy = snap.quotas.antigravity
    const agyBadge = agy.accountCount > 1 ? `${agy.accountCount} accounts` : null
    out.push(
      buildQuotaSection(
        s.quotasAgyTitle,
        'agy',
        agy.accountLabel,
        agyBadge,
        agy.buckets,
        agy.error,
        s
      )
    )

    const cdx = snap.quotas.codex
    const cdxBadge = cdx.planType ? cdx.planType.toUpperCase() : null
    out.push(
      buildQuotaSection(
        s.quotasCdxTitle,
        'codex',
        cdx.accountLabel,
        cdxBadge,
        cdx.buckets,
        cdx.error,
        s
      )
    )

    return out
  }

  function renderIntensity(days: PowertoolsSnapshot['overview']['daily42d']): HTMLElement {
    const zh = locale === 'zh-CN'
    const card = el('section', 'pt-card')
    const header = el('div', 'pt-card-hdr')
    const values = days.map(d => d.agyTokens + d.codexTokens + d.dshTokens)
    const peak = Math.max(...values)
    const best = days[values.lastIndexOf(peak)]
    header.append(el('span', 'pt-card-title', zh ? '每日用量 · 42 天' : 'Daily intensity · 42 days'),
      makeBadge(peak ? (zh ? '峰值 ' : 'Peak ') + best.label : '—'))
    const grid = el('div', 'pt-heat-grid')
    const info = el('div', 'pt-feedback pt-heat-info')
    const describe = (i: number) => {
      const d = days[i]
      return d.label + ' · ' + values[i].toLocaleString() + ' tokens · ' + d.requests + (zh ? ' 次请求' : ' requests')
    }
    function select(i: number) {
      intensityDate = days[i].dateKey
      info.textContent = describe(i)
      for (const [n, cell] of Array.from(grid.children).entries()) cell.setAttribute('aria-pressed', String(n === i))
    }
    days.forEach((day, i) => {
      const level = values[i] ? Math.max(1, Math.ceil(4 * Math.sqrt(values[i] / peak))) : 0
      const cell = el('button', 'pt-heat-cell pt-heat-' + level)
      cell.type = 'button'
      cell.title = day.dateKey + ' · AGY ' + day.agyTokens.toLocaleString() + ' · Codex ' + day.codexTokens.toLocaleString() + ' · DSH ' + day.dshTokens.toLocaleString()
      cell.setAttribute('aria-label', describe(i))
      cell.addEventListener('click', () => select(i))
      cell.addEventListener('mouseenter', () => { info.textContent = describe(i) })
      cell.addEventListener('mouseleave', () => {
        const selectedIdx = days.findIndex(d => d.dateKey === intensityDate)
        if (selectedIdx >= 0) info.textContent = describe(selectedIdx)
      })
      grid.appendChild(cell)
    })
    const index = days.findIndex(d => d.dateKey === intensityDate)
    select(index >= 0 ? index : days.length - 1)
    const footer = el('div', 'pt-heat-footer pt-feedback')
    const scale = el('div', 'pt-heat-scale')
    scale.appendChild(el('span', undefined, zh ? '少' : 'Less'))
    for (let i = 0; i <= 4; i++) scale.appendChild(el('span', 'pt-heat-cell pt-heat-' + i))
    scale.appendChild(el('span', undefined, zh ? '多' : 'More'))
    footer.append(el('span', undefined, days[0].label), scale, el('span', undefined, days[days.length - 1].label))
    card.append(header, info, grid, footer)
    return card
  }

  function renderOverviewTab(snap: PowertoolsSnapshot, s: PanelStrings): HTMLElement[] {
    const out: HTMLElement[] = []
    const row = el('div', 'pt-chip-row')

    const periodGroup = el('div', 'pt-segmented')
    const periods: Array<[OverviewPeriod, string]> = [
      ['day', s.periods.day],
      ['week', s.periods.week],
      ['month', s.periods.month]
    ]
    for (const [p, label] of periods) {
      const btn = el('button', overviewPeriod === p ? 'pt-seg-btn is-active' : 'pt-seg-btn', label)
      btn.type = 'button'
      btn.addEventListener('click', () => {
        overviewPeriod = p
        render()
      })
      periodGroup.appendChild(btn)
    }
    row.appendChild(periodGroup)

    const agentGroup = el('div', 'pt-segmented')
    const engines: Array<[AgentFilter, string]> = [
      ['all', s.filterAll],
      ['antigravity', s.filterAgy],
      ['codex', s.filterCodex], ['dsh', 'DSH']
    ]
    for (const [ag, label] of engines) {
      const btn = el('button', snap.agentFilter === ag ? 'pt-seg-btn is-active' : 'pt-seg-btn', label)
      btn.type = 'button'
      btn.addEventListener('click', () => {
        void requestSnapshot({ agentFilter: ag })
      })
      agentGroup.appendChild(btn)
    }
    row.appendChild(agentGroup)
    out.push(row)

    const stats = snap.overview.periods[overviewPeriod]
    const kpiCard = el('section', 'pt-card')
    const grid = el('div', 'pt-kpi-grid')

    const addKpi = (lbl: string, num: string) => {
      const box = el('div', 'pt-kpi-box')
      box.appendChild(el('span', 'pt-kpi-lbl', lbl))
      box.appendChild(el('span', 'pt-kpi-num pt-mono', num))
      grid.appendChild(box)
    }
    addKpi(s.kpiRequests, String(stats.requests))
    addKpi(s.kpiTokens, formatTokensShort(stats.totalTokens))
    addKpi(
      s.kpiAvgKv,
      stats.avgKvHitPercent !== null ? `${stats.avgKvHitPercent.toFixed(1)}%` : '--'
    )
    addKpi(
      s.kpiCacheSaved,
      snap.agentFilter === 'dsh' ? '—' : formatCost(stats.cacheSavingsUsd, snap.settings.currency, snap.settings.usdToCnyRate)
    )
    kpiCard.appendChild(grid)
    kpiCard.appendChild(
      makeMetaPair(
        s.kpiRefCost,
        snap.agentFilter === 'dsh' ? '—' : formatCost(stats.costUsd, snap.settings.currency, snap.settings.usdToCnyRate)
      )
    )
    if (snap.agentFilter === 'all' && stats.byAgent.some(a => a.agent === 'dsh' && a.requests)) {
      kpiCard.appendChild(el('div', 'pt-feedback', locale === 'zh-CN' ? '费用和缓存节省不含 DSH' : 'Cost and savings exclude DSH'))
    }
    out.push(kpiCard)
    if (snap.overview.daily42d?.length) out.push(renderIntensity(snap.overview.daily42d))

    // 7-Day Activity Bar Chart
    const chartCard = el('section', 'pt-card')
    const chartHdr = el('div', 'pt-card-hdr')
    chartHdr.appendChild(el('span', 'pt-card-title', s.daily7dTitle))
    chartCard.appendChild(chartHdr)
    chartCard.appendChild(createDaily7dSvg(snap.overview.daily7d))
    const legend = el('div', 'pt-legend-row')
    const addLeg = (color: string, txt: string) => {
      const item = el('span', 'pt-legend-item')
      const dot = el('span', 'pt-dot')
      dot.style.background = color
      item.appendChild(dot)
      item.appendChild(el('span', undefined, txt))
      legend.appendChild(item)
    }
    addLeg('var(--pt-agy)', 'Antigravity')
    addLeg('var(--pt-dsh)', 'DSH')
    addLeg('var(--pt-codex)', 'Codex')
    chartCard.appendChild(legend)
    out.push(chartCard)

    // Dual Engine Breakdown
    const agentCard = el('section', 'pt-card')
    agentCard.appendChild(el('div', 'pt-card-title', s.byAgentTitle))
    for (const a of stats.byAgent) {
      const rowEl = el('div', 'pt-cat-row')
      const left = el('span', 'pt-cat-left')
      left.appendChild(
        makeBadge(
          a.agent === 'dsh' ? 'DSH' : a.agent === 'antigravity' ? 'AGY' : 'Codex',
          a.agent === 'dsh' ? 'dsh' : a.agent === 'antigravity' ? 'agy' : 'codex'
        )
      )
      left.appendChild(
        el('span', 'pt-mono', `${a.requests} req · KV ${a.kvHitPercent !== null ? `${a.kvHitPercent}%` : '--'}`)
      )
      rowEl.appendChild(left)
      rowEl.appendChild(
        el(
          'span',
          'pt-mono',
          `${formatTokensShort(a.totalTokens)} · ${a.agent === 'dsh' ? '—' : formatCost(a.costUsd, snap.settings.currency, snap.settings.usdToCnyRate)}`
        )
      )
      agentCard.appendChild(rowEl)
    }
    out.push(agentCard)

    // Top Models
    if (stats.topModels.length > 0) {
      const mCard = el('section', 'pt-card')
      mCard.appendChild(el('div', 'pt-card-title', s.topModelsTitle))
      for (const m of stats.topModels) {
        const mRow = el('div', 'pt-cat-row')
        const left = el('span', 'pt-cat-left')
        left.appendChild(
          makeBadge(
            m.agent === 'dsh' ? 'DSH' : m.agent === 'antigravity' ? 'AGY' : 'CDX',
            m.agent === 'dsh' ? 'dsh' : m.agent === 'antigravity' ? 'agy' : 'codex'
          )
        )
        left.appendChild(el('span', undefined, m.shortModel))
        mRow.appendChild(left)
        mRow.appendChild(
          el(
            'span',
            'pt-mono',
            `${formatTokensShort(m.totalTokens)} · ${m.kvHitPercent !== null ? `${m.kvHitPercent}%` : '--'}`
          )
        )
        mCard.appendChild(mRow)
      }
      out.push(mCard)
    }

    return out
  }

  function render(): void {
    const scroll = document.scrollingElement?.scrollTop ?? 0
    const mainScroll = root.querySelector('.pt-main')?.scrollTop ?? 0
    const frag = document.createDocumentFragment()
    frag.appendChild(buildHeader())

    const main = el('main', 'pt-main')
    if (!snapshot) {
      main.appendChild(el('div', 'pt-empty', 'Loading…'))
    } else {
      if (snapshot.loadingHistory && activeTab !== 'quotas') {
        main.appendChild(el('div', 'pt-feedback', locale === 'zh-CN'
          ? '正在加载历史会话，统计暂不完整…'
          : 'Loading session history. Statistics are partial…'))
      }
      if (activeTab === 'context' || activeTab === 'requests') {
        main.appendChild(buildSessionToolbar(snapshot))
        if (!snapshot.activeSession) {
          if (!snapshot.loadingHistory) main.appendChild(renderEmptySessions(snapshot))
        } else if (activeTab === 'context') {
          for (const node of renderContextTab(snapshot, snapshot.activeSession, msg)) {
            main.appendChild(node)
          }
        } else {
          for (const node of renderRequestsTab(snapshot, snapshot.activeSession, msg)) {
            main.appendChild(node)
          }
        }
      } else if (activeTab === 'quotas') {
        for (const node of renderQuotasTab(snapshot, msg)) {
          main.appendChild(node)
        }
      } else {
        for (const node of renderOverviewTab(snapshot, msg)) {
          main.appendChild(node)
        }
      }
    }

    frag.appendChild(main)
    root.replaceChildren(frag)
    main.scrollTop = mainScroll
    if (document.scrollingElement) document.scrollingElement.scrollTop = scroll
  }

  if (typeof orca !== 'undefined') {
    let deferredOnSelectBlur = false
    orca.plugin.on('powertools.snapshot', (next) => {
      if (snapshot && snapshot.updatedAt > next.updatedAt) return
      snapshot = next
      const focused = document.activeElement
      if (focused instanceof HTMLSelectElement && root.contains(focused)) {
        if (!deferredOnSelectBlur) {
          deferredOnSelectBlur = true
          focused.addEventListener('blur', () => {
            deferredOnSelectBlur = false
            render()
          }, { once: true })
        }
        return
      }
      render()
    })
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) void requestSnapshot()
    })
    orca.on('theme', () => {
      render()
    })
    render()
    void requestSnapshot()
  }
}

bootPanel()
