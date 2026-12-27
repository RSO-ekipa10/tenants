import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { Ajv } from "ajv";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { startFeatureFlags } from "../src/adapters/flags/feature-flags.js";
import { FLAGS_FILE_NAME, RUNTIME_CONFIG_FILE_NAME } from "../src/config.js";
import { FLAG_DEFAULTS } from "../src/usecases/flags.js";
import { ON, onFor } from "./support/flags.js";
import { RecordingLogger } from "./support/harness.js";
import { mountedDirectory } from "./support/mounted-directory.js";

// The feature flags of the chart: which values its schema takes, that they reach the service as a file it accepts, and that
// a change leaves the Pods alone.

const TENANT_A = "018f3c1e-7a00-7000-8000-0000000000a1";
const TENANT_B = "018f3c1e-7a00-7000-8000-0000000000b2";
const SCHEMA = "https://flagd.dev/schema/v0/flags.json";

interface Flag {
  defaultVariant: string;
  metadata: Record<string, unknown>;
}
interface Values {
  flags: { "share-links": Flag };
}

const file = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const values = parse(file("helm/values.yaml")) as Values;
const shareLinks = values.flags["share-links"];
// Ajv knows draft-07 by its http address only.
const { $schema: _draft, ...schema } = JSON.parse(file("helm/values.schema.json")) as Record<string, unknown>;
const validate = new Ajv({ strict: false }).compile(schema);

/** The values with the flag changed, as an override would merge into them; undefined takes a key away. */
const changed = (change: Record<string, unknown>, metadata: Record<string, unknown> = {}): Values =>
  JSON.parse(JSON.stringify({ ...values, flags: { "share-links": { ...shareLinks, ...change, metadata: { ...shareLinks.metadata, ...metadata } } } })) as Values;

describe("the flags in the chart's values", () => {
  it("are those the service asks for, off as in the code", () => {
    expect(validate(values), JSON.stringify(validate.errors)).toBe(true);
    expect(Object.fromEntries(Object.entries(values.flags).map(([name, { defaultVariant }]) => [name, defaultVariant === "on"]))).toEqual(FLAG_DEFAULTS);
    expect(shareLinks.metadata).toEqual({ kind: "release", owner: "radov02", expires: "2027-03-31" });
  });

  it("read the same in Helm's YAML, where on and off without quotes are true and false", () => {
    for (const name of ["values.yaml", "values-dev.yaml"]) expect(parse(file(`helm/${name}`), { version: "1.1" }), name).toEqual(parse(file(`helm/${name}`)));
  });

  it("are on in dev, and stay with the chart's own in prod, where the repository deployments opens them", () => {
    expect(parse(file("helm/values-dev.yaml"))).toMatchObject({ flags: { "share-links": ON } });
    expect(parse(file("helm/values-prod.yaml"))).not.toHaveProperty("flags");
  });

  it.each<[string, Values]>([
    ["on for everybody", changed(ON)],
    ["on for one organization alone", changed(onFor(TENANT_A))],
    ["on for two", changed(onFor(TENANT_A, TENANT_B))],
    ["off for one organization alone", changed({ ...ON, targeting: { if: [{ in: [{ var: "tenant" }, [TENANT_A]] }, "off"] } })],
    ["on for a user", changed({ targeting: { if: [{ in: [{ var: "targetingKey" }, [TENANT_A]] }, "on", "off"] } })],
    ["a later date", changed({}, { expires: "2027-04-30" })],
  ])("may be %s", (_case, given) => {
    expect(validate(given), JSON.stringify(validate.errors)).toBe(true);
  });

  it.each<[string, unknown]>([
    ["a flag the service does not know", { ...values, flags: { ...values.flags, "share-link": shareLinks } }],
    ["none", { ...values, flags: {} }],
    ["no kind", changed({}, { kind: undefined })],
    ["an unknown kind", changed({}, { kind: "test" })],
    ["no owner", changed({}, { owner: undefined })],
    ["a release flag without a date", changed({}, { expires: undefined })],
    ["a date that is none", changed({}, { expires: "soon" })],
    ["on without quotes", changed({ defaultVariant: true })],
    ["a variant that is not there", changed({ defaultVariant: "of" })],
    ["DISABLED, which is the default in the code", changed({ state: "DISABLED" })],
    ["an off that is on", changed({ variants: { on: true, off: true } })],
    ["a rule that leads nowhere", changed({ targeting: { if: [{ in: [{ var: "tenant" }, [TENANT_A]] }, "of"] } })],
    ["a rule about something the service does not say", changed({ targeting: { if: [{ in: [{ var: "organization" }, [TENANT_A]] }, "on"] } })],
    ["an id in capitals, which matches nobody", changed(onFor(TENANT_A.toUpperCase()))],
    ["an empty list", changed(onFor())],
  ])("may not have %s", (_case, given) => {
    expect(validate(given)).toBe(false);
  });
});

