import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { LOG_LEVELS } from "../src/config.js";

// The metrics port, the address of the traces and the mounted Secret as the chart's files have them. The chart lints and
// renders just as well without the annotations, the port name, the NetworkPolicy rule or the variable, and then Prometheus
// silently scrapes nothing, the traces go nowhere, or the secrets are back in the environment: these checks are what
// notices.

const file = (path: string): string => readFileSync(new URL(`../helm/${path}`, import.meta.url), "utf8");

interface Values {
  service: { port: number };
  metrics: { port: number };
  tracing: { endpoint: string };
  existingSecret: string;
  podAnnotations: Record<string, string>;
  env: Record<string, string>;
  runtime: { LOG_LEVEL: string };
  probes: Record<string, { periodSeconds: number; timeoutSeconds?: number }>;
  networkPolicy: { enabled: boolean; metrics: { namespace: string }; egress: { apps: Record<string, number>; tracesNamespace: string } };
}

interface ObjectSchema {
  required?: string[];
  additionalProperties?: boolean;
  properties: Record<string, ObjectSchema & { minimum?: number; maximum?: number; pattern?: string }>;
  propertyNames?: { not?: { pattern?: string; enum?: string[] } };
}

const values = parse(file("values.yaml")) as Values;
const schema = JSON.parse(file("values.schema.json")) as ObjectSchema;
const deployment = file("templates/deployment.yaml");
const configmap = file("templates/configmap.yaml");
const policy = file("templates/networkpolicy.yaml");

const [incoming = "", outgoing = ""] = policy.split(/^ {2}egress:\n/m);

/** The ingress rules of the policy template, each from its "- from:" to the next. */
const rules = incoming.split(/^ {4}- from:\n/m).slice(1);
const ruleOf = (port: string): string => rules.find((rule) => new RegExp(`^ {8}- port: ${port}$`, "m").test(rule)) ?? "";

