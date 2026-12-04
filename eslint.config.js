// https://docs.expo.dev/guides/using-eslint/
const { defineConfig } = require('eslint/config');
const expoConfig = require('eslint-config-expo/flat');

module.exports = defineConfig([
  expoConfig,
  {
    ignores: [
      'dist/*',
      // Generated / native / non-app code
      '.expo/**',
      'android/**',
      'ios/**',
      'functions/**',
      // Usage examples that call hooks outside components on purpose
      '**/__examples__/**',
    ],
  },
]);