describe("the mounted file", () => {
  const deployment = file("helm/templates/deployment.yaml");
  const runtime = file("helm/templates/runtime-configmap.yaml");
  const cleanups: (() => Promise<unknown>)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
  });

  it("holds the values under the name the service reads, beside the log level in a ConfigMap of its own", () => {
    expect([...runtime.matchAll(/^ {2}(\S+): \|$/gm)].map((match) => match[1])).toEqual([RUNTIME_CONFIG_FILE_NAME, FLAGS_FILE_NAME]);
    expect(runtime).toContain(`{{- dict "$schema" "${SCHEMA}" "flags" .Values.flags | toPrettyJson | nindent 4 }}`);
    expect(runtime).toContain('  name: {{ include "tenants.fullname" . }}-runtime\n');
  });

  it("is mounted as a directory where RUNTIME_CONFIG_DIR says: a subPath would never see a change", () => {
    const directory = '{{ include "tenants.runtimeDir" . }}';
    expect(deployment).toContain(`            - name: runtime\n              mountPath: ${directory}\n              readOnly: true\n`);
    expect(deployment).not.toMatch(/^\s*subPath:/m);
    expect(deployment).toContain('        - name: runtime\n          configMap:\n            name: {{ include "tenants.fullname" . }}-runtime\n');
    expect(file("helm/templates/configmap.yaml")).toContain('  RUNTIME_CONFIG_DIR: {{ include "tenants.runtimeDir" . | quote }}\n');
    expect(validate({ ...values, env: { RUNTIME_CONFIG_DIR: "/tmp" } })).toBe(false);
  });

  it("is no part of the config checksum, so a switch restarts nobody", () => {
    const checksums = [...deployment.matchAll(/^ +checksum\/\S+: .*$/gm)].map(([line]) => line.trim());
    expect(checksums).toEqual(['checksum/config: {{ include (print $.Template.BasePath "/configmap.yaml") . | sha256sum }}']);
    expect(file("helm/templates/configmap.yaml")).not.toContain(".Values.flags");
  });

  it("has a twin for the local run, with share links on", () => {
    expect(JSON.parse(file(`local-runtime/${FLAGS_FILE_NAME}`))).toEqual({ $schema: SCHEMA, flags: changed(ON).flags });
  });

  it("opens share links for the organization named in the values", async () => {
    const mounted = await mountedDirectory();
    await mounted.swap({ [FLAGS_FILE_NAME]: JSON.stringify({ $schema: SCHEMA, flags: changed(onFor(TENANT_A)).flags }) });
    const logger = new RecordingLogger();
    const { isOn, stop } = await startFeatureFlags({ path: join(mounted.dir, FLAGS_FILE_NAME), pollMs: 3_600_000, logger, defaults: FLAG_DEFAULTS });
    cleanups.push(stop, () => rm(mounted.dir, { recursive: true, force: true }));

    expect(logger.lines.map(({ message }) => message)).toEqual(["Read the feature flags"]);
    await expect(isOn("share-links", { tenantId: TENANT_A, userId: "user-1" })).resolves.toBe(true);
    await expect(isOn("share-links", { tenantId: TENANT_B, userId: "user-1" })).resolves.toBe(false);
  });
});
