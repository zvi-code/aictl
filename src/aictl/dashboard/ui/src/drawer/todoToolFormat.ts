import type { FlowEvent } from '../data/contract.gen'

export interface TodoCallDisplay {
  label: string
  summary: string
  tone: 'ok' | 'accent' | 'warn' | 'bad' | 'neutral'
}

const STATUS_ALIASES: Record<string, string> = {
  completed: 'done',
  complete: 'done',
  done: 'done',
  in_progress: 'in_progress',
  'in-progress': 'in_progress',
  active: 'in_progress',
  blocked: 'blocked',
  failed: 'blocked',
  pending: 'pending',
  not_started: 'pending',
  cancelled: 'cancelled',
  canceled: 'cancelled',
}

function normStatus(raw: unknown): string {
  const s = String(raw ?? '').trim().toLowerCase()
  return STATUS_ALIASES[s] ?? (s || 'pending')
}

function parseArgs(tool: FlowEvent): Record<string, unknown> | null {
  if (!tool.params) return null
  try {
    const parsed = JSON.parse(tool.params)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function splitSqlStatements(sql: string): string[] {
  const out: string[] = []
  let buf = ''
  let inStr = false
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]
    if (inStr) {
      buf += ch
      if (ch === "'") {
        if (sql[i + 1] === "'") { buf += "'"; i++ }
        else inStr = false
      }
      continue
    }
    if (ch === "'") { inStr = true; buf += ch }
    else if (ch === '-' && sql[i + 1] === '-') {
      const nl = sql.indexOf('\n', i + 2)
      if (nl < 0) break
      i = nl
    } else if (ch === ';') {
      const trimmed = buf.trim()
      if (trimmed) out.push(trimmed)
      buf = ''
    } else {
      buf += ch
    }
  }
  const tail = buf.trim()
  if (tail) out.push(tail)
  return out
}

function countValueTuples(valuesPart: string): { count: number; firstId: string } {
  let count = 0
  let firstId = ''
  let depth = 0
  let inStr = false
  let cur = ''
  for (let i = 0; i < valuesPart.length; i++) {
    const ch = valuesPart[i]
    if (inStr) {
      if (ch === "'") {
        if (valuesPart[i + 1] === "'") { cur += "'"; i++ }
        else inStr = false
      } else cur += ch
      continue
    }
    if (ch === "'") { inStr = true; continue }
    if (ch === '(') {
      if (depth === 0) cur = ''
      depth++
    } else if (ch === ')') {
      depth = Math.max(0, depth - 1)
      if (depth === 0) {
        count++
        if (!firstId && cur.trim()) firstId = cur.trim().split(',')[0].trim()
      }
    } else if (depth === 1 && !firstId) {
      cur += ch
    }
  }
  return { count, firstId }
}

function summarizeSqlTodo(sql: string, description?: string): TodoCallDisplay | null {
  const low = sql.toLowerCase()
  if (!low.includes('todos') && !low.includes('todo_deps')) return null

  const parts: string[] = []
  let addedTodos = 0
  let firstAdded = ''
  let addedDeps = 0
  let deleted = 0
  let readOnly = true
  const updatesByStatus = new Map<string, string[]>()

  for (const stmt of splitSqlStatements(sql)) {
    const ins = stmt.match(/^\s*(?:insert(?:\s+or\s+\w+)?|replace)\s+into\s+(?:[\w"`[\]]+\.)?["`[]?(todos|todo_deps)["`\]]?\b[\s\S]*?\bvalues\s*([\s\S]+)$/i)
    if (ins) {
      readOnly = false
      const tbl = ins[1].toLowerCase()
      const { count, firstId } = countValueTuples(ins[2])
      if (tbl === 'todos') {
        addedTodos += Math.max(1, count)
        if (!firstAdded && firstId) firstAdded = firstId
      } else {
        addedDeps += Math.max(1, count)
      }
      continue
    }
    const upd = stmt.match(/^\s*update(?:\s+or\s+\w+)?\s+(?:[\w"`[\]]+\.)?["`[]?todos["`\]]?\s+set\s+([\s\S]+?)(?:\s+where\s+([\s\S]+))?$/i)
    if (upd) {
      readOnly = false
      const stMatch = upd[1].match(/\bstatus\s*=\s*'((?:[^']|'')*)'/i)
      const status = stMatch ? normStatus(stMatch[1].replace(/''/g, "'")) : 'updated'
      const where = upd[2] ?? ''
      const ids: string[] = []
      const inMatch = where.match(/\bid\s+in\s*\(([^)]*)\)/i)
      if (inMatch) {
        for (const m of inMatch[1].matchAll(/'((?:[^']|'')*)'/g)) ids.push(m[1].replace(/''/g, "'"))
      }
      for (const m of where.matchAll(/\bid\s*=\s*'((?:[^']|'')*)'/gi)) {
        const id = m[1].replace(/''/g, "'")
        if (!ids.includes(id)) ids.push(id)
      }
      const list = updatesByStatus.get(status) ?? []
      list.push(...(ids.length ? ids : ['*']))
      updatesByStatus.set(status, list)
      continue
    }
    if (/^\s*delete\s+from\s+(?:[\w"`[\]]+\.)?["`[]?todos["`\]]?\b/i.test(stmt)) {
      readOnly = false
      deleted++
    }
  }

  if (addedTodos > 0) {
    parts.push(`+${addedTodos} ${addedTodos === 1 ? 'todo' : 'todos'}${firstAdded ? ` (${firstAdded}${addedTodos > 1 ? '…' : ''})` : ''}`)
  }
  for (const [status, ids] of updatesByStatus) {
    const clean = ids.filter(id => id !== '*')
    if (clean.length === 1) parts.push(`${clean[0]} → ${status}`)
    else if (clean.length > 1) parts.push(`${clean.length} todos → ${status}`)
    else parts.push(`todos → ${status}`)
  }
  if (addedDeps > 0) parts.push(`+${addedDeps} ${addedDeps === 1 ? 'dep' : 'deps'}`)
  if (deleted > 0) parts.push('removed todos')

  if (readOnly) {
    return {
      label: 'Todos',
      summary: description?.trim() || 'Query todos',
      tone: 'neutral',
    }
  }

  const tone: TodoCallDisplay['tone'] = updatesByStatus.has('blocked') ? 'bad'
    : updatesByStatus.has('done') ? 'ok'
    : (updatesByStatus.has('in_progress') || addedTodos > 0) ? 'accent'
    : 'neutral'

  return {
    label: 'Todos',
    summary: parts.join(' · ') || description?.trim() || 'Update todos',
    tone,
  }
}

