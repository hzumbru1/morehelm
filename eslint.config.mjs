import reactHooks from 'eslint-plugin-react-hooks'
import tseslint from 'typescript-eslint'

// Only rules that catch bugs the type checker misses. Formatting and style stay out.
// eslint-suppressions.json lists the effects that leave out a dependency on purpose, mostly
// objects tracked by id. Fixing one: `npm run lint -- --prune-suppressions`.
export default tseslint.config(
  { ignores: ['**/dist/**', '**/node_modules/**', 'apps/desktop/**', 'apps/mobile/**'] },
  {
    files: ['apps/server/{src,test}/**/*.ts', 'apps/web/src/**/*.{ts,tsx}', 'packages/shared/src/**/*.ts'],
    plugins: { '@typescript-eslint': tseslint.plugin },
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      '@typescript-eslint/await-thenable': 'error',
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': ['error', { checksVoidReturn: false }],
      '@typescript-eslint/no-for-in-array': 'error',
      'no-async-promise-executor': 'error',
      'no-constant-binary-expression': 'error',
      'no-constant-condition': ['error', { checkLoops: false }],
      'no-dupe-else-if': 'error',
      'no-duplicate-case': 'error',
      'no-fallthrough': 'error',
      'no-loss-of-precision': 'error',
      'no-self-assign': 'error',
      'no-self-compare': 'error',
      'no-unreachable-loop': 'error',
      'no-unsafe-finally': 'error',
      'no-unsafe-optional-chaining': 'error',
      'use-isnan': 'error',
    },
  },
  // An extra `await` in a test costs nothing.
  { files: ['apps/server/test/**/*.ts'], rules: { '@typescript-eslint/await-thenable': 'off' } },
  {
    files: ['apps/web/src/**/*.{ts,tsx}'],
    plugins: { 'react-hooks': reactHooks },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'error',
    },
  },
)
