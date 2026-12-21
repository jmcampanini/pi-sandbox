import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { checkAccess, execute, review, sandbox, type Policy } from "@jmcampanini/pi-sandbox/agent-kit";
import { Type } from "typebox";
import { expect, test } from "vitest";
import { engine, workspace } from "./fixture.ts";

test.skipIf(!engine)("Pi dispatches a reviewed file write through a registered tool", async () => {
	const cwd = workspace();
	const path = join(cwd, "notes", "meetings", "today.txt");
	const policy: Policy = { network: false, unixSockets: false, paths: [{ path: cwd, mode: "write" }] };
	const agentDir = join(cwd, "agent");
	const settingsManager = SettingsManager.inMemory();
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		extensionFactories: [
			(pi) => {
				pi.registerTool({
					name: "save_note",
					label: "Save note",
					description: "Write a note in the workspace.",
					parameters: Type.Object({ content: Type.String() }),
					async execute(_id, { content }, signal) {
						const action = { kind: "write", path, content } as const;
						const check = await checkAccess(policy, action);
						if (check.status !== "within-policy") throw new Error(check.status);
						const record = await review({ action, access: check.access }, [sandbox()], { policy });
						if (record.status !== "approved") throw new Error(record.status);
						const result = await execute(policy, record, { signal });
						if (result.status !== "completed") throw new Error(result.status);
						return {
							content: [{ type: "text", text: "Saved" }],
							details: { mode: result.mode, by: record.by, exitCode: result.exitCode },
						};
					},
				});
			},
		],
	});
	await resourceLoader.reload();
	const faux = fauxProvider({ provider: "faux" });
	const modelRuntime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		modelsStorePath: join(agentDir, "models-cache.json"),
		refreshOnCreate: false,
		allowModelNetwork: false,
	});
	modelRuntime.registerNativeProvider(faux.provider);
	const { session, extensionsResult } = await createAgentSession({
		cwd,
		agentDir,
		settingsManager,
		resourceLoader,
		modelRuntime,
		sessionManager: SessionManager.inMemory(cwd),
		model: faux.getModel(),
		noTools: "builtin",
	});
	try {
		expect(extensionsResult.errors).toEqual([]);
		await session.bindExtensions({});
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("save_note", { content: "meeting at noon" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Done"),
		]);
		await session.prompt("Save a note.");
		const results = session.messages.filter((message) => message.role === "toolResult");
		expect(results).toMatchObject([
			{ toolName: "save_note", isError: false, details: { mode: "sandbox", by: "sandbox", exitCode: 0 } },
		]);
		expect(readFileSync(path, "utf8")).toBe("meeting at noon");
	} finally {
		session.dispose();
	}
});
