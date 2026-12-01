// The colours of the Insights screen (tones.ts): one tone per meaning, the same tone for the same legend label on every
// view, no two tones a view draws closer than TONE_DISTANCE in either theme, and the repository colours apart from
// each other. The distances are computed from the token values in tokens.css, so a token change that brings two
// tones together fails here.
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { NEXT, NEXT_LABELS, NEXT_TONE } from '../../src/panels/insights/afterFailureModel'
import { FIXED_TONE } from '../../src/panels/insights/costModel'
import { OUTCOME_LABELS, OUTCOME_TONES, OUTCOMES } from '../../src/panels/insights/flowsModel'
import { FIXED_KINDS, FIXED_LABELS } from '../../src/panels/insights/insightsModel'
import { OTHER, REPO_COLOURS, REPO_TOKENS, repoColourVar } from '../../src/panels/insights/repoSplit'
import { TONE_DISTANCE, TONES, toneFill, type Tone } from '../../src/panels/insights/tones'
import { SEGMENTS } from '../../src/panels/insights/verifiedModel'
import { FILE_KINDS } from '../../src/panels/insights/workModel'

const SRC = join(__dirname, '../../src')
const INSIGHTS = join(SRC, 'panels/insights')

// ─── Token values and CIE76 colour difference ───────────────────────────────────────────────────────────────────────
const tokens = readFileSync(join(SRC, 'design/tokens.css'), 'utf8')
const block = (selector: string) => {
  const start = tokens.indexOf(`${selector} {`)
  return tokens.slice(start, tokens.indexOf('}', start))
}
const vars = (text: string) => Object.fromEntries([...text.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map(match => [match[1], match[2].trim()]))
const LIGHT = vars(block(':root'))
const THEMES: [string, Record<string, string>][] = [['light', LIGHT], ['dark', { ...LIGHT, ...vars(block(':root[data-theme="dark"]')) }]]

type Rgb = [number, number, number]
const hex = (value: string): Rgb => {
  let digits = value.replace('#', '')
  if (digits.length === 3) digits = [...digits].map(c => c + c).join('')
  return [0, 2, 4].map(i => parseInt(digits.slice(i, i + 2), 16)) as Rgb
}
function resolve(expression: string, values: Record<string, string>): Rgb {
  const text = expression.trim()
  const variable = /^var\((--[\w-]+)\)$/.exec(text)
  if (variable) return resolve(values[variable[1]], values)
  if (text.startsWith('#')) return hex(text)
  const mix = /^color-mix\(in srgb, (.+?) (\d+)%, (.+)\)$/.exec(text)
  if (mix) {
    const a = resolve(mix[1], values), b = resolve(mix[3], values), p = Number(mix[2]) / 100
    return a.map((x, i) => x * p + b[i] * (1 - p)) as Rgb
  }
  throw new Error(`cannot resolve ${text}`)
}
const linear = (c: number) => { const v = c / 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 }
function lab(rgb: Rgb) {
  const [r, g, b] = rgb.map(linear)
  const x = (r * 0.4124 + g * 0.3576 + b * 0.1805) / 0.95047, y = r * 0.2126 + g * 0.7152 + b * 0.0722
  const z = (r * 0.0193 + g * 0.1192 + b * 0.9505) / 1.08883
  const f = (t: number) => t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116
  return [116 * f(y) - 16, 500 * (f(x) - f(y)), 200 * (f(y) - f(z))]
}
const distance = (a: string, b: string, values: Record<string, string>) => {
  const p = lab(resolve(a, values)), q = lab(resolve(b, values))
  return Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2])
}

// ─── The tones each source file can draw ────────────────────────────────────────────────────────────────────────────
const NAMES = Object.keys(TONES) as Tone[]
const files = [...readdirSync(INSIGHTS), ...readdirSync(join(INSIGHTS, 'charts')).map(name => `charts/${name}`)]
  .filter(name => /\.tsx?$/.test(name) && name !== 'tones.ts')
const source = (name: string) => readFileSync(join(INSIGHTS, name), 'utf8')
/** The tone names a file draws: a `tone:` or `tone=` value, a `toneFill(...)` argument, and every value of a tone map. */
function tonesOf(text: string): Set<Tone> {
  const found = new Set<Tone>()
  const name = `(${NAMES.join('|')})`
  for (const pattern of [new RegExp(`tone[:=]\\s*\\{?['"]${name}['"]`, 'g'), new RegExp(`toneFill\\(['"]${name}['"]\\)`, 'g')]) {
    for (const match of text.matchAll(pattern)) found.add(match[1] as Tone)
  }
  for (const map of text.matchAll(/Record<[^>]+,\s*Tone>\s*=\s*\{([^}]*)\}/g)) {
    for (const match of map[1].matchAll(new RegExp(`:\\s*['"]${name}['"]`, 'g'))) found.add(match[1] as Tone)
  }
  return found
}

