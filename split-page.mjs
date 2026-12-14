// Splits report/…/compare-fsp.html into small files for artifacts.labs.jb.gg, whose put_file answers a file of about
// 150 KB or more with HTTP 500: index.html keeps the head, the header, the table of contents and the tail (tooltip,
// marks, script); each top-level section `<div class="sec" id="X">` of `<main>` becomes `sec-X.js`, which writes it
// with `document.write` in order, so the page renders as the standalone one. `.sec + .sec` becomes `.sec ~ .sec`, as a
// script element now stands between two sections.
//
// Usage: bun split-page.mjs --in report/v3/compare-fsp.html --out report/v3/site [--max-kb 120]
import {mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {parseArgs} from 'node:util'

const {values: opts} = parseArgs({options: {in: {type: 'string'}, out: {type: 'string'}, 'max-kb': {type: 'string', default: '120'}}})
if (!opts.in || !opts.out) throw new Error('usage: bun split-page.mjs --in <page.html> --out <dir>')
const page = readFileSync(opts.in, 'utf8')
const open = page.indexOf('<main>') + '<main>'.length
const close = page.lastIndexOf('</main>')
if (open < 6 || close < open) throw new Error('the page has no <main>')
const main = page.slice(open, close)

// The offsets of the sections at the top level of <main>, found by a depth walk over the tags.
const VOID = new Set(['br', 'img', 'meta', 'link', 'input', 'hr', 'wbr', 'source', 'col'])
const sections = []
let depth = 0
for (const m of main.matchAll(/<(\/?)([a-zA-Z][a-zA-Z0-9-]*)\b[^>]*?(\/?)>/g)) {
  const [tag, closing, name, selfClosing] = m
  if ((!closing && VOID.has(name.toLowerCase())) || selfClosing) continue
  if (closing) {
    depth--
    continue
  }
  if (depth === 0) {
    const id = /^<div class="sec" id="([^"]+)"/.exec(tag)?.[1]
    if (id) sections.push({id, start: m.index})
    else if (sections.length) throw new Error(`a top-level <${name}> after the sections: the split keeps only sections after the first`)
  }
  depth++
}
// A tag that HTML lets go unclosed may leave the walk deeper at the end; every section must still be found at the top.
const written = main.match(/<div class="sec" id="/g)?.length ?? 0
if (!sections.length || sections.length !== written) throw new Error(`${sections.length} top-level sections found, ${written} written`)
sections.forEach((s, i) => (s.end = i + 1 < sections.length ? sections[i + 1].start : main.length))

const maxBytes = Number(opts['max-kb']) * 1024
rmSync(opts.out, {recursive: true, force: true})
mkdirSync(opts.out, {recursive: true})
const files = []
const put = (name, text) => {
  const bytes = Buffer.byteLength(text)
  if (bytes > maxBytes) throw new Error(`${name} is ${bytes} bytes, over --max-kb ${opts['max-kb']}`)
  writeFileSync(join(opts.out, name), text)
  files.push({name, bytes})
}
for (const s of sections) {
  // JSON keeps the text exact; `<\/` keeps a `</script>` inside it from closing the loading script.
  put(`sec-${s.id}.js`, `document.write(${JSON.stringify(main.slice(s.start, s.end)).replaceAll('</', '<\\/')})\n`)
}
const head = page.slice(0, open).replaceAll('.sec + .sec', '.sec ~ .sec')
const scripts = sections.map(s => `<script src="sec-${s.id}.js"></script>\n`).join('')
put('index.html', head + main.slice(0, sections[0].start) + scripts + page.slice(close))
for (const f of files) console.log(`${f.name} ${f.bytes}`)
