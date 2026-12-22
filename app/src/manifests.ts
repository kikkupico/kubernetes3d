import type { ClusterApplyResource } from "@ngrok/webernetes";
import { INGRESS_CONTROLLER } from "./images";

/**
 * What a server does when its pod is deleted: go on serving for a second
 * before SIGTERM. The pod leaves the EndpointSlice and is told to stop at the
 * same moment, and kube-proxy needs a little time to change its rules, so
 * without this a request still sent to the pod would be refused.
 */
const DRAIN = { preStop: { sleep: { seconds: 1 } } };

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
							lifecycle: DRAIN,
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
/** The ingress controller's image. */
export const INGRESS_IMAGE = "ingress-controller:1.0";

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
							lifecycle: DRAIN,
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
							lifecycle: DRAIN,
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

/**
 * A class of network disk. The driver stands for a cloud's or a storage
 * array's: the disk is made outside the cluster and attached to a node.
 * WaitForFirstConsumer makes it only once a pod that uses it has a node.
 */
export const diskClass = {
	apiVersion: "storage.k8s.io/v1",
	kind: "StorageClass",
	metadata: { name: "network-disk" },
	provisioner: "csi.example.com",
	volumeBindingMode: "WaitForFirstConsumer",
	reclaimPolicy: "Delete",
} as const satisfies ClusterApplyResource;

/** A claim on its own, for the pod below: 1Gi of the class above, for one node at a time. */
export const notesClaim = {
	apiVersion: "v1",
	kind: "PersistentVolumeClaim",
	metadata: { name: "notes-disk", namespace: "default" },
	spec: {
		storageClassName: "network-disk",
		accessModes: ["ReadWriteOnce"],
		resources: { requests: { storage: "1Gi" } },
	},
} as const satisfies ClusterApplyResource;

/** One pod that uses the claim, with no controller behind it: deleted, it stays deleted until it is applied again. */
export const notesPod = {
	apiVersion: "v1",
	kind: "Pod",
	metadata: { name: "notes", namespace: "default", labels: { app: "notes" } },
	spec: {
		containers: [
			{
				name: "notes",
				image: "db:1.0",
				volumeMounts: [{ name: "data", mountPath: "/data" }],
				readinessProbe: {
					httpGet: { path: "/healthz", port: 5432 },
					initialDelaySeconds: 1,
					periodSeconds: 2,
				},
			},
		],
		volumes: [{ name: "data", persistentVolumeClaim: { claimName: "notes-disk" } }],
	},
} satisfies ClusterApplyResource;

/** The same pod with a Deployment behind it, so it is replaced when its node dies. Recreate, since two pods can't share the disk. */
export const notesDeployment = {
	apiVersion: "apps/v1",
	kind: "Deployment",
	metadata: { name: "notes", namespace: "default" },
	spec: {
		replicas: 1,
		strategy: { type: "Recreate" },
		selector: { matchLabels: { app: "notes" } },
		template: { metadata: { labels: { app: "notes" } }, spec: notesPod.spec },
	},
} satisfies ClusterApplyResource;

/** Headless: no IP of its own, so each db pod gets a DNS name instead (db-0.db-svc). */
export const dbService = {
	apiVersion: "v1",
	kind: "Service",
	metadata: { name: "db-svc", namespace: "default" },
	spec: {
		clusterIP: "None",
		selector: { app: "db" },
		ports: [{ port: 5432, targetPort: 5432, protocol: "TCP" }],
	},
} as const satisfies ClusterApplyResource;

