/** One native Git policy for target inspection, scope and captured-checkout work. */
export const REVIEW_GIT_EXECUTABLE = "/usr/bin/git";
export function reviewGitEnvironment(): NodeJS.ProcessEnv {
	return Object.fromEntries(
		Object.entries(process.env).filter(
			([key]) => !key.toUpperCase().startsWith("GIT_"),
		),
	);
}
export function reviewGitArguments(args: string[]): string[] {
	return [
		"--no-optional-locks",
		"--no-replace-objects",
		"-c",
		"core.fsmonitor=false",
		"-c",
		"core.hooksPath=/dev/null",
		...args,
	];
}
