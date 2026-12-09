import { createApp } from 'vue';
import App from './App.vue';
// The production stylesheet: the harness renders the REAL components, so it
// needs the REAL design tokens (--bg-main, --border-color, …) they depend on.
import '../../../src/web/src/style.css';

createApp(App).mount('#app');
