/** The share-link flag as the chart writes it: off, unless `change` says otherwise. */
export const flag = (change: object = {}) => ({
  state: "ENABLED",
  variants: { on: true, off: false },
  defaultVariant: "off",
  metadata: { kind: "release", owner: "radov02", expires: "2027-03-31" },
  ...change,
});

export const ON = { defaultVariant: "on" };

/** On for these organizations and off for the others. */
export const onFor = (...tenants: string[]) => ({ targeting: { if: [{ in: [{ var: "tenant" }, tenants] }, "on"] } });

/** The text of a flags file with the flag of the service, changed by `change`, and any `others`. */
export const flagsFile = (change: object = {}, others: object = {}): string =>
  JSON.stringify({ $schema: "https://flagd.dev/schema/v0/flags.json", flags: { "share-links": flag(change), ...others } });
