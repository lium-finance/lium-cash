// docs.lium.cash checks, adapted from lium-docs scripts/check.mjs. Run from docs-site/: node scripts/check.mjs
// Per GitBook space: the table of contents and the pages agree, relative links resolve, no em dash or emoji,
// every address is a fact in facts.json, nothing secret is pasted, and buyer pages (cash/) use no instrument words.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, normalize, relative } from 'node:path'

const SPACES = ['cash'].concat(existsSync('notes') ? ['notes'] : [])
const ALLOWED_GLYPHS = '●◐◌✓✕█→←▾▴─·'
const SECRETS = [/alchemy\.com\/v2\/[A-Za-z0-9_-]{8,}/i, /hooks\.slack\.com\/services\//i, /-----BEGIN [A-Z ]*PRIVATE KEY-----/, /\bbc_[A-Za-z0-9]{8,}/]
// buyer pages never use instrument words (lium.cash copy rule, 27 Nov 2026)
const BANNED_BUYER = [/\bnotes?\b/i, /\bloans?\b/i, /\blend(s|ing|er|ers)?\b/i, /\bleverag/i, /\boptions?\b/i, /\bautocall/i, /\bcertificate/i, /\bstrike\b/i, /\bcollateral/i, /\bPlan Notes\b/i]

const facts = JSON.parse(readFileSync('facts.json', 'utf8'))
const m = facts.baseMainnet
const plan = facts.planBook.baseMainnet
const known = new Set([
  ...Object.values(m.addresses),
  ...Object.values(m.stocks).flatMap((s) => [s.token, s.feed]),
  ...(plan ? Object.values(plan.addresses) : []),
].map((a) => a.toLowerCase()))

const walk = (dir) => readdirSync(dir).flatMap((name) => {
  const p = join(dir, name)
  return statSync(p).isDirectory() ? walk(p) : [p]
})
const problems = []
const flag = (file, what) => problems.push(`${file}: ${what}`)
let total = 0

for (const ROOT of SPACES) {
  const pages = walk(ROOT).filter((p) => p.endsWith('.md'))
  total += pages.length
  const summary = readFileSync(join(ROOT, 'SUMMARY.md'), 'utf8')
  const listed = [...summary.matchAll(/\]\(([^)]+\.md)\)/g)].map((x) => normalize(join(ROOT, x[1])))
  for (const p of listed) if (!existsSync(p)) flag(`${ROOT}/SUMMARY.md`, `lists ${relative(ROOT, p)}, which does not exist`)
  for (const p of pages) if (p !== join(ROOT, 'SUMMARY.md') && !listed.includes(p)) flag(p, 'is not listed in SUMMARY.md')
  for (const p of new Set(listed)) if (listed.filter((q) => q === p).length > 1) flag(`${ROOT}/SUMMARY.md`, `lists ${relative(ROOT, p)} twice`)
  for (const page of pages) {
    const text = readFileSync(page, 'utf8')
    for (const x of text.matchAll(/\]\(([^)\s]+)\)/g)) {
      const target = x[1] ?? ''
      if (/^(https?:|mailto:|#)/.test(target)) continue
      const file = normalize(join(dirname(page), target.split('#')[0] ?? ''))
      if (!existsSync(file)) flag(page, `links to ${target}, which does not exist`)
    }
    if (text.includes('—')) flag(page, 'has an em dash')
    const stripped = Array.from(text).filter((ch) => !ALLOWED_GLYPHS.includes(ch)).join('')
    if (/\p{Extended_Pictographic}/u.test(stripped)) flag(page, 'has an emoji')
    for (const x of text.matchAll(/0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g)) if (!known.has(x[0].toLowerCase())) flag(page, `names ${x[0]}, which is not in facts.json`)
    for (const re of SECRETS) if (re.test(text)) flag(page, `matches the secret pattern ${re}`)
    if (ROOT === 'cash') for (const re of BANNED_BUYER) { const hit = text.match(re); if (hit) flag(page, `uses "${hit[0]}", which buyer pages never use`) }
  }
}
if (problems.length > 0) { console.error(problems.join('\n')); process.exit(1) }
console.log(`docs check: ${total} pages in ${SPACES.join(', ')}, no problems`)
