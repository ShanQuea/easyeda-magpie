import antfu from '@antfu/eslint-config';

export default antfu({
	stylistic: {
		indent: 'tab',
		quotes: 'single',
		semi: true,
	},

	typescript: true,

	ignores: ['**/dist/', 'coverage/', 'fixtures/', 'docs/rules.md', '**/*.snap.*'],

	rules: {
		'no-console': ['warn', { allow: ['log', 'warn', 'error'] }],
	},
}, {
	files: ['tools/**/*.ts'],
	rules: {
		'antfu/no-top-level-await': 'off',
	},
});
