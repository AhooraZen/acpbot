const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "::1"] as const;
const DEFAULT_LOOPBACK_NO_PROXY = "localhost,127.0.0.1,::1";

/**
 * Build subprocess environment for `agy` CLI & ACP invocations.
 * Sets SSH_CONNECTION on headless/systemd hosts so agy uses file-backed OAuth storage,
 * and propagates proxy variables while keeping loopback MCP traffic unproxied.
 */
export function buildAgyChildEnv(
	proxyUrl?: string,
	baseEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string | undefined> {
	const childEnv: Record<string, string | undefined> = { ...baseEnv };

	if (!childEnv.SSH_CONNECTION && !childEnv.SSH_CLIENT && !childEnv.SSH_TTY) {
		childEnv.SSH_CONNECTION = "127.0.0.1 0 127.0.0.1 22";
	}

	const effectiveProxy = proxyUrl || childEnv.ALL_PROXY || childEnv.all_proxy;
	if (effectiveProxy) {
		childEnv.ALL_PROXY = effectiveProxy;
		childEnv.all_proxy = effectiveProxy;
		childEnv.HTTP_PROXY = effectiveProxy;
		childEnv.http_proxy = effectiveProxy;
		childEnv.HTTPS_PROXY = effectiveProxy;
		childEnv.https_proxy = effectiveProxy;
	}

	const existingNoProxy = childEnv.NO_PROXY || childEnv.no_proxy;
	let noProxyVal: string;
	if (!existingNoProxy) {
		noProxyVal = DEFAULT_LOOPBACK_NO_PROXY;
	} else {
		const parts = existingNoProxy.split(",");
		const noProxyBase: string[] = [];
		for (let i = 0; i < parts.length; i++) {
			const trimmed = parts[i]?.trim();
			if (trimmed) noProxyBase.push(trimmed);
		}
		for (const localHost of LOOPBACK_HOSTS) {
			if (!noProxyBase.includes(localHost)) {
				noProxyBase.push(localHost);
			}
		}
		noProxyVal = noProxyBase.join(",");
	}
	childEnv.NO_PROXY = noProxyVal;
	childEnv.no_proxy = noProxyVal;

	return childEnv;
}
