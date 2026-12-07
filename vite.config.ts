import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// Writes the hashed build output into dist/sw.js, and versions its cache by that list.
function precacheAssets(): Plugin {
  return {
    name: 'precache-assets',
    apply: 'build',
    writeBundle({ dir }, bundle) {
      const assets = JSON.stringify(Object.keys(bundle).filter((f) => f.startsWith('assets/')).sort())
      const hash = createHash('sha256').update(assets).digest('hex').slice(0, 8)
      const source = readFileSync(`${dir}/sw.js`, 'utf8')
      const output = source
        .replace('const PRECACHE_ASSETS = [];', `const PRECACHE_ASSETS = ${assets};`)
        .replace(/(const CACHE_NAME = '[^']+)'/, `$1-${hash}'`)
      if (!output.includes(assets) || !output.includes(`-${hash}'`)) this.error('sw.js precache placeholders not found')
      writeFileSync(`${dir}/sw.js`, output)
    },
  }
}

export default defineConfig({
  plugins: [react(), tailwindcss(), precacheAssets()],
  base: '/pepdose/',
  // Stamped into Settings so "is my phone on the new build?" is answerable.
  define: { __BUILD_TIME__: JSON.stringify(new Date().toISOString().slice(0, 16).replace('T', ' ')) },
  build: {
    rollupOptions: {
      output: {
        // node_modules deps go in their own vendor chunks, and the big static
        // peptide datasets (imported eagerly via utils/notifications.ts) get
        // pulled out of the entry chunk instead of bloating it — see
        // https://github.com/vperrod/pepdose (573 kB main / 311 kB chart chunk).
        manualChunks(id) {
          if (id.includes('/src/data/peptides.ts') || id.includes('/src/data/experienceTimelines.ts')) {
            return 'peptide-data';
          }
          if (id.includes('node_modules')) {
            if (id.includes('recharts') || id.includes('d3-')) return 'vendor-charts';
            if (id.includes('@supabase')) return 'vendor-supabase';
            if (id.includes('react-router')) return 'vendor-router';
            if (id.includes('/react/') || id.includes('/react-dom/')) return 'vendor-react';
            return 'vendor';
          }
        },
      },
    },
  },
  // ponytail: vitest 3.2's bundled vite@7 types don't match top-level vite@8; runtime works fine.
  // @ts-expect-error -- 'test' isn't in vite@8's UserConfig, only vitest's augmented one.
  test: { environment: 'node' },
})
