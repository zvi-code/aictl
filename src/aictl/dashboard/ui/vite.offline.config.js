import { defineConfig } from 'vite'
import solid from 'vite-plugin-solid'
import { dockviewStyles, dockviewTheme } from './vite.config.js'

// The page an offline copy of a session is made from (src/offline): the whole app in one file, every script, style
// and font inline, so the saved file opens from disk with no server and no network. The normal build is unchanged;
// this one runs after it and adds dist/offline.html beside dist/index.html.

/** Script text that ends neither the inline script nor starts an HTML comment inside it. */
export const inlineScript = code => code.replaceAll('</script', '<\\/script').replaceAll('<!--', '\\x3C!--')

export function singleFile(page = 'offline.html') {
  return {
    name: 'offline-single-file',
    apply: 'build',
    enforce: 'post',
    generateBundle: {
      order: 'post',
      handler(_options, bundle) {
        const html = bundle[page]
        if (!html || html.type !== 'asset') throw new Error(`${page} is not in the bundle`)
        const scripts = [], styles = []
        // Replacements are functions: a `$` in the bundled code is not a replacement pattern.
        let text = String(html.source)
          .replace(/[ \t]*<script type="module" crossorigin src="\/([^"]+)"><\/script>\n?/g, (_, file) => { scripts.push(file); return '' })
          .replace(/[ \t]*<link rel="stylesheet" crossorigin href="\/([^"]+)">\n?/g, (_, file) => { styles.push(file); return '' })
          .replace(/[ \t]*<link rel="modulepreload"[^>]*>\n?/g, '')
        const take = file => {
          const entry = bundle[file]
          if (!entry) throw new Error(`${file} is not in the bundle`)
          delete bundle[file]
          return entry.type === 'chunk' ? entry.code : String(entry.source)
        }
        const css = styles.map(take).join('\n')
        const js = scripts.map(take).join('\n')
        const head = text.indexOf('</head>'), body = text.lastIndexOf('</body>')
        if (head < 0 || body < 0 || !js) throw new Error(`${page} has no head, body or script to inline`)
        text = text.slice(0, body) + `<script type="module">${inlineScript(js)}</script>\n` + text.slice(body)
        text = text.slice(0, head) + `<style>${css.replaceAll('</style', '<\\/style')}</style>\n` + text.slice(head)
        const left = Object.keys(bundle).filter(name => name !== page)
        if (left.length) throw new Error(`The offline page must be one file; the build also wrote ${left.join(', ')}`)
        html.source = text
      },
    },
  }
}

export default defineConfig({
  plugins: [dockviewStyles(), solid({ include: /\.tsx$/ }), singleFile()],
  css: { postcss: { plugins: [dockviewTheme] } },
  root: '.',
  build: {
    outDir: '../dist',
    emptyOutDir: false,
    // Fonts and every other asset go into the page as data URLs.
    assetsInlineLimit: () => true,
    cssCodeSplit: false,
    modulePreload: false,
    copyPublicDir: false,
    rolldownOptions: {
      input: 'offline.html',
      output: { codeSplitting: false },
    },
  },
})
