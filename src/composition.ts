type Item = Record<string, unknown>

function empty() {
  return { chat: 0, tools: 0, skills: 0, system: 0 }
}
export type ContentWeights = ReturnType<typeof empty>

// Approximate visible text only. Never count encrypted reasoning or image bytes.
function weight(value: unknown): number {
  if (!value) return 0
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  const wide = text.replace(/[\x00-\x7f]+/g, '').length
  return Math.round((text.length - wide) / 4 + wide)
}

function message(counts: ContentWeights, text: string, system: boolean) {
  if (!text) return
  const rest = text.replace(/<(skills_instructions|available_skills|skill|skills)\b[^>]*>[\s\S]*?<\/\1>/gi, block => {
    counts.skills += weight(block)
    return ''
  })
  counts[system ? 'system' : 'chat'] += weight(rest)
}

export function agyWeights(steps: { stepIndex: number; obj: Item }[], end: number, resets: Set<number>) {
  let counts = empty()
  for (let i = 0; i <= end; i++) {
    const { stepIndex, obj } = steps[i]
    if (resets.has(stepIndex)) counts = empty()
    if (i === end) break
    const text = typeof obj.content === 'string' ? obj.content : ''
    if (obj.type === 'SYSTEM_MESSAGE' || obj.type === 'USER_INPUT' || obj.type === 'PLANNER_RESPONSE') {
      message(counts, text, obj.type === 'SYSTEM_MESSAGE')
      if (Array.isArray(obj.tool_calls) && obj.tool_calls.length) counts.tools += weight(obj.tool_calls)
    } else if (/skill/i.test(String(obj.type))) counts.skills += weight(text)
    else if (obj.type !== 'ERROR_MESSAGE') counts.tools += weight(text)
  }
  return counts
}

export class CodexComposition {
  private base = empty()
  private counts = empty()
  private beforeOutput?: ContentWeights
  private usage?: ContentWeights
  private skillCalls = new Set<string>()
  latest = empty()

  instructions(value: unknown) {
    const text = typeof value === 'string' ? value : (value as Item | null)?.text
    if (typeof text === 'string') message(this.base, text, true)
    this.counts = { ...this.base }
  }

  compact(payload: Item) {
    this.counts = { ...this.base }
    this.beforeOutput = this.usage = undefined
    this.skillCalls.clear()
    if (Array.isArray(payload.replacement_history)) {
      for (const item of payload.replacement_history) if (item && typeof item === 'object') this.item(item)
      this.beforeOutput = undefined
    } else this.counts.chat += weight(payload.message)
  }

  item(p: Item) {
    const kind = String(p.type)
    const call = kind.endsWith('_call')
    if (call || p.role === 'assistant' || kind === 'reasoning') {
      this.beforeOutput ??= { ...this.counts }
    }
    if (kind === 'message') {
      const system = p.role === 'developer' || p.role === 'system'
      if (typeof p.content === 'string') message(this.counts, p.content, system)
      else if (Array.isArray(p.content)) {
        for (const part of p.content) if (typeof part?.text === 'string') message(this.counts, part.text, system)
      }
    } else if (kind === 'additional_tools') this.counts.tools += weight(p.tools)
    else if (call) {
      const args = p.arguments ?? p.input
      if (typeof p.call_id === 'string' && (/^(?:load_)?skill$/i.test(String(p.name)) ||
        (typeof args === 'string' && /(?:get-content|cat |read_file|readfile|sed |head ).{0,500}skill\.md/i.test(args)))) {
        this.skillCalls.add(p.call_id)
      }
      this.counts.tools += weight(p.name) + weight(args)
    } else if (kind.endsWith('_call_output')) {
      const skill = typeof p.call_id === 'string' && this.skillCalls.delete(p.call_id)
      this.counts[skill ? 'skills' : 'tools'] += weight(p.output)
    }
  }

  // A tool result can be logged between token_usage_record and token_count.
  capture() {
    this.usage = this.beforeOutput ?? { ...this.counts }
    this.beforeOutput = undefined
  }

  commit() {
    this.latest = this.usage ?? this.beforeOutput ?? { ...this.counts }
    this.usage = this.beforeOutput = undefined
  }
}
