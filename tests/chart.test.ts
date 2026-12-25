import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

// The metrics port and the address of the traces as the chart's files have them. The chart lints and renders just as well
// without the annotations, the port name, the NetworkPolicy rule or the variable, and then Prometheus silently scrapes
// nothing and the traces go nowhere: these checks are what notices.

const file = (path: string): string => readFileSync(new URL(`../helm/${path}`, import.meta.url), "utf8");

interface Values {
  service: { port: number };
  metrics: { port: number };
  tracing: { endpoint: string };
  podAnnotations: Record<string, string>;
  env: Record<string, string>;
  networkPolicy: { enabled: boolean; metrics: { namespace: string } };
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

/** The ingress rules of the policy template, each from its "- from:" to the next. */
const rules = policy.split(/^ {4}- from:\n/m).slice(1);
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

describe("the NetworkPolicy", () => {
  it("limits who comes in and not where the service goes, so the traces need no rule", () => {
    expect(policy).toMatch(/^ {2}policyTypes: \["Ingress"\]$/m);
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
