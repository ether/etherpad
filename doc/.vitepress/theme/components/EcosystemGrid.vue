<script setup lang="ts">
import { withBase } from 'vitepress'

// Official companion apps, clients and tools from the Etherpad Foundation.
// Ported from the ecosystem section of etherpad.org.
const projects = [
  {
    name: 'Plugins',
    url: '/plugins',
    description: 'Community plugins add features, themes and integrations. Browse the catalogue and extend your Etherpad.',
  },
  {
    name: 'Desktop app',
    url: 'https://github.com/ether/etherpad-desktop',
    description: 'Etherpad as an app for Windows, macOS and Linux, with an Android app in beta.',
  },
  {
    name: 'Command-line client',
    url: 'https://github.com/ether/etherpad-cli',
    description: 'Create, read and edit pads from your terminal. Good for scripts and automation.',
  },
  {
    name: 'pad: terminal editor',
    url: 'https://github.com/ether/pad',
    description: 'A nano-style terminal editor. Edit local files, or join a pad and edit with others in real time.',
  },
  {
    name: 'Printing Press',
    url: 'https://printingpress.dev',
    description: 'Tooling for AI agents: a Go CLI, a Claude Code skill and an MCP server, generated from a spec.',
  },
  {
    name: 'Etherpad Scanner',
    url: 'https://scanner.etherpad.org',
    description: 'Checks public Etherpad instances: is it healthy, set up correctly and up to date?',
  },
  {
    name: 'Socket.IO proxy',
    url: 'https://github.com/ether/etherpad-proxy',
    description: "A reference proxy for Etherpad's real-time Socket.IO traffic.",
  },
  {
    name: 'Scale calculator',
    url: 'https://scale.etherpad.org',
    description: 'Estimate the CPU, memory and number of instances you need for a given number of users.',
  },
  {
    name: 'ueberDB',
    url: 'https://github.com/ether/ueberDB',
    description: 'The database layer behind Etherpad: one API over MySQL, PostgreSQL, Redis, MongoDB, SQLite and more.',
  },
  {
    name: 'Home Assistant add-on',
    url: 'https://github.com/ether/home-assistant-addon-etherpad',
    description: 'Run Etherpad on your Home Assistant box in a couple of clicks.',
  },
]

const isInternal = (url: string) => url.startsWith('/')
</script>

<template>
  <div class="ep-eco-grid">
    <a
      v-for="p in projects"
      :key="p.url"
      class="ep-eco-card"
      :href="isInternal(p.url) ? withBase(p.url) : p.url"
      :target="isInternal(p.url) ? undefined : '_blank'"
      :rel="isInternal(p.url) ? undefined : 'noopener noreferrer'"
    >
      <span class="ep-eco-name">{{ p.name }}</span>
      <span class="ep-eco-desc">{{ p.description }}</span>
    </a>
  </div>
</template>

<style scoped>
.ep-eco-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
  gap: 16px;
  margin: 24px 0;
}
.ep-eco-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 20px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 12px;
  background: var(--vp-c-bg-soft);
  text-decoration: none !important;
  transition: border-color 0.2s;
}
.ep-eco-card:hover,
.ep-eco-card:focus-visible {
  border-color: var(--vp-c-brand-1);
}
.ep-eco-name {
  font-weight: 600;
  color: var(--vp-c-text-1);
}
.ep-eco-desc {
  font-size: 14px;
  line-height: 1.5;
  color: var(--vp-c-text-2);
}
</style>
