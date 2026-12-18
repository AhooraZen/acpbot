import { run } from "@grammyjs/runner";
import { AcpClient } from "./acp/client";
import { ALLOWED_UPDATES, createAcpBot } from "./bot";
import { loadConfig } from "./config";
import { BOT_MENU_COMMANDS } from "./handlers/commands";
import { SessionStore } from "./store";
import { isNativeFfiAvailable } from "./utils/native-core";

async function registerBotCommands(bot: ReturnType<typeof createAcpBot>["bot"]): Promise<void> {
	const commands = BOT_MENU_COMMANDS.map((c) => ({ ...c }));
	await bot.api.setMyCommands(commands);
	await bot.api.setMyCommands(commands, { scope: { type: "all_private_chats" } });
}

async function main(): Promise<void> {
	const config = loadConfig();
	const nativeOk = isNativeFfiAvailable();
	if (!nativeOk) {
		console.warn("[acpbot] libbot_core.so not found; falling back to TypeScript formatters");
	}

	const store = new SessionStore(config.dataDir);
	const acp = new AcpClient({
		agyBin: config.agyBin,
		skipPermissions: config.acpSkipPermissions,
		sandbox: config.acpSandbox,
		logFile: config.acpLogFile,
		proxyUrl: config.acpProxyUrl,
	});

	const { bot, mcpBridge, albums } = createAcpBot(config, store, acp);

	await registerBotCommands(bot).catch((err) => {
		console.warn("[acpbot] setMyCommands failed:", err);
	});

	const me = await bot.api.getMe();
	console.log(
		`[acpbot] started @${me.username} | mcp=127.0.0.1:${mcpBridge.port} | native=${nativeOk} | users=${config.allowedUserIds.size} | cwd=${config.defaultCwd}`,
	);

	const runner = run(bot, {
		runner: {
			fetch: {
				allowed_updates: [...ALLOWED_UPDATES],
			},
		},
	});

	let shuttingDown = false;
	const shutdown = async (signal: string) => {
		if (shuttingDown) return;
		shuttingDown = true;
		console.log(`[acpbot] shutting down (${signal})...`);
		albums.clear();
		try {
			if (runner.isRunning()) {
				await runner.stop();
			}
		} catch {}
		mcpBridge.stop();
		await acp.shutdown().catch(() => {});
		store.close();
		process.exit(0);
	};

	process.on("SIGINT", () => void shutdown("SIGINT"));
	process.on("SIGTERM", () => void shutdown("SIGTERM"));

	await runner.task();
}

void main().catch((err) => {
	console.error("[acpbot] fatal:", err);
	process.exit(1);
});
