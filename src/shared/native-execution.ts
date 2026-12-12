/** Fixed bootstrap: never substitute a shell when the OS rejects an executable. */
export const NATIVE_EXECVE_BOOTSTRAP =
	"const [file,...args]=process.argv.slice(1);if(typeof process.execve!=='function'){process.stderr.write('Native execution unavailable\\n');process.exit(126);}try{process.execve(file,[file,...args],process.env);}catch{process.stderr.write('Native executable rejected\\n');process.exitCode=126;}";

/** Only for verified host native targets; declared project commands keep their policy. */
export function nativeExecution(
	command: string,
	args: string[],
	platform: NodeJS.Platform = process.platform,
): { command: string; args: string[] } {
	return platform === "win32"
		? { command, args }
		: {
				command: process.execPath,
				args: [
					"--no-warnings",
					"-e",
					NATIVE_EXECVE_BOOTSTRAP,
					"--",
					command,
					...args,
				],
			};
}
