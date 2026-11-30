'use strict';

// This is a workaround for https://github.com/eslint/eslint/issues/3458
require('eslint-config-etherpad/patch/modern-module-resolution');

// The recommended rule sets of the Interlace security plugins. Rules that do not fit this code
// today are turned off in the override below, each with its reason.
const recommended = (name) => require(`eslint-plugin-${name}`).configs.recommended.rules;

module.exports = {
  ignorePatterns: [
    '/static/js/vendors/browser.js',
    '/static/js/vendors/farbtastic.js',
    '/static/js/vendors/gritter.js',
    '/static/js/vendors/html10n.js',
    '/static/js/vendors/jquery.js',
    '/static/js/vendors/jquery.ts',
    '/static/js/vendors/nice-select.js',
    // Minified third-party bundle; the security rules overflow the stack on it.
    '/static/vendor/',
    '/tests/frontend/lib/',
  ],
  overrides: [
    {
      files: [
        '**/*',
      ],
      excludedFiles: [
        '**/.eslintrc.*',
      ],
      plugins: ['node-security', 'express-security', 'secure-coding'],
      rules: {
        ...recommended('node-security'),
        ...recommended('express-security'),
        ...recommended('secure-coding'),
        // node-security
        'node-security/no-arbitrary-file-access': 'off', // admin routes read paths from the settings file
        'node-security/no-toctou-vulnerability': 'off', // check-then-use on files the server itself owns
        'node-security/detect-eval-with-expression': 'off', // a Playwright test evaluates a fixed string
        // express-security
        'express-security/require-express-body-parser-limits': 'off', // limits are set where the parsers are mounted
        'express-security/no-host-header-in-links': 'off', // links use the configured base URL, Host only as fallback
        'express-security/no-permissive-trust-proxy': 'off', // trustProxy is an opt-in setting for reverse proxies
        'express-security/no-exposed-debug-endpoints': 'off', // matches /stats and update-status routes, which are gated
        'express-security/no-insecure-cookie-options': 'off', // cookie flags follow the request's secure state
        // secure-coding
        'secure-coding/no-unlimited-resource-allocation': 'off', // the admin read is bounded by the settings file
        'secure-coding/no-log-injection': 'off', // logged values are escaped by the logger
        'secure-coding/no-redos-vulnerable-regex': 'off', // the regex runs on sanitiser input of bounded size
        'secure-coding/no-sensitive-data-exposure': 'off', // test fixtures contain token-like strings on purpose
      },
    },
    {
      files: [
        '**/.eslintrc.*',
      ],
      extends: 'etherpad/node',
    },
    {
      files: [
        '**/*',
      ],
      excludedFiles: [
        '**/.eslintrc.*',
        'tests/frontend/**/*',
      ],
      extends: 'etherpad/node',
    },
    {
      files: [
        'static/**/*',
        'tests/frontend/helper.js',
        'tests/frontend/helper/**/*',
      ],
      excludedFiles: [
        '**/.eslintrc.*',
      ],
      extends: 'etherpad/browser',
      env: {
        'shared-node-browser': true,
      },
      overrides: [
        {
          files: [
            'tests/frontend/helper/**/*',
          ],
          globals: {
            helper: 'readonly',
          },
        },
      ],
    },
    {
      files: [
        'tests/**/*',
      ],
      excludedFiles: [
        '**/.eslintrc.*',
        'tests/frontend/cypress/**/*',
        'tests/frontend/helper.js',
        'tests/frontend/helper/**/*',
        'tests/frontend/travis/**/*',
        'tests/ratelimit/**/*',
      ],
      extends: 'etherpad/tests',
      rules: {
        'mocha/no-exports': 'off',
        'mocha/no-top-level-hooks': 'off',
      },
    },
    {
      files: [
        'tests/backend/**/*',
      ],
      excludedFiles: [
        '**/.eslintrc.*',
      ],
      extends: 'etherpad/tests/backend',
      overrides: [
        {
          files: [
            'tests/backend/**/*',
          ],
          excludedFiles: [
            'tests/backend/specs/**/*',
          ],
          rules: {
            'mocha/no-exports': 'off',
            'mocha/no-top-level-hooks': 'off',
          },
        },
      ],
    },
    {
      files: [
        'tests/frontend/**/*',
      ],
      excludedFiles: [
        '**/.eslintrc.*',
        'tests/frontend/cypress/**/*',
        'tests/frontend/helper.js',
        'tests/frontend/helper/**/*',
        'tests/frontend/travis/**/*',
      ],
      extends: 'etherpad/tests/frontend',
      overrides: [
        {
          files: [
            'tests/frontend/**/*',
          ],
          excludedFiles: [
            'tests/frontend/specs/**/*',
          ],
          rules: {
            'mocha/no-exports': 'off',
            'mocha/no-top-level-hooks': 'off',
          },
        },
      ],
    },
    {
      files: [
        'tests/frontend/cypress/**/*',
      ],
      extends: 'etherpad/tests/cypress',
    },
    {
      files: [
        'tests/frontend/travis/**/*',
      ],
      extends: 'etherpad/node',
    },
  ],
  root: true,
};
