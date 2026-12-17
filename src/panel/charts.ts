import type { DailyActivityBucket, ChartTurn } from '../protocol'
import { formatTokensShort } from './i18n'

const SVG_NS = 'http://www.w3.org/2000/svg'

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs?: Record<string, string | number>
): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag)
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      node.setAttribute(k, String(v))
    }
  }
  return node
}

/**
 * Renders a circular SVG progress ring for context utilization.
 */
export function createContextRingSvg(params: {
  percent: number | null
  toneClass: 'ok' | 'warn' | 'danger'
  centerTop: string
  centerSub: string
}): SVGSVGElement {
  const size = 92
  const stroke = 8
  const r = (size - stroke) / 2
  const c = 2 * Math.PI * r
  const pct = params.percent !== null ? Math.max(0, Math.min(100, params.percent)) : 0
  const offset = c * (1 - pct / 100)

  const svg = svgEl('svg', {
    viewBox: `0 0 ${size} ${size}`,
    class: `pt-ring-svg pt-tone-${params.toneClass}`,
    width: size,
    height: size,
    role: 'img',
    'aria-label': `${params.centerTop} ${params.centerSub}`
  })

  svg.appendChild(
    svgEl('circle', {
      cx: size / 2,
      cy: size / 2,
      r,
      fill: 'none',
      class: 'pt-ring-track',
      'stroke-width': stroke
    })
  )

  if (pct > 0) {
    svg.appendChild(
      svgEl('circle', {
        cx: size / 2,
        cy: size / 2,
        r,
        fill: 'none',
        class: 'pt-ring-fill',
        'stroke-width': stroke,
        'stroke-linecap': 'round',
        'stroke-dasharray': c.toFixed(2),
        'stroke-dashoffset': offset.toFixed(2),
        transform: `rotate(-90 ${size / 2} ${size / 2})`
      })
    )
  }

  const topText = svgEl('text', {
    x: size / 2,
    y: size / 2 - 2,
    'text-anchor': 'middle',
    'dominant-baseline': 'central',
    class: 'pt-ring-val'
  })
  topText.textContent = params.centerTop
  svg.appendChild(topText)

  const subText = svgEl('text', {
    x: size / 2,
    y: size / 2 + 15,
    'text-anchor': 'middle',
    'dominant-baseline': 'central',
    class: 'pt-ring-sub'
  })
  subText.textContent = params.centerSub
  svg.appendChild(subText)

  return svg
}

/**
 * Charts Context % and KV Hit % against the left axis and TPS against the right, with
 * compaction lines and cache-drop warning markers.
 */