/** Two db pods, each with a name and a disk that stay its own: db-0 always gets the claim data-db-0. */
export function dbStatefulSet(replicas = 2) {
	return {
		apiVersion: "apps/v1",
		kind: "StatefulSet",
		metadata: { name: "db", namespace: "default", labels: { app: "db" } },
		spec: {
			replicas,
			serviceName: "db-svc",
			selector: { matchLabels: { app: "db" } },
			template: {
				metadata: { labels: { app: "db" } },
				spec: {
					containers: [
						{
							name: "db",
							image: "db:1.0",
							ports: [{ containerPort: 5432 }],
							volumeMounts: [{ name: "data", mountPath: "/data" }],
							readinessProbe: {
								httpGet: { path: "/healthz", port: 5432 },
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
			volumeClaimTemplates: [
				{
					metadata: { name: "data" },
					spec: {
						storageClassName: "network-disk",
						accessModes: ["ReadWriteOnce"],
						resources: { requests: { storage: "1Gi" } },
					},
				},
			],
		},
	} satisfies ClusterApplyResource;
}

/** A pod that asks for a node with a label no node has, until someone gives it one. */
export const reportPod = {
	apiVersion: "v1",
	kind: "Pod",
	metadata: { name: "report", namespace: "default", labels: { app: "report" } },
	spec: {
		nodeSelector: { disktype: "ssd" },
		containers: [{ name: "report", image: "web:1.27" }],
	},
} satisfies ClusterApplyResource;

/** What the backup pod waits for. No pod carries its label: the name is all that is looked up. */
export const ordersDbService = {
	apiVersion: "v1",
	kind: "Service",
	metadata: { name: "orders-db", namespace: "default" },
	spec: { selector: { app: "orders-db" }, ports: [{ port: 5432 }] },
} satisfies ClusterApplyResource;

/**
 * A pod that runs once and ends. Before its container come two init
 * containers: one that runs to its end, and one with restartPolicy Always,
 * which makes it a native sidecar.
 */
export const backupPod = {
	apiVersion: "v1",
	kind: "Pod",
	metadata: { name: "backup", namespace: "default", labels: { app: "backup" } },
	spec: {
		restartPolicy: "OnFailure",
		initContainers: [
			{ name: "wait-for-db", image: "backup:1.0", command: ["nslookup", "orders-db"] },
			{
				name: "proxy",
				image: "proxy:1.0",
				restartPolicy: "Always",
				startupProbe: { httpGet: { path: "/ready", port: 15001 }, initialDelaySeconds: 2, periodSeconds: 1 },
			},
		],
		containers: [{ name: "backup", image: "backup:1.0" }],
	},
} satisfies ClusterApplyResource;

/** One pod for each node. There is no replicas field: the number of nodes is the number of pods. */
export const nodeAgent = {
	apiVersion: "apps/v1",
	kind: "DaemonSet",
	metadata: { name: "node-agent", namespace: "default", labels: { app: "node-agent" } },
	spec: {
		selector: { matchLabels: { app: "node-agent" } },
		template: {
			metadata: { labels: { app: "node-agent" } },
			spec: { containers: [{ name: "agent", image: "node-agent:1.0" }] },
		},
	},
} satisfies ClusterApplyResource;

/**
 * Work that ends. A Job counts the pods that succeeded, up to completions,
 * and never has more than parallelism of them at once.
 */
export function job(name: string, command: string[], spec: { completions?: number; parallelism?: number; backoffLimit?: number }, restartPolicy: "Never" | "OnFailure" = "Never") {
	return {
		apiVersion: "batch/v1",
		kind: "Job",
		metadata: { name, namespace: "default" },
		spec: {
			...spec,
			template: {
				metadata: { labels: { app: name } },
				spec: { restartPolicy, containers: [{ name, image: "backup:1.0", command }] },
			},
		},
	} satisfies ClusterApplyResource;
}

/** How many of the web pods must stay Ready when pods are evicted. Only evictions ask it. */
export function webBudget(minAvailable: number) {
	return {
		apiVersion: "policy/v1",
		kind: "PodDisruptionBudget",
		metadata: { name: "web", namespace: "default" },
		spec: { minAvailable, selector: { matchLabels: { app: "web" } } },
	} satisfies ClusterApplyResource;
}

/** A Deployment whose pods each request so much CPU. What they use of it is another matter: nothing. */
export function batchDeployment(replicas: number, cpu: string) {
	return {
		apiVersion: "apps/v1",
		kind: "Deployment",
		metadata: { name: "batch", namespace: "default", labels: { app: "batch" } },
		spec: {
			replicas,
			selector: { matchLabels: { app: "batch" } },
			template: {
				metadata: { labels: { app: "batch" } },
				spec: { containers: [{ name: "batch", image: "web:1.27", resources: { requests: { cpu } } }] },
			},
		},
	} satisfies ClusterApplyResource;
}

/** A pod that names its node itself, so kube-scheduler never sees it. */
export function pinnedPod(nodeName: string, cpu: string) {
	return {
		apiVersion: "v1",
		kind: "Pod",
		metadata: { name: "pinned", namespace: "default", labels: { app: "pinned" } },
		spec: { nodeName, containers: [{ name: "pinned", image: "web:1.27", resources: { requests: { cpu } } }] },
	} satisfies ClusterApplyResource;
}

/** The hostname the Ingress answers for. In a real setup DNS points it at the controller's address. */
export const SHOP_HOST = "shop.example.com";
/** The NodePort the ingress controller is reached on. */
export const INGRESS_NODE_PORT = 30080;

/** Rules only: one hostname, /api to the api and everything else to web. Nothing acts on them until a controller for its class runs. */
export const shopIngress = {
	apiVersion: "networking.k8s.io/v1",
	kind: "Ingress",
	metadata: { name: "shop", namespace: "default" },
	spec: {
		ingressClassName: "example",
		rules: [
			{
				host: SHOP_HOST,
				http: {
					paths: [
						{ path: "/api", pathType: "Prefix", backend: { service: { name: "api-svc", port: { number: 8080 } } } },
						{ path: "/", pathType: "Prefix", backend: { service: { name: "web-svc", port: { number: 80 } } } },
					],
				},
			},
		],
	},
} satisfies ClusterApplyResource;

/** Which controller Ingresses of class "example" are for. */
export const ingressClass = {
	apiVersion: "networking.k8s.io/v1",
	kind: "IngressClass",
	metadata: { name: "example" },
	spec: { controller: INGRESS_CONTROLLER },
} as const satisfies ClusterApplyResource;

/** The controller: an ordinary Deployment. Real ones usually live in a namespace of their own; this room draws only default. */
export const ingressControllerDeployment = {
	apiVersion: "apps/v1",
	kind: "Deployment",
	metadata: { name: "ingress-controller", namespace: "default", labels: { app: "ingress-controller" } },
	spec: {
		replicas: 1,
		selector: { matchLabels: { app: "ingress-controller" } },
		template: {
			metadata: { labels: { app: "ingress-controller" } },
			spec: {
				containers: [
					{
						name: "controller",
						image: INGRESS_IMAGE,
						ports: [{ containerPort: 80 }],
						readinessProbe: {
							httpGet: { path: "/healthz", port: 10254 },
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
} satisfies ClusterApplyResource;

/** The one door: the only Service that has to be reachable from outside. */
export const ingressControllerService = {
	apiVersion: "v1",
	kind: "Service",
	metadata: { name: "ingress-svc", namespace: "default" },
	spec: {
		type: "NodePort",
		selector: { app: "ingress-controller" },
		ports: [{ port: 80, targetPort: 80, nodePort: INGRESS_NODE_PORT, protocol: "TCP" }],
	},
} as const satisfies ClusterApplyResource;

export interface Preset {
	id: string;
	label: string;
	lcd: string;
	resources: () => ClusterApplyResource[];
	/** [kind, name] pairs removed by `delete -f` */
	owns: Array<["Deployment" | "Service" | "StatefulSet" | "StorageClass" | "Ingress" | "IngressClass", string]>;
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
	// deleting it leaves the claims, and so the disks: that is Kubernetes' doing, and the point
	{
		id: "p5",
		label: "p5",
		lcd: "db.yaml · 3 resources",
		resources: () => [diskClass, dbService, dbStatefulSet()],
		owns: [
			["StorageClass", "network-disk"],
			["Service", "db-svc"],
			["StatefulSet", "db"],
		],
	},
	{
		id: "p6",
		label: "p6",
		lcd: "ingress.yaml · 4 resources",
		resources: () => [ingressClass, ingressControllerDeployment, ingressControllerService, shopIngress],
		owns: [
			["IngressClass", "example"],
			["Deployment", "ingress-controller"],
			["Service", "ingress-svc"],
			["Ingress", "shop"],
		],
	},
];
