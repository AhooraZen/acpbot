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

	const noProxyBase = (childEnv.NO_PROXY || childEnv.no_proxy || "")
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
	for (const localHost of ["localhost", "127.0.0.1", "::1"]) {
		if (!noProxyBase.includes(localHost)) {
			noProxyBase.push(localHost);
		}
	}
	const noProxyVal = noProxyBase.join(",");
	childEnv.NO_PROXY = noProxyVal;
	childEnv.no_proxy = noProxyVal;

	return childEnv;
}