export function createDualTurnChartSvg(turns: readonly ChartTurn[], postCompact = false): SVGSVGElement {
  const width = 320
  const height = 112
  const padL = 26
  const slice = turns.slice(-36)
  const speeds = slice.map(t => t.tps !== null && Number.isFinite(t.tps) && t.tps >= 0 ? t.tps : null)
  const peak = Math.max(0, ...speeds.map(v => v ?? 0))
  const step = 10 ** Math.floor(Math.log10(Math.max(1, peak))) / 5
  const ceiling = Math.max(1, Math.ceil(peak / step) * step)
  const hasTps = speeds.some(v => v !== null)
  const padR = hasTps ? 32 : 10
  const padT = 10
  const padB = 18
  const plotW = width - padL - padR - (postCompact ? 8 : 0)
  const plotH = height - padT - padB

  const svg = svgEl('svg', {
    viewBox: `0 0 ${width} ${height}`,
    class: 'pt-dual-svg',
    preserveAspectRatio: 'none'
  })

  // Horizontal grid lines at 0%, 50%, 100%
  for (const pct of [0, 50, 100]) {
    const y = padT + plotH - (pct / 100) * plotH
    svg.appendChild(
      svgEl('line', {
        x1: padL,
        y1: y,
        x2: padL + plotW,
        y2: y,
        class: 'pt-grid-line'
      })
    )
    const lbl = svgEl('text', {
      x: padL - 4,
      y: y + 3,
      'text-anchor': 'end',
      class: 'pt-axis-lbl'
    })
    lbl.textContent = `${pct}%`
    svg.appendChild(lbl)
    if (hasTps) {
      const right = svgEl('text', {
        x: padL + plotW + (postCompact ? 11 : 5), y: y + 3, class: 'pt-axis-lbl pt-tps-label'
      })
      const tick = ceiling * pct / 100
      right.textContent = tick < 10 ? String(Number(tick.toFixed(1))) : formatTokensShort(tick)
      svg.appendChild(right)
    }
  }

  if (slice.length === 0) return svg

  const xAt = (idx: number): number => {
    if (slice.length === 1) return padL + plotW / 2
    return padL + (idx / (slice.length - 1)) * plotW
  }
  const yAt = (pct: number): number => padT + plotH - (Math.max(0, Math.min(100, pct)) / 100) * plotH

  // The checkpoint follows the last measured turn. Do not invent a new data point.
  if (postCompact) {
    const x = padL + plotW + 6
    svg.appendChild(svgEl('line', { x1: x, x2: x, y1: padT, y2: padT + plotH, class: 'pt-compact-line' }))
  }
  // Compaction vertical markers
  slice.forEach((t, i) => {
    if (!t.flags.compacted) return
    const x = xAt(i)
    svg.appendChild(
      svgEl('line', {
        x1: x,
        y1: padT,
        x2: x,
        y2: padT + plotH,
        class: 'pt-compact-line'
      })
    )
  })

  // Context % polyline + subtle area
  const ctxPts = slice
    .map((t, i) => (t.contextPercent !== null ? `${xAt(i).toFixed(1)},${yAt(t.contextPercent).toFixed(1)}` : null))
    .filter((p): p is string => Boolean(p))

  if (ctxPts.length >= 2) {
    const areaD = `M ${padL},${padT + plotH} L ${ctxPts.join(' L ')} L ${xAt(slice.length - 1).toFixed(1)},${padT + plotH} Z`
    svg.appendChild(svgEl('path', { d: areaD, class: 'pt-ctx-area' }))
    svg.appendChild(
      svgEl('polyline', {
        points: ctxPts.join(' '),
        fill: 'none',
        class: 'pt-ctx-line'
      })
    )
  } else if (ctxPts.length === 1) {
    const [cx, cy] = ctxPts[0].split(',')
    svg.appendChild(svgEl('circle', { cx, cy, r: 3, class: 'pt-ctx-dot' }))
  }

  // KV Hit % polyline
  const kvPts = slice
    .map((t, i) => (t.kvHitPercent !== null ? `${xAt(i).toFixed(1)},${yAt(t.kvHitPercent).toFixed(1)}` : null))
    .filter((p): p is string => Boolean(p))

  if (kvPts.length >= 2) {
    svg.appendChild(
      svgEl('polyline', {
        points: kvPts.join(' '),
        fill: 'none',
        class: 'pt-kv-line'
      })
    )
  } else if (kvPts.length === 1) {
    const [cx, cy] = kvPts[0].split(',')
    svg.appendChild(svgEl('circle', { cx, cy, r: 3, class: 'pt-kv-dot' }))
  }

  // Break the line at missing measurements. Keep isolated samples visible.
  const points: string[] = []
  speeds.forEach((speed, i) => {
    if (speed === null) return
    const cx = xAt(i).toFixed(1)
    const cy = yAt(100 * speed / ceiling).toFixed(1)
    points.push(cx + ',' + cy)
    if (speeds[i + 1] == null && points.length > 1) {
      svg.appendChild(svgEl('polyline', {
        points: points.join(' '), fill: 'none', class: 'pt-tps-line'
      }))
    }
    const dot = svgEl('circle', {
      cx, cy, r: points.length === 1 && speeds[i + 1] == null ? 2.5 : 1.6, class: 'pt-tps-dot'
    })
    const tip = svgEl('title')
    tip.textContent = '#' + slice[i].index + ' · ' + speed.toFixed(1) + ' TPS'
    dot.appendChild(tip)
    svg.appendChild(dot)
    if (speeds[i + 1] == null) points.length = 0
  })

  // Cache-drop alert dots
  slice.forEach((t, i) => {
    if (!t.flags.cacheDrop || t.kvHitPercent === null) return
    svg.appendChild(
      svgEl('circle', {
        cx: xAt(i).toFixed(1),
        cy: yAt(t.kvHitPercent).toFixed(1),
        r: 3.5,
        class: 'pt-drop-dot'
      })
    )
  })

  // Start / end turn index labels
  const firstLbl = svgEl('text', {
    x: padL,
    y: height - 4,
    'text-anchor': 'start',
    class: 'pt-axis-lbl'
  })
  firstLbl.textContent = `#${slice[0].index}`
  svg.appendChild(firstLbl)

  if (slice.length > 1) {
    const lastLbl = svgEl('text', {
      x: padL + plotW,
      y: height - 4,
      'text-anchor': 'end',
      class: 'pt-axis-lbl'
    })
    lastLbl.textContent = `#${slice[slice.length - 1].index}`
    svg.appendChild(lastLbl)
  }

  return svg
}

