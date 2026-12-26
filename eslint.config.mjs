import firebaseRulesPlugin from "@firebase/eslint-plugin-security-rules"

export default [
	{
		ignores: [
			"dist/**/*",
			"dist-ext/**/*",
			"dev-dist/**/*",
			"android-app/**/*",
			"node_modules/**/*",
			"public/**/*",
			"temp/**/*",
		],
	},
	firebaseRulesPlugin.configs["flat/recommended"],
]
