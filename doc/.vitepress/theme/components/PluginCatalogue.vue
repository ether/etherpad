<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'

// Same data source as the etherpad.org /plugins page.
const SOURCE = 'https://static.etherpad.org/plugins.viewer.json'
const PAGE_SIZE = 30

type Plugin = {
  name: string
  description?: string
  version?: string
  created?: string
  modified?: string
  license?: string | null
  official?: boolean
  downloads?: number
  keywords?: string[]
  compatibility?: 'compatible' | 'warning' | 'failed'
  disables?: string[]
  author?: { name?: string }
}

const plugins = ref<Plugin[]>([])
const status = ref<'loading' | 'ready' | 'error'>('loading')
const search = ref('')
const sortKey = ref<'downloads' | 'updated' | 'newest'>('downloads')
const officialOnly = ref(false)
const shown = ref(PAGE_SIZE)

onMounted(async () => {
  try {
    const res = await fetch(SOURCE)
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const data = (await res.json()) as Record<string, Plugin>
    plugins.value = Object.values(data).filter((p) => p && typeof p.name === 'string')
    status.value = 'ready'
  } catch (err) {
    console.error('Could not load the plugin catalogue', err)
    status.value = 'error'
  }
})

const totalDownloads = computed(() =>
  plugins.value.reduce((sum, p) => sum + (p.downloads || 0), 0))

const byDate = (key: 'modified' | 'created') => (a: Plugin, b: Plugin) => {
  const av = Date.parse(a[key] || '')
  const bv = Date.parse(b[key] || '')
  if (Number.isNaN(av)) return Number.isNaN(bv) ? 0 : 1
  if (Number.isNaN(bv)) return -1
  return bv - av
}

const filtered = computed(() => {
  const term = search.value.trim().toLowerCase()
  const list = plugins.value.filter((p) => {
    if (officialOnly.value && !p.official) return false
    if (!term) return true
    return p.name.toLowerCase().includes(term) ||
      (p.description || '').toLowerCase().includes(term) ||
      (p.keywords || []).some((k) => String(k).toLowerCase().includes(term))
  })
  if (sortKey.value === 'updated') return list.sort(byDate('modified'))
  if (sortKey.value === 'newest') return list.sort(byDate('created'))
  return list.sort((a, b) => (b.downloads || 0) - (a.downloads || 0))
})

const visible = computed(() => filtered.value.slice(0, shown.value))

watch([search, sortKey, officialOnly], () => { shown.value = PAGE_SIZE })

const formatDate = (iso?: string) => {
  if (!iso) return ''
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('en-GB', { year: 'numeric', month: 'short', day: 'numeric' })
}

const compatLabel: Record<string, string> = {
  compatible: 'Works with the latest Etherpad',
  warning: 'Might have problems with the latest Etherpad',
  failed: 'Probably does not work with the latest Etherpad',
}
</script>

