import reactHooks from 'eslint-plugin-react-hooks';
import { defineRepoLintConfig } from '@rexezuge/tooling/eslint';

/**
 * The family's converged lint configuration.
 *
 * The layer table, including the `apps/api` boundary (no `provider-clients`, no DAO
 * except as a type), is `.rexezuge.jsonc`'s `layers`, which the kit reads. What is
 * left is what is genuinely this repository's.
 */
export default [
  ...defineRepoLintConfig({
    tsconfigRootDir: import.meta.dirname,
  }),

  /**
   * The kit deliberately leaves `react-hooks` to the consumer: it is the one plugin
   * whose rules are about a framework, and shipping a preset for it would add a peer
   * dependency every non-React repo would have to satisfy.
   */
  {
    files: ['apps/web/**/*.{ts,tsx}'],
    plugins: { 'react-hooks': reactHooks },
    rules: reactHooks.configs['recommended-latest'].rules,
  },
];
