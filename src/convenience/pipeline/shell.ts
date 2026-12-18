import {
	type AndOr,
	type Command,
	forEachChild,
	parse,
	type PipelineNode,
	type Redirection,
	type SyntaxNode,
	type Word,
} from "unbash";

/** What the rules can know about a command line without running it. */
export interface CommandLine {
	/**
	 * True when the line is only commands made of literal words, joined by `&&`, `||`, `;`, `|`, or newlines,
	 * with no redirect that touches a file. `commands` is then every command the line runs, in full.
	 */
	plain: boolean;
	/** The leading words with a known value of each command found anywhere in the line, including inside loops and substitutions. */
	commands: string[][];
}

export function readCommandLine(source: string): CommandLine {
	const script = parse(source);
	const commands: string[][] = [];
	let broken = false;

	const visit = (node: SyntaxNode): void => {
		if (node.type === "Script" && (node.errors?.length ?? 0) > 0) broken = true;
		if (node.type === "Command") {
			const words = leadingLiteralWords(node);
			if (words.length > 0) commands.push(words);
		}
		forEachChild(node, visit);
	};
	visit(script);

	const plain = !broken && script.commands.every((statement) => !statement.background && isPlain(statement.command));
	return { plain, commands };
}

function isPlain(node: PipelineNode | AndOr): boolean {
	if (node.type === "AndOr") return node.commands.every(isPlain);
	if (node.type === "Pipeline") {
		return (
			node.prefixes.length === 0 && node.operators.every((operator) => operator === "|") && node.commands.every(isPlain)
		);
	}
	return (
		node.type === "Command" &&
		node.name !== undefined &&
		node.prefix.every((entry) => entry.type !== "Assignment") &&
		node.redirects.every(touchesNoFile) &&
		[node.name, ...node.args].every((word) => word.type === "Word" && isLiteral(word))
	);
}

function leadingLiteralWords(command: Command): string[] {
	const words: string[] = [];
	for (const word of command.name ? [command.name, ...command.args] : []) {
		if (word.type !== "Word" || !isFixed(word)) break;
		words.push(word.value);
	}
	return words;
}

/** A word whose value is known without running anything: no expansion, substitution, glob, or brace. */
function isFixed(word: Word): boolean {
	return (word.parts ?? []).every(
		(part) =>
			part.type === "Literal" ||
			part.type === "SingleQuoted" ||
			part.type === "AnsiCQuoted" ||
			(part.type === "DoubleQuoted" && part.parts.every((child) => child.type === "Literal")),
	);
}

/** A fixed word in the plainest spelling: no leading tilde for bash to expand and no `$'...'` escapes to decode. */
function isLiteral(word: Word): boolean {
	return isFixed(word) && !word.text.startsWith("~") && (word.parts ?? []).every((part) => part.type !== "AnsiCQuoted");
}

/** `2>&1`, `>/dev/null`, and the like. */
function touchesNoFile(redirect: Redirection): boolean {
	if (redirect.type !== "Redirect" || redirect.descriptor?.type === "FileDescriptorVariable") return false;

	const target = redirect.target?.text;
	if (redirect.operator === ">&" || redirect.operator === "<&") return target !== undefined && /^\d+$/.test(target);
	return target === "/dev/null";
}
