// @ts-check

import payloadEsLintConfig from '@payloadcms/eslint-config'

export const defaultESLintIgnores = [
    '**/.temp',
    '**/.*', // ignore all dotfiles
    '**/.git',
    '**/.hg',
    '**/.pnp.*',
    '**/.svn',
    '**/playwright.config.ts',
    '**/vitest.config.js',
    '**/vitest.config.ts',
    '**/tsconfig.tsbuildinfo',
    '**/README.md',
    '**/eslint.config.js',
    '**/payload-types.ts',
    '**/dist/',
    '**/.yarn/',
    '**/build/',
    '**/node_modules/',
    '**/temp/',
]

export default [
    // The scripts of the upgrade test run inside a host application that the test installs,
    // against the plugin as a package. They are in no TypeScript project, so the typed
    // rules cannot parse them.
    { ignores: ['upgrade-test/**'] },
    // Build output and the Next.js cache of the dev app are generated code. Linting them
    // makes `pnpm lint` run for many minutes after a build, and they are not source.
    { ignores: ['dist/**', 'dev/.next/**'] },
    ...payloadEsLintConfig.map(config => {
        if (!config.rules) return config
        return {
            ...config,
            rules: Object.entries(config.rules)
                .filter(([key, value]) => !key.startsWith('perfectionist/'))
                .reduce((acc, [key, value]) => ({ ...acc, [key]: value }), {}),
        }
    }),
    {
        rules: {
            'no-restricted-exports': 'off',
            'no-console': 'off',
        },
    },
    {
        languageOptions: {
            parserOptions: {
                sourceType: 'module',
                ecmaVersion: 'latest',
                projectService: {
                    // The test files below are not part of tsconfig.json and are
                    // linted through the default project. There are more of them
                    // than the limit of 50 this was first set to, and ESLint
                    // refuses to lint at all once the limit is passed.
                    maximumDefaultProjectFileMatchCount_THIS_WILL_SLOW_DOWN_LINTING: 100,
                    allowDefaultProject: [
                        '*.js',
                        '*.mjs',
                        '*.spec.ts',
                        '*.d.ts',
                        'vitest.config.ts',
                        'tests/*.ts',
                        'tests/int/*.ts',
                        'test/*.ts',
                        'test/utils/*.ts',
                        'type-tests/*.ts',
                    ],
                },
                // projectService: true,
                tsconfigRootDir: import.meta.dirname,
            },
        },
    },
]
