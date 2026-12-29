import js from '@eslint/js';
import globals from 'globals';
import reactHooks from 'eslint-plugin-react-hooks';
import reactRefresh from 'eslint-plugin-react-refresh';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist', 'src/graphql/generated'] },
  {
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      ecmaVersion: 2020,
      globals: globals.browser,
    },
    plugins: {
      'react-hooks': reactHooks,
      'react-refresh': reactRefresh,
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      'react-refresh/only-export-components': ['warn', { allowConstantExport: true }],
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },
  {
    // Visual consistency (docs/design/2026-12-03-thread-wizard-redesign.md). A warning
    // while older screens still break it; an error once they are gone.
    files: ['src/pages/**/*.tsx'],
    ignores: ['**/__tests__/**'],
    rules: {
      'no-restricted-syntax': [
        'warn',
        {
          selector: 'JSXOpeningElement[name.name=/^(button|input|select)$/]',
          message: 'Use the shared Button, Input, Select or Checkbox from @/components/ui.',
        },
        {
          selector:
            "JSXAttribute[name.name='className'] Literal[value=/\\b(text|bg|border|ring)-(gray|slate|zinc|blue|amber|green|red|orange|purple|emerald|yellow|sky|indigo)-[0-9]{2,3}\\b/]",
          message:
            'Use a theme token (foreground, muted-foreground, info, warning, success, destructive, suggested) instead of a fixed colour.',
        },
        {
          selector:
            "JSXAttribute[name.name='className'] Literal[value=/\\btext-(gray|slate)-(300|400)\\b|text-\\[1[01]px\\]/]",
          message:
            'Too faint or too small to read: use text-muted-foreground and at least text-xs.',
        },
      ],
    },
  },
);