function summarizeChecklist(items: ReadonlyArray<{ status: string; title: string }>, label: string): TodoCallDisplay {
  const total = items.length
  const done = items.filter(i => i.status === 'done').length
  const blocked = items.filter(i => i.status === 'blocked').length
  const active = items.find(i => i.status === 'in_progress')
  const bits = [`${done}/${total} done`]
  if (blocked > 0) bits.push(`${blocked} blocked`)
  if (active?.title) bits.push(`active: ${active.title.slice(0, 72)}`)
  return {
    label,
    summary: bits.join(' · '),
    tone: blocked > 0 ? 'bad' : done === total && total > 0 ? 'ok' : active ? 'accent' : 'neutral',
  }
}

/** Human-readable label and summary for todo, plan, and task-status tool calls in Flow. */
export function formatTodoToolCall(tool: FlowEvent): TodoCallDisplay | null {
  const rawName = (tool.to || tool.name || '').trim()
  const name = rawName.toLowerCase()
  if (!name) return null
  const args = parseArgs(tool)

  if (name === 'sql') {
    const query = typeof args?.query === 'string' ? args.query : (tool.target || '')
    const desc = typeof args?.description === 'string' ? args.description : undefined
    return summarizeSqlTodo(query, desc)
  }

  if (name === 'update_todo') {
    const text = typeof args?.todos === 'string' ? args.todos : ''
    const items = text.split(/\r?\n/).flatMap(line => {
      const m = line.match(/^\s*[-*+]\s*\[([xX~!\s-])\]\s*(.+?)\s*$/)
      if (!m) return []
      const mark = m[1].trim().toLowerCase()
      const title = m[2].trim()
      const status = mark === 'x' ? 'done' : mark === '~' ? 'in_progress' : mark === '!' ? 'blocked'
        : /^blocked\s*[:-]/i.test(title) ? 'blocked' : 'pending'
      return [{ status, title }]
    })
    return items.length ? summarizeChecklist(items, 'Todo checklist') : { label: 'Todo checklist', summary: 'Updated checklist', tone: 'accent' }
  }

  if (name === 'todowrite' || name === 'manage_todo_list') {
    const raw = (args?.todos ?? args?.todoList)
    if (Array.isArray(raw)) {
      const items = raw.filter((v): v is Record<string, unknown> => !!v && typeof v === 'object').map(v => ({
        status: normStatus(v.status),
        title: String(v.content ?? v.title ?? v.subject ?? ''),
      }))
      if (items.length) return summarizeChecklist(items, 'Todos')
    }
    return { label: 'Todos', summary: 'Updated todo list', tone: 'accent' }
  }

  if (name === 'update_plan') {
    const raw = args?.plan
    if (Array.isArray(raw)) {
      const items = raw.filter((v): v is Record<string, unknown> => !!v && typeof v === 'object').map(v => ({
        status: normStatus(v.status),
        title: String(v.step ?? v.title ?? ''),
      }))
      if (items.length) return summarizeChecklist(items, 'Plan')
    }
    return { label: 'Plan', summary: 'Updated plan', tone: 'accent' }
  }

  if (name === 'taskcreate') {
    const subj = typeof args?.subject === 'string' ? args.subject : typeof args?.title === 'string' ? args.title : ''
    return { label: 'Task', summary: subj ? `+1 task: ${subj.slice(0, 90)}` : 'Created task', tone: 'accent' }
  }

  if (name === 'taskupdate') {
    const id = typeof args?.taskId === 'string' ? args.taskId : typeof args?.id === 'string' ? args.id : 'task'
    const status = args?.status != null ? normStatus(args.status) : 'updated'
    return {
      label: 'Task',
      summary: `${id} → ${status}`,
      tone: status === 'done' ? 'ok' : status === 'blocked' ? 'bad' : 'accent',
    }
  }

  if (name === 'task_complete') {
    const summary = typeof args?.summary === 'string' ? args.summary.split(/\r?\n/).map(s => s.trim()).find(Boolean) ?? '' : ''
    return {
      label: 'Task complete',
      summary: summary ? (summary.length > 120 ? `${summary.slice(0, 119)}…` : summary) : 'Marked task complete',
      tone: 'ok',
    }
  }

  return null
}
