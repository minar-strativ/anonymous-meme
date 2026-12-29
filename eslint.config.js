// Lint rules: the ESLint recommended set, with browser globals for public/ and Node globals elsewhere.
const js = require('@eslint/js');
const globals = require('globals');

module.exports = [
  js.configs.recommended,
  {
    files: ['**/*.js'],
    languageOptions: { ecmaVersion: 2024, sourceType: 'commonjs', globals: globals.node },
  },
  {
    files: ['public/**/*.js'],
    languageOptions: { sourceType: 'script', globals: globals.browser },
  },
  {
    // The smoke test runs in Node, but some code is passed into the browser with page.evaluate.
    files: ['e2e.js'],
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
  },
];
