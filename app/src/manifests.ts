import type { ClusterApplyResource } from "@ngrok/webernetes";

export function webDeployment(image = "web:1.27", replicas = 3) {
	return {
		apiVersion: "apps/v1",
		kind: "Deployment",
		metadata: { name: "web", namespace: "default", labels: { app: "web" } },
		spec: {
			replicas,
			selector: { matchLabels: { app: "web" } },
			strategy: {
				type: "RollingUpdate",
				rollingUpdate: { maxSurge: 1, maxUnavailable: 1 },
			},
			template: {
				metadata: { labels: { app: "web" } },
				spec: {
					containers: [
						{
							name: "web",
							image,
							ports: [{ containerPort: 8080 }],
							readinessProbe: {
								httpGet: { path: "/healthz", port: 8080 },
								initialDelaySeconds: 2,
								periodSeconds: 2,
							},
							// liveness is a different question: not "send me traffic?" but
							// "should the kubelet restart me?" — answered by a file the
							// process writes at start (see images.ts)
							livenessProbe: {
								exec: { command: ["cat", "/tmp/healthy"] },
								initialDelaySeconds: 3,
								periodSeconds: 2,
								failureThreshold: 2,
							},
						},
					],
				},
			},
		},
	} as const satisfies ClusterApplyResource;
}

/** The port the proxy sidecar listens on, in front of the app's 8080. */
export const PROXY_PORT = 15001;
/** The sidecar's image, in the registry beside the app's. */
export const PROXY_IMAGE = "proxy:1.0";

/**
 * The web Deployment with a classic sidecar: a second container in the same
 * pod, a proxy that takes the Service's traffic on 15001 and hands it to the
 * app over localhost:8080. It can, because every container in a pod joins the
 * pause container's network namespace: one IP, one localhost.
 *
 * "proxy" sorts before "web", and the kubelet lists containerStatuses by name,
 * so its status comes first: nothing may read the app's status as `[0]`.
 */
export function webSidecarDeployment(image = "web:1.27", replicas = 3) {
	const dep = webDeployment(image, replicas);
	const [web] = dep.spec.template.spec.containers;
	return {
		...dep,
		spec: {
			...dep.spec,
			template: {
				...dep.spec.template,
				spec: {
					containers: [
						web,
						{
							name: "proxy",
							image: PROXY_IMAGE,
							ports: [{ containerPort: PROXY_PORT }],
							// the proxy's own health, answered without asking the app:
							// the app has its own readiness probe for that
							readinessProbe: {
								httpGet: { path: "/ready", port: PROXY_PORT },
								initialDelaySeconds: 1,
								periodSeconds: 2,
							},
							livenessProbe: {
								exec: { command: ["cat", "/tmp/healthy"] },
								initialDelaySeconds: 3,
								periodSeconds: 2,
								failureThreshold: 2,
							},
						},
					],
				},
			},
		},
	} as const satisfies ClusterApplyResource;
}

export const webService = {
	apiVersion: "v1",
	kind: "Service",
	metadata: { name: "web-svc", namespace: "default" },
	spec: {
		type: "NodePort",
		selector: { app: "web" },
		ports: [{ port: 80, targetPort: 8080, nodePort: 31000, protocol: "TCP" }],
	},
} as const satisfies ClusterApplyResource;

/** web-svc sending its traffic to the proxy sidecar instead of straight to the app. */
export const webSidecarService = {
	...webService,
	spec: {
		...webService.spec,
		ports: [{ ...webService.spec.ports[0], targetPort: PROXY_PORT }],
	},
} as const satisfies ClusterApplyResource;

export function apiDeployment(replicas = 2) {
	return {
		apiVersion: "apps/v1",
		kind: "Deployment",
		metadata: { name: "api", namespace: "default", labels: { app: "api" } },
		spec: {
			replicas,
			selector: { matchLabels: { app: "api" } },
			strategy: {
				type: "RollingUpdate",
				rollingUpdate: { maxSurge: 1, maxUnavailable: 1 },
			},
			template: {
				metadata: { labels: { app: "api" } },
				spec: {
					containers: [
						{
							name: "api",
							image: "go-api:2.4",
							ports: [{ containerPort: 8080 }],
							readinessProbe: {
								httpGet: { path: "/healthz", port: 8080 },
								initialDelaySeconds: 2,
								periodSeconds: 2,
							},
							// liveness is a different question: not "send me traffic?" but
							// "should the kubelet restart me?" — answered by a file the
							// process writes at start (see images.ts)
							livenessProbe: {
								exec: { command: ["cat", "/tmp/healthy"] },
								initialDelaySeconds: 3,
								periodSeconds: 2,
								failureThreshold: 2,
							},
						},
					],
				},
			},
		},
	} as const satisfies ClusterApplyResource;
}

export const apiService = {
	apiVersion: "v1",
	kind: "Service",
	metadata: { name: "api-svc", namespace: "default" },
	spec: {
		type: "ClusterIP",
		selector: { app: "api" },
		ports: [{ port: 8080, targetPort: 8080, protocol: "TCP" }],
	},
} as const satisfies ClusterApplyResource;

export interface Preset {
	id: string;
	label: string;
	lcd: string;
	resources: () => ClusterApplyResource[];
	/** [kind, name] pairs removed by `delete -f` */
	owns: Array<["Deployment" | "Service", string]>;
}

export const presets: Preset[] = [
	// one object each, for putting an app together by hand
	{
		id: "web-deploy",
		label: "web-deploy",
		lcd: "web-deployment.yaml · 1 resource",
		resources: () => [webDeployment()],
		owns: [["Deployment", "web"]],
	},
	{
		id: "web-svc",
		label: "web-svc",
		lcd: "web-service.yaml · 1 resource",
		resources: () => [webService],
		owns: [["Service", "web-svc"]],
	},
	{
		id: "p1",
		label: "p1",
		lcd: "web.yaml · 2 resources",
		resources: () => [webDeployment(), webService],
		owns: [
			["Deployment", "web"],
			["Service", "web-svc"],
		],
	},
	{
		id: "p2",
		label: "p2",
		lcd: "api.yaml · 2 resources",
		resources: () => [apiDeployment(), apiService],
		owns: [
			["Deployment", "api"],
			["Service", "api-svc"],
		],
	},
	{
		id: "p3",
		label: "p3",
		lcd: "stack.yaml · 4 resources",
		resources: () => [webDeployment(), webService, apiDeployment(), apiService],
		owns: [
			["Deployment", "web"],
			["Service", "web-svc"],
			["Deployment", "api"],
			["Service", "api-svc"],
		],
	},
	// web again, with a proxy sidecar in each pod; applied over web.yaml it rolls the pods
	{
		id: "p4",
		label: "p4",
		lcd: "web-sidecar.yaml · 2 resources",
		resources: () => [webSidecarDeployment(), webSidecarService],
		owns: [
			["Deployment", "web"],
			["Service", "web-svc"],
		],
	},
];
