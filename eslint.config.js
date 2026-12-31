import js from '@eslint/js';
import globals from 'globals';

export default [
  { ignores: ['public/feedback/modern-screenshot.mjs', 'public/native-bridge.js'] },
  js.configs.recommended,
  { files: ['src/**/*.js', 'test/**/*.js', 'scripts/**/*.js', 'whatsapp/*.js'], languageOptions: { globals: globals.node } },
  { files: ['public/**/*.js'], languageOptions: { sourceType: 'module', globals: globals.browser } },
  // The feedback relay runs on Cloudflare (Workers runtime: web APIs, no Node).
  { files: ['relay/**/*.js'], languageOptions: { sourceType: 'module', globals: { ...globals.serviceworker, caches: 'readonly' } } },
];
