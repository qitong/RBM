import { copyFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import { defineConfig, type Plugin } from 'vitest/config'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

function normalizeBasePath(raw?: string): string {
  const trimmed = (raw ?? '').trim()
  if (!trimmed) return '/RBM/'
  const withLeading = trimmed.startsWith('/') ? trimmed : `/${trimmed}`
  return withLeading.endsWith('/') ? withLeading : `${withLeading}/`
}

function isStaticFallbackBuild(): boolean {
  const raw = (process.env.VITE_RBQM_STATIC_FALLBACK ?? '').trim().toLowerCase()
  return raw === '1' || raw === 'true'
}

function githubPagesSpaFallbackPlugin(): Plugin {
  let outDir = 'dist'
  return {
    name: 'github-pages-spa-fallback',
    apply: 'build',
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir)
    },
    transformIndexHtml(html) {
      if (!isStaticFallbackBuild()) return html
      return html.replace(
        '</head>',
        '    <meta name="rbqm-static-fallback" content="1" />\n  </head>',
      )
    },
    closeBundle() {
      const indexPath = path.join(outDir, 'index.html')
      const fallbackPath = path.join(outDir, '404.html')
      if (existsSync(indexPath)) {
        copyFileSync(indexPath, fallbackPath)
      }
    },
  }
}

// https://vite.dev/config/
// dev 用根路径；build 产物部署到 GitHub Pages 的 /RBM/ 子目录
export default defineConfig(({ command }) => ({
  base: command === 'build' ? normalizeBasePath(process.env.VITE_BASE_PATH) : '/',
  plugins: [react(), tailwindcss(), githubPagesSpaFallbackPlugin()],
  server: {
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8000',
        changeOrigin: true,
        bypass: (req) => {
          if (req.url && req.url.endsWith('.json')) {
            return req.url;
          }
        }
      }
    }
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test/setup.ts'],
    exclude: ['**/node_modules/**', '**/dist/**', 'blackbox/**'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.{ts,tsx}'],
      exclude: ['src/main.tsx', 'src/**/*.d.ts'],
    },
  },
}))