/**
 * Renders a 7-day stacked bar chart comparing Antigravity vs Codex token volume.
 */
export function createDaily7dSvg(buckets: readonly DailyActivityBucket[]): SVGSVGElement {
  const width = 320
  const height = 110
  const padL = 6
  const padR = 6
  const padT = 14
  const padB = 18
  const plotW = width - padL - padR
  const plotH = height - padT - padB

  const svg = svgEl('svg', {
    viewBox: `0 0 ${width} ${height}`,
    class: 'pt-bar-svg'
  })

  const maxTok = Math.max(
    1,
    ...buckets.map((b) => b.agyTokens + b.codexTokens + b.dshTokens)
  )

  const colW = buckets.length > 0 ? plotW / buckets.length : plotW
  const barW = Math.max(10, Math.min(26, colW * 0.56))

  buckets.forEach((b, i) => {
    const total = b.agyTokens + b.codexTokens + b.dshTokens
    const cx = padL + i * colW + colW / 2
    const x = cx - barW / 2
    const agyH = (b.agyTokens / maxTok) * plotH
    const cdxH = (b.codexTokens / maxTok) * plotH
    const baseY = padT + plotH

    if (b.agyTokens > 0) {
      svg.appendChild(
        svgEl('rect', {
          x: x.toFixed(1),
          y: (baseY - agyH).toFixed(1),
          width: barW.toFixed(1),
          height: Math.max(1.5, agyH).toFixed(1),
          rx: 2,
          class: 'pt-bar-agy'
        })
      )
    }
    if (b.codexTokens > 0) {
      svg.appendChild(
        svgEl('rect', {
          x: x.toFixed(1),
          y: (baseY - agyH - cdxH).toFixed(1),
          width: barW.toFixed(1),
          height: Math.max(1.5, cdxH).toFixed(1),
          rx: 2,
          class: 'pt-bar-codex'
        })
      )
    }
    const dshH = b.dshTokens / maxTok * plotH
    if (dshH > 0) svg.appendChild(svgEl('rect', {
      x, y: baseY - agyH - cdxH - dshH, width: barW, height: Math.max(1.5, dshH), rx: 2, fill: 'var(--pt-dsh)'
    }))
    if (total > 0) {
      const topLbl = svgEl('text', {
        x: cx.toFixed(1),
        y: Math.max(9, baseY - agyH - cdxH - dshH - 3).toFixed(1),
        'text-anchor': 'middle',
        class: 'pt-bar-val'
      })
      topLbl.textContent = formatTokensShort(total)
      svg.appendChild(topLbl)
    }

    const dayLbl = svgEl('text', {
      x: cx.toFixed(1),
      y: height - 4,
      'text-anchor': 'middle',
      class: 'pt-axis-lbl'
    })
    dayLbl.textContent = b.label
    svg.appendChild(dayLbl)
  })

  return svg
}
