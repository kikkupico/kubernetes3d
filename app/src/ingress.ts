import type { V1Ingress, V1IngressBackend } from "@ngrok/webernetes";

/** The backend an Ingress rule picked for a request, and the Ingress it came from. */
export interface IngressMatch {
	ingress: V1Ingress;
	backend: V1IngressBackend;
	/** The rule that matched, as host + path; undefined for a default backend. */
	rule?: string;
}

/** How well a rule's host fits: exact beats a wildcard, a wildcard beats a rule with no host. 0 is no match. */
function hostRank(rule: string | undefined, host: string): number {
	if (!rule) return 1;
	if (rule.toLowerCase() === host) return 3;
	// *.example.com stands for exactly one label
	if (rule.startsWith("*.")) return host.slice(host.indexOf(".")) === rule.slice(1).toLowerCase() && host.indexOf(".") > 0 ? 2 : 0;
	return 0;
}

/** Prefix goes by whole path elements: /api matches /api and /api/v1, not /apiary. */
function pathMatches(type: string, rule: string, path: string): boolean {
	if (type === "Exact") return path === rule;
	const prefix = rule.replace(/\/$/, "");
	return path === prefix || path.startsWith(`${prefix}/`);
}

/**
 * Which backend answers for a host and path, as the Ingress API says: the
 * most exact host first, then within it the longest path, Exact before
 * Prefix. With no rule for it, a defaultBackend if there is one.
 */
export function matchIngress(ingresses: readonly V1Ingress[], hostHeader: string, path: string): IngressMatch | undefined {
	const host = hostHeader.replace(/:\d+$/, "").toLowerCase();
	const hosts = ingresses.flatMap((ingress) =>
		(ingress.spec?.rules ?? []).map((rule) => ({ ingress, rule, rank: hostRank(rule.host, host) })).filter((r) => r.rank > 0),
	);
	const best = Math.max(0, ...hosts.map((r) => r.rank));
	const [hit] = hosts
		.filter((r) => r.rank === best)
		.flatMap(({ ingress, rule }) => (rule.http?.paths ?? []).map((p) => ({ ingress, rule, p, at: p.path || "/" })))
		.filter(({ p, at }) => pathMatches(p.pathType, at, path))
		.sort((a, b) => b.at.length - a.at.length || Number(b.p.pathType === "Exact") - Number(a.p.pathType === "Exact"));
	if (hit) return { ingress: hit.ingress, backend: hit.p.backend, rule: `${hit.rule.host ?? "*"}${hit.at}` };
	const fallback = ingresses.find((i) => i.spec?.defaultBackend);
	return fallback ? { ingress: fallback, backend: fallback.spec!.defaultBackend! } : undefined;
}

/** The HOSTS column of kubectl get ingress. */
export function hostsOf(ingress: V1Ingress): string {
	return [...new Set((ingress.spec?.rules ?? []).map((r) => r.host || "*"))].join(",") || "*";
}

/** The ADDRESS column: where its controller says it can be reached. Empty until a controller has taken it on. */
export function addressOf(ingress: V1Ingress | undefined): string {
	return (ingress?.status?.loadBalancer?.ingress ?? []).map((a) => a.ip ?? a.hostname ?? "").filter(Boolean).join(",");
}
