import { isAbsolute, resolve } from "node:path";
import { parseArgs } from "@earendil-works/pi-coding-agent";

/** What a child inherits from the way the parent process was started. */
export interface ParentFlags {
	/** The parent's `-e` entries: file paths made absolute, `builtin:<name>` and other sources kept as given. */
	extensions: string[];
	noExtensions: boolean;
}

const SOURCE_PREFIX = /^[a-z][a-z0-9+.-]*:/i;

/**
 * Children discover extensions for their own directory, which would otherwise ignore what the
 * parent process was started with. Relative paths are resolved against the parent's cwd because
 * the child's loader would resolve them against the child's.
 */
export function parentFlags(argv: readonly string[], parentCwd: string): ParentFlags {
	const args = parseArgs([...argv]);
	const extensions = (args.extensions ?? []).map((entry) =>
		SOURCE_PREFIX.test(entry) || entry.startsWith("~") || isAbsolute(entry) ? entry : resolve(parentCwd, entry),
	);
	return { extensions, noExtensions: args.noExtensions ?? false };
}

/**
 * T3 Code sets this to the path of the bridge extension it injects into the Pi processes that run
 * its threads, and passes the same path with --extension.
 */
const T3_BRIDGE_ENV = "T3_PI_MCP_EXTENSION_PATH";

/**
 * Whether T3 Code launched this process to run one of its threads. The variable alone is not
 * enough: a Pi started from a T3 thread's bash tool inherits it without being run by T3.
 */
export function launchedByT3Code(env: NodeJS.ProcessEnv, flags: ParentFlags): boolean {
	const bridge = env[T3_BRIDGE_ENV];
	if (!bridge) return false;

	return flags.extensions.some((entry) => resolve(entry) === resolve(bridge));
}
