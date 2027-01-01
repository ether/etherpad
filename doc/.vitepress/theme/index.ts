import { h } from 'vue'
import type { Theme } from 'vitepress'
import DefaultTheme from 'vitepress/theme'
import './styles/vars.css'
import SvgImage from './components/SvgImage.vue'
import EcosystemGrid from './components/EcosystemGrid.vue'
import PluginCatalogue from './components/PluginCatalogue.vue'

export default {
    extends: DefaultTheme,
    enhanceApp({ app }) {
        app.component('SvgImage', SvgImage)
        app.component('EcosystemGrid', EcosystemGrid)
        app.component('PluginCatalogue', PluginCatalogue)
    },
} satisfies Theme