<template>
  <div class="ep-plugins">
    <p v-if="status === 'loading'" class="ep-plugins-note">Loading the plugin catalogue…</p>
    <p v-else-if="status === 'error'" class="ep-plugins-note">
      The plugin catalogue could not be loaded. You can still search for
      <a href="https://www.npmjs.com/search?q=keywords%3Aetherpad-plugin" target="_blank" rel="noopener noreferrer">Etherpad plugins on npm</a>.
    </p>
    <template v-else>
      <p class="ep-plugins-stats">
        {{ plugins.length }} plugins, {{ totalDownloads.toLocaleString('en-GB') }} downloads in the last month.
      </p>

      <div class="ep-plugins-controls">
        <input
          v-model="search"
          type="search"
          class="ep-plugins-search"
          placeholder="Search plugins"
          aria-label="Search plugins"
        >
        <label class="ep-plugins-check">
          <input v-model="officialOnly" type="checkbox"> Official plugins only
        </label>
        <label class="ep-plugins-sort">
          Sort by
          <select v-model="sortKey">
            <option value="downloads">Downloads</option>
            <option value="updated">Recently updated</option>
            <option value="newest">Newest</option>
          </select>
        </label>
      </div>

      <p class="ep-plugins-count" aria-live="polite">
        {{ filtered.length }} {{ filtered.length === 1 ? 'plugin' : 'plugins' }}
      </p>

      <article v-for="p in visible" :key="p.name" class="ep-plugin">
        <header class="ep-plugin-head">
          <a
            class="ep-plugin-name"
            :href="'https://www.npmjs.com/package/' + encodeURIComponent(p.name)"
            target="_blank"
            rel="noopener noreferrer"
          >{{ p.name }}</a>
          <span v-if="p.version" class="ep-plugin-version">{{ p.version }}</span>
          <span v-if="p.official" class="ep-badge ep-badge-official">Official</span>
          <span
            v-if="p.compatibility"
            :class="['ep-badge', 'ep-badge-' + p.compatibility]"
            :title="compatLabel[p.compatibility]"
          >{{ p.compatibility === 'compatible' ? 'Compatible' : p.compatibility === 'failed' ? 'Not compatible' : 'Check' }}</span>
        </header>
        <p v-if="p.description" class="ep-plugin-desc">{{ p.description }}</p>
        <p v-if="p.disables && p.disables.length" class="ep-plugin-disables">
          <strong>Disables:</strong> {{ p.disables.map((t) => t.replace(/^@feature:/, '')).join(', ') }}
        </p>
        <p class="ep-plugin-meta">
          <span v-if="p.author && p.author.name">By {{ p.author.name }}</span>
          <span>{{ (p.downloads || 0).toLocaleString('en-GB') }} downloads</span>
          <span v-if="p.modified">Updated {{ formatDate(p.modified) }}</span>
          <span>Licence: {{ p.license || 'not stated' }}</span>
        </p>
        <p v-if="p.keywords && p.keywords.length" class="ep-plugin-keywords">
          <button
            v-for="k in p.keywords"
            :key="k"
            type="button"
            class="ep-chip"
            @click="search = String(k)"
          >{{ k }}</button>
        </p>
      </article>

      <button
        v-if="shown < filtered.length"
        type="button"
        class="ep-plugins-more"
        @click="shown += PAGE_SIZE"
      >Show more</button>
    </template>
  </div>
</template>

<style scoped>
.ep-plugins-note,
.ep-plugins-stats,
.ep-plugins-count {
  color: var(--vp-c-text-2);
}
.ep-plugins-controls {
  display: flex;
  flex-wrap: wrap;
  gap: 12px 20px;
  align-items: center;
  margin: 16px 0;
}
.ep-plugins-search {
  flex: 1 1 100%;
  padding: 10px 12px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 8px;
  background: var(--vp-c-bg-soft);
  color: var(--vp-c-text-1);
  font-size: 16px;
}
.ep-plugins-search:focus {
  border-color: var(--vp-c-brand-1);
  outline: none;
}
.ep-plugins-check,
.ep-plugins-sort {
  display: flex;
  gap: 8px;
  align-items: center;
  font-size: 14px;
}
.ep-plugins-sort select {
  padding: 4px 8px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 6px;
  background: var(--vp-c-bg-soft);
  color: var(--vp-c-text-1);
}
.ep-plugin {
  margin: 12px 0;
  padding: 16px 20px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 12px;
  background: var(--vp-c-bg-soft);
}
.ep-plugin p {
  margin: 8px 0 0;
}
.ep-plugin-head {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: baseline;
}
.ep-plugin-name {
  font-size: 18px;
  font-weight: 600;
  word-break: break-all;
}
.ep-plugin-version,
.ep-plugin-meta {
  font-size: 13px;
  color: var(--vp-c-text-2);
}
.ep-plugin-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 16px;
}
.ep-plugin-disables {
  font-size: 14px;
  padding: 6px 10px;
  border-radius: 6px;
  background: var(--vp-c-warning-soft);
}
.ep-badge {
  font-size: 12px;
  font-weight: 500;
  padding: 0 8px;
  border-radius: 10px;
  line-height: 20px;
}
.ep-badge-official { background: var(--vp-c-brand-soft); color: var(--vp-c-brand-1); }
.ep-badge-compatible { background: var(--vp-c-tip-soft); color: var(--vp-c-tip-1); }
.ep-badge-warning { background: var(--vp-c-warning-soft); color: var(--vp-c-warning-1); }
.ep-badge-failed { background: var(--vp-c-danger-soft); color: var(--vp-c-danger-1); }
.ep-plugin-keywords {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.ep-chip {
  font-size: 12px;
  padding: 2px 10px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 12px;
  color: var(--vp-c-text-2);
}
.ep-chip:hover {
  border-color: var(--vp-c-brand-1);
  color: var(--vp-c-brand-1);
}
.ep-plugins-more {
  margin-top: 12px;
  padding: 8px 20px;
  border: 1px solid var(--vp-c-brand-1);
  border-radius: 20px;
  color: var(--vp-c-brand-1);
  font-weight: 500;
}
</style>