describe("the metrics port of the Pod", () => {
  it("is 9464 by default, apart from the API port", () => {
    expect(values.metrics.port).toBe(9464);
    expect(values.metrics.port).not.toBe(values.service.port);
  });

  it("is a container port named metrics that follows metrics.port", () => {
    expect(deployment).toMatch(/^ {12}- name: metrics\n {14}containerPort: \{\{ \.Values\.metrics\.port \}\}$/m);
  });

  it("is announced to Prometheus with the three scrape annotations on the Pod", () => {
    const annotations = /^ {6}annotations:\n((?: {8}.*\n)+)/m.exec(deployment)?.[1] ?? "";
    expect(annotations).toContain('prometheus.io/scrape: "true"\n');
    expect(annotations).toContain("prometheus.io/port: {{ .Values.metrics.port | quote }}\n");
    expect(annotations).toContain("prometheus.io/path: /metrics\n");
  });

  it("reaches the service as METRICS_PORT, from the same value", () => {
    expect(configmap).toMatch(/^ {2}METRICS_PORT: \{\{ \.Values\.metrics\.port \| quote \}\}$/m);
    expect(Object.keys(values.env)).not.toContain("METRICS_PORT");
  });

  it("makes the rendering fail when it equals the API port", () => {
    expect(configmap).toMatch(/^\{\{- if eq \(int \.Values\.metrics\.port\) \(int \.Values\.service\.port\) \}\}\n\{\{- fail "/);
  });

  it("stays out of the Service, whose only port is http", () => {
    const ports = file("templates/service.yaml").split(/^ {2}ports:\n/m)[1] ?? "";
    expect([...ports.matchAll(/^ {4}- name: (\S+)$/gm)].map((match) => match[1])).toEqual(["http"]);
  });
});

describe("the address of the traces", () => {
  it("is empty by default, and reaches the service as OTEL_EXPORTER_OTLP_ENDPOINT only when it is not", () => {
    expect(values.tracing).toEqual({ endpoint: "" });
    expect(configmap).toMatch(/^ {2}\{\{- with \.Values\.tracing\.endpoint \}\}\n {2}OTEL_EXPORTER_OTLP_ENDPOINT: \{\{ \. \| quote \}\}\n {2}\{\{- end \}\}$/m);
  });

  it("is an http or https URL without credentials, which the ConfigMap would show", () => {
    const endpoint = new RegExp(schema.properties["tracing"]?.properties["endpoint"]?.pattern ?? "$^");
    for (const url of ["", "http://tempo.monitoring:4318", "https://traces.example/otlp"]) expect(endpoint.test(url), url).toBe(true);
    for (const url of ["tempo:4318", "grpc://tempo:4317", "https://user:password@traces.example", "http://tempo:4318 "]) expect(endpoint.test(url), url).toBe(false);
  });
});

describe("the Secret as files", () => {
  /** The indented lines under the first match of `head`, without the comments. */
  const below = (head: RegExp): string => {
    const lines = deployment.split("\n");
    const start = lines.findIndex((line) => head.test(line));
    const indent = (line: string): number => line.search(/\S/);
    const rest = lines.slice(start + 1);
    const end = rest.findIndex((line) => indent(line) <= indent(lines[start] ?? ""));
    return start < 0 ? "" : (end < 0 ? rest : rest.slice(0, end)).filter((line) => !/^\s*#/.test(line)).map((line) => line.trim()).join("\n");
  };
  const mountPath = /mountPath: (\S+)/.exec(below(/^ {12}- name: app-secrets$/))?.[1];

  it("is no part of the environment: only the ConfigMap is", () => {
    expect(below(/^ {10}envFrom:$/)).toBe('- configMapRef:\nname: {{ include "tenants.fullname" . }}');
    expect(deployment).not.toMatch(/secretRef|secretKeyRef/);
  });

  it("is a volume of the Secret that existingSecret names, and may be missing", () => {
    expect(below(/^ {8}- name: app-secrets$/)).toBe("secret:\nsecretName: {{ .Values.existingSecret }}\noptional: true\ndefaultMode: 0400");
    expect(values.existingSecret).toBe("tenants-env");
  });

  it("is mounted read-only where SECRETS_DIR says", () => {
    expect(below(/^ {12}- name: app-secrets$/)).toBe("mountPath: /run/secrets/app\nreadOnly: true");
    expect(below(/^ {12}- name: SECRETS_DIR$/)).toBe(`value: ${mountPath}`);
    expect(schema.properties["env"]?.propertyNames?.not?.enum).toContain("SECRETS_DIR");
  });

  it("belongs to the group the service runs as: the files are root's and closed to everybody else", () => {
    const [, user] = /^ {8}runAsUser: (\d+)$/m.exec(deployment) ?? [];
    expect(user).toBe("1000");
    expect(deployment).toMatch(/^ {8}runAsGroup: 1000$/m);
    expect(deployment).toMatch(/^ {8}fsGroup: 1000$/m);
  });
});

describe("the readiness probe", () => {
  it("waits longer than the 3 s its question to the database may take, and answers before the next one", () => {
    const { timeoutSeconds, periodSeconds } = values.probes["readiness"] ?? { periodSeconds: 0 };
    expect(timeoutSeconds).toBe(4);
    expect(timeoutSeconds).toBeLessThan(periodSeconds);
    expect(deployment).toMatch(/readinessProbe:\n(?: {12}.*\n)*? {12}timeoutSeconds: \{\{ \.Values\.probes\.readiness\.timeoutSeconds \}\}\n/);
  });
});

describe("the NetworkPolicy", () => {
  it("limits who comes in and where the service goes", () => {
    expect(policy).toMatch(/^ {2}policyTypes: \["Ingress", "Egress"\]$/m);
  });

  it("lets the service reach what its settings name, each on its port", () => {
    const { apps } = values.networkPolicy.egress;
    // The database's address is in the Secret; the others are the hosts of the settings.
    const named = ["NATS_URL", "KEYCLOAK_URL", "AUTH_JWKS_URL", "MARKETS_BASE_URL"].map((key) => new URL(values.env[key] ?? ""));
    expect(apps).toEqual({ postgres: 5432, ...Object.fromEntries(named.map(({ hostname, port }) => [hostname, Number(port)])) });
    expect(outgoing).toContain("app.kubernetes.io/name: {{ $app | quote }}");
    expect(outgoing).toContain("- port: {{ $port }}");
  });

  it("lets it look up names, and send traces to the port of tracing.endpoint only when there is one", () => {
    expect(outgoing.match(/port: 53$/gm)).toHaveLength(2);
    const traces = /\{\{- with \.Values\.tracing\.endpoint \}\}\n([\s\S]*?)\{\{- end \}\}/.exec(outgoing)?.[1] ?? "";
    expect(traces).toContain("kubernetes.io/metadata.name: {{ $.Values.networkPolicy.egress.tracesNamespace | quote }}");
    expect(traces).toContain('- port: {{ include "tenants.portOf" . }}');
    expect(values.networkPolicy.egress.tracesNamespace).toBe("monitoring");
  });

  it("leaves the smoke test alone, which has the labels of the service and has to reach it", () => {
    expect(incoming).toMatch(/matchExpressions:\n +- key: app\.kubernetes\.io\/component\n +operator: NotIn\n +values: \[smoke-test\]\n/);
    expect(file("templates/tests/smoke-test.yaml")).toContain("app.kubernetes.io/component: smoke-test");
  });

  it("is off by default, and names monitoring as the namespace that scrapes", () => {
    expect(values.networkPolicy).toMatchObject({ enabled: false, metrics: { namespace: "monitoring" } });
  });

  it("lets the namespace of networkPolicy.metrics.namespace reach the metrics port, whichever Pod asks", () => {
    const rule = ruleOf("metrics");
    expect(rule).toContain("kubernetes.io/metadata.name: {{ .Values.networkPolicy.metrics.namespace | quote }}");
    expect(rule).not.toContain("podSelector");
    expect(rule).not.toContain("port: http");
  });

  it("keeps the rule of the HTTP port to the gateway and the smoke test, without the metrics port", () => {
    const rule = ruleOf("http");
    expect(rule).toContain(".Values.networkPolicy.gatewayPodLabels");
    expect(rule).toContain("app.kubernetes.io/component: smoke-test");
    expect(rule).not.toContain("port: metrics");
    expect(rule).not.toContain("networkPolicy.metrics");
    expect(rules).toHaveLength(2);
  });
});

describe("values.schema.json", () => {
  it("requires metrics.port and takes only a port number", () => {
    expect(schema.required).toContain("metrics");
    expect(schema.properties["metrics"]).toMatchObject({ additionalProperties: false, required: ["port"], properties: { port: { minimum: 1, maximum: 65535 } } });
  });

  it("takes only a valid namespace name for the scraper's namespace", () => {
    const namespace = new RegExp(schema.properties["networkPolicy"]?.properties["metrics"]?.properties["namespace"]?.pattern ?? "$^");
    for (const name of ["monitoring", "observability-1", "m"]) expect(namespace.test(name), name).toBe(true);
    for (const name of ["", "Monitoring", "under_score", "-monitoring", "monitoring-", "team/monitoring", "a".repeat(64)]) expect(namespace.test(name), name).toBe(false);
  });

  it("refuses prometheus.io annotations among podAnnotations, where they would repeat the chart's own keys", () => {
    const refused = new RegExp(schema.properties["podAnnotations"]?.propertyNames?.not?.pattern ?? "$^");
    for (const key of ["prometheus.io/scrape", "prometheus.io/port", "prometheus.io/path"]) expect(refused.test(key), key).toBe(true);
    for (const key of ["checksum/app-env", "example.org/prometheus.io/port", "team.example/owner"]) expect(refused.test(key), key).toBe(false);
  });

  it("refuses among env what has a value of its own, and the version, which the image sets", () => {
    expect(schema.properties["env"]?.propertyNames?.not?.enum).toEqual(expect.arrayContaining(["PORT", "METRICS_PORT", "OTEL_EXPORTER_OTLP_ENDPOINT", "SERVICE_VERSION"]));
  });
});

describe("the runtime key", () => {
  it("is the log level alone, one the service knows, as a text", () => {
    expect(values.runtime).toEqual({ LOG_LEVEL: "info" });
    expect(LOG_LEVELS).toContain((parse(file("values-dev.yaml")) as Values).runtime.LOG_LEVEL);
    expect(schema.properties["runtime"]).toMatchObject({ additionalProperties: false, properties: { LOG_LEVEL: { enum: LOG_LEVELS } } });
  });

  it("is never set through env, which would win over the file and hold it for good", () => {
    expect(schema.properties["env"]?.propertyNames?.not?.enum).toEqual(expect.arrayContaining(["LOG_LEVEL", "RUNTIME_CONFIG_DIR"]));
    for (const name of ["values.yaml", "values-dev.yaml", "values-prod.yaml"]) expect((parse(file(name)) as Values).env, name).not.toHaveProperty("LOG_LEVEL");
  });

  it("reaches the service as a file of a mounted directory, whose change restarts no Pod", () => {
    const template = file("templates/runtime-configmap.yaml");
    expect(template).toContain(`  runtime.json: |\n    {{- toPrettyJson .Values.runtime | nindent 4 }}`);
    expect(configmap).toContain('RUNTIME_CONFIG_DIR: {{ include "tenants.runtimeDir" . | quote }}');
    expect(deployment).toContain('- name: runtime\n              mountPath: {{ include "tenants.runtimeDir" . }}\n              readOnly: true\n');
    expect(deployment).not.toMatch(/^\s+subPath:/m);
    expect([...deployment.matchAll(/checksum\/.*/g)].join()).not.toContain("runtime");
  });
});

describe("the canary", () => {
  const canary = file("templates/canary.yaml");
  const helpers = file("templates/_helpers.tpl");
  const helper = (called: string): string => helpers.split(`{{- define "tenants.${called}" -}}\n`)[1]?.split("\n{{- end -}}")[0] ?? "";

  it("is off unless the repository deployments turns it on, since only Argo CD removes it again", () => {
    expect(parse(file("values.yaml"))).toMatchObject({ canary: { enabled: false, seconds: 60 } });
    expect(parse(file("values-prod.yaml"))).not.toHaveProperty("canary");
  });

  it("comes before everything else of the version, its ConfigMaps first, and goes when the version is in", () => {
    expect(helper("canaryHook")).toContain("argocd.argoproj.io/hook: Sync\n");
    expect(helper("canaryHook")).toContain("argocd.argoproj.io/hook-delete-policy: BeforeHookCreation,HookSucceeded");
    expect(canary).toContain('set $map.metadata "annotations" (include "tenants.canaryHook" "-2" | fromYaml)');
    expect(canary).toContain('set $deployment.metadata "annotations" (include "tenants.canaryHook" "-1" | fromYaml)');
  });

  it("gets requests through the Service, but is no Pod of the Deployment", () => {
    expect(canary).toContain('set $deployment.spec.selector.matchLabels "track" "canary"');
    expect(canary).toContain('set $deployment.spec.template.metadata.labels "track" "canary"');
    expect(helper("selectorLabels")).not.toBe("");
    expect(helper("selectorLabels")).not.toContain("track");
  });

  it("is judged by what the smoke test after the deploy asks", () => {
    expect(helper("smokeTest")).toContain("HTTP/1.1 401");
    for (const template of [canary, file("templates/tests/smoke-test.yaml")]) expect(template).toContain('include "tenants.smokeTest" .');
  });

  it("leaves the Pod beside it its database connections", () => {
    expect(canary).toContain('set $map.data "DATABASE_POOL_MAX" "2"');
  });
});