describe('INS-TONE · one tone per meaning, apart within every view', () => {
  it('gives every tone its own fill and a stated meaning', () => {
    const fills = NAMES.map(name => TONES[name].fill)
    expect(new Set(fills).size).toBe(fills.length)
    for (const name of NAMES) expect(TONES[name].meaning, name).toMatch(/\w{4}/)
    // Every fill is made of tokens only.
    for (const fill of fills) expect(fill.replace(/var\(--[\w-]+\)/g, '').replace(/color-mix\(in srgb, +\d+%, +\)/g, '').trim()).toBe('')
  })

  it('draws no two tones of one view closer than TONE_DISTANCE, in either theme', () => {
    const groups = files.map(name => ({ name, tones: tonesOf(source(name)) })).filter(group => group.tones.size)
    // The test reads the tones: a model that draws tones is found.
    expect(groups.map(group => group.name)).toEqual(expect.arrayContaining(['costModel.ts', 'workModel.ts', 'afterFailureModel.ts', 'verifiedModel.ts']))
    const close: string[] = []
    for (const group of groups) {
      // Every view can also draw the neutral measure and the grey of "nothing".
      const tones = [...new Set([...group.tones, 'measure', 'none'] as Tone[])]
      for (const [theme, values] of THEMES) {
        for (let i = 0; i < tones.length; i++) for (let j = i + 1; j < tones.length; j++) {
          const d = distance(toneFill(tones[i]), toneFill(tones[j]), values)
          if (d < TONE_DISTANCE) close.push(`${group.name} ${theme}: ${tones[i]} / ${tones[j]} ${d.toFixed(1)}`)
        }
      }
    }
    expect(close).toEqual([])
  })

  it('keeps every legend label on one tone across views', () => {
    const pairs: [string, Tone][] = [
      ...FIXED_KINDS.map((kind): [string, Tone] => [FIXED_LABELS[kind], FIXED_TONE[kind]]),
      ...NEXT.map((next): [string, Tone] => [NEXT_LABELS[next], NEXT_TONE[next]]),
      ...OUTCOMES.map((outcome): [string, Tone] => [OUTCOME_LABELS[outcome], OUTCOME_TONES[outcome]]),
      ...FILE_KINDS.map((kind): [string, Tone] => [kind.label, kind.tone]),
      ...SEGMENTS.map((segment): [string, Tone] => [segment.label, segment.tone]),
    ]
    // The legend items written as literals in the views and their models.
    const name = `(${NAMES.join('|')})`
    for (const file of files) {
      const text = source(file)
      for (const match of text.matchAll(new RegExp(`label: '([^']+)', tone: '${name}'`, 'g'))) pairs.push([match[1], match[2] as Tone])
      for (const match of text.matchAll(new RegExp(`tone: '${name}', label: '([^']+)'`, 'g'))) pairs.push([match[2], match[1] as Tone])
    }
    expect(pairs.length).toBeGreaterThan(40)
    const seen = new Map<string, Set<Tone>>()
    for (const [label, tone] of pairs) {
      const key = label.toLowerCase()
      seen.set(key, (seen.get(key) ?? new Set()).add(tone))
    }
    expect([...seen].filter(([, tones]) => tones.size > 1).map(([label, tones]) => `${label}: ${[...tones].join(', ')}`)).toEqual([])
  })

  it('colours no Insights part by a position index', () => {
    const indexed = files.filter(name => /\btone:\s*\d|\btone=\{\d/.test(source(name)))
    expect(indexed).toEqual([])
  })

  it('keeps the repository colours apart from each other and from grey, in both themes', () => {
    const fills = [...REPO_TOKENS.map(token => `color-mix(in srgb, var(${token}) 70%, var(--color-surface))`), repoColourVar(OTHER)]
    expect(REPO_TOKENS.length).toBe(REPO_COLOURS)
    for (const [theme, values] of THEMES) {
      for (let i = 0; i < fills.length; i++) for (let j = i + 1; j < fills.length; j++) {
        expect(distance(fills[i], fills[j], values), `${theme}: ${fills[i]} / ${fills[j]}`).toBeGreaterThanOrEqual(TONE_DISTANCE)
      }
    }
    // The stylesheet's repository classes draw the same tokens in the same order.
    const css = readFileSync(join(INSIGHTS, 'Bars.module.css'), 'utf8')
    expect(REPO_TOKENS.map((_, i) => new RegExp(`\\.r${i}\\b[^}]*var\\(${REPO_TOKENS[i]}\\)`).test(css))).toEqual(REPO_TOKENS.map(() => true))
    expect(css).toMatch(new RegExp(`\\.rOther\\s*\\{[^}]*${repoColourVar(OTHER).replace(/[()]/g, '\\$&')}`))
  })
})
