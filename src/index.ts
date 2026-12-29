import { run } from "@grammyjs/runner";
import { AcpClient } from "./acp/client";
import { warmAgyCaches } from "./acp/usage";
import { ALLOWED_UPDATES, createAcpBot } from "./bot";
import { loadConfig } from "./config";
import { BOT_MENU_COMMANDS, cancelAllAccountInputs, warmAgyAuthCaches } from "./handlers/commands";
import { SessionStore } from "./store";
import { isNativeFfiAvailable } from "./utils/native-core";

const SHUTDOWN_TIMEOUT_MS = 4_000;

async function registerBotCommands(bot: ReturnType<typeof createAcpBot>["bot"]): Promise<void> {
	const commands = BOT_MENU_COMMANDS.map((c) => ({ ...c }));
	await Promise.all([
		bot.api.setMyCommands(commands),
		bot.api.setMyCommands(commands, { scope: { type: "all_private_chats" } }),
	]);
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

	// Cache bot.botInfo via single getMe() so run(bot) skips duplicate init and group middleware has botInfo immediately.
	await bot.init();
	const me = bot.botInfo;

	// Sync Telegram slash command menu asynchronously so polling starts without extra API round-trips.
	void registerBotCommands(bot).catch((err) => {
		console.warn("[acpbot] setMyCommands failed:", err);
	});

	// Pre-warm slow CLI caches (/usage, /env, /account) in background so first tap is instant.
	warmAgyCaches({ agyBin: config.agyBin, proxyUrl: config.acpProxyUrl });
	warmAgyAuthCaches({ agyAuthBin: config.agyAuthBin, agyBin: config.agyBin, proxyUrl: config.acpProxyUrl });

	const runner = run(bot, {
		runner: {
			fetch: {
				allowed_updates: [...ALLOWED_UPDATES],
			},
		},
	});

	console.log(
		`[acpbot] started @${me.username} | mcp=127.0.0.1:${mcpBridge.port} | native=${nativeOk} | users=${config.allowedUserIds.size} | cwd=${config.defaultCwd}`,
	);

	let shuttingDown = false;
	const shutdown = async (signal: string) => {
		if (shuttingDown) {
			process.exit(1);
		}
		shuttingDown = true;
		console.log(`[acpbot] shutting down (${signal})...`);

		albums.clear();
		cancelAllAccountInputs();
		mcpBridge.stop();

		// Stop runner polling and shut down ACP concurrently (avoids deadlock if an in-flight turn awaits ACP).
		const stopRunner = runner.isRunning() ? runner.stop().catch(() => {}) : Promise.resolve();
		const stopAcp = acp.shutdown().catch(() => {});

		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeout = new Promise<void>((resolve) => {
			timer = setTimeout(resolve, SHUTDOWN_TIMEOUT_MS);
			timer.unref();
		});

		try {
			await Promise.race([Promise.allSettled([stopRunner, stopAcp]), timeout]);
		} finally {
			if (timer) clearTimeout(timer);
			try {
				store.close();
			} catch {}
		}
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
