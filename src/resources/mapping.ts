import type { Data360Client } from "data-360-sdk";
import { Construct, type Resource, type ResourceContext } from "../core/construct.js";
import type { Stack, DeployedRef } from "../core/app.js";
import { hashProps } from "../core/hash.js";
import { connectRequest } from "../client/rest.js";
import { retryOn5xx, errBodyIncludes, isNotFound } from "../client/retry.js";
import { pollUntil, PollTimeoutError } from "../core/poll.js";
import { DataStream } from "./data-stream.js";
import { DMO } from "./dmo.js";
import { attachMappingToSearchIndexes } from "./search-index.js";
import { attachMappingToRelationships } from "./relationship.js";
import { attachMappingToCalculatedInsights } from "./calculated-insight.js";
import { attachMappingToSemanticModels } from "./semantic-model.js";
import { attachMappingToDataActions } from "./data-action.js";

/**
 * A DLO-field → DMO-field pair. Platform uses `__c` suffix on both sides.
 *
 * Convention from prior tooling/provision/dmo-mapping.ts:
 *   - Source DLO field names end in `__c` (platform appends on DLO creation).
 *   - Target DMO field names end in `__c` too (ditto for DMOs).
 * So an "auto-mapping" from a DLO with fields [Id__c, Title__c, …] onto a DMO
 * whose authored field names were [Id, Title, …] lands on [Id__c, Title__c, …]
 * for the target side.
 */
export interface FieldMapping {
  readonly source: string;
  readonly target: string;
}

export interface MappingProps {
  readonly source: DataStream;
  /**
   * Target DMO. Either an afd360-managed DMO construct or a standard
   * platform DMO referenced by full dev name (e.g.
   * `"ssot__Individual__dlm"`, `"ssot__ContactPointDigitalId__dlm"`).
   * String form is for mapping a custom DLO into a standard SSOT DMO,
   * which is required by Identity Resolution and the activation toolkit.
   * When the target is a string, `dataSpace` defaults to `"default"`
   * (the only place standard DMOs live).
   */
  readonly target: DMO | string;
  readonly fieldMappings: ReadonlyArray<FieldMapping>;
  /** Data space — must match the target DMO's. Defaults to "default". */
  readonly dataSpace?: string;
}

export interface MappingOutput {
  readonly developerName: string;
  readonly sourceEntityDeveloperName: string;
  readonly targetEntityDeveloperName: string;
  readonly dataSpace: string;
}

export interface MappingResourceProps {
  readonly sourceDloName: string;
  readonly targetDmoName: string;
  readonly dataSpace: string;
  readonly fieldMappings: ReadonlyArray<FieldMapping>;
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

function toOutput(
  raw: { developerName?: string; sourceEntityDeveloperName?: string; targetEntityDeveloperName?: string },
  props: MappingResourceProps,
): MappingOutput {
  const out: Mutable<MappingOutput> = {
    developerName: raw.developerName ?? "",
    sourceEntityDeveloperName: raw.sourceEntityDeveloperName ?? props.sourceDloName,
    targetEntityDeveloperName: raw.targetEntityDeveloperName ?? props.targetDmoName,
    dataSpace: props.dataSpace,
  };
  return out;
}

export const MappingResource: Resource<MappingResourceProps, MappingOutput> = {
  type: "Mapping",
  surface: "connect",

  idOf(out): string {
    // Composite id: <dataSpace>::<dmo>::<dlo>::<developerName>. The
    // developerName is platform-assigned on create. The prefix lets read()
    // reconstruct lookup params without hitting a separate get-by-name.
    return `${out.dataSpace}::${out.targetEntityDeveloperName}::${out.sourceEntityDeveloperName}::${out.developerName}`;
  },

  async read(ctx, compositeId): Promise<MappingOutput | null> {
    const parts = compositeId.split("::");
    if (parts.length !== 4) return null;
    const [dataSpace, dmo, dlo, developerName] = parts;
    return lookup(ctx, dmo!, dlo!, dataSpace!, developerName ?? undefined);
  },

  async lookupByProps(ctx, props): Promise<MappingOutput | null> {
    return lookup(ctx, props.targetDmoName, props.sourceDloName, props.dataSpace);
  },

  async create(ctx, props): Promise<MappingOutput> {
    // Resolve the ACTUAL DLO dev name. afd360 derives `${sourceObject}__dll`, which is right
    // for S3/Snowflake but WRONG for IngestApi — Data Cloud names that DLO
    // `PR_<stream>_<object>_<hash>__dll`. Using the derived name makes both the readiness
    // poll and the mapping's sourceEntityDeveloperName reference a non-existent DLO.
    const sourceDlo = await resolveDloName(ctx, props.sourceDloName);
    const eff = sourceDlo === props.sourceDloName ? props : { ...props, sourceDloName: sourceDlo };

    // prior tooling lesson #4: after a stream creates, its DLO can take 5-60s before
    // it's queryable for mapping. createMappings without this wait yields
    // a 400 with a confusing "source object not found" / similar error.
    // Gate on dataLakeObjects.get() returning fields.
    await waitForDloDiscoverable(ctx, sourceDlo);

    // Pre-validate the fieldMappings source names against the live DLO's
    // actual field set. `Mapping.homeFields` DERIVES the DLO source column
    // from the sObject field via the flatten rule (`Foo__c` → `Foo_c__c`); if
    // the live DLO's real column diverges (e.g. a stale DLO provisioned before
    // a source-field rename), the derived source doesn't exist and
    // createMappings 400s with an opaque "SourceField must not be null" that
    // names no field. Surface the offending name(s) + the available set here.
    await validateSourceFields(ctx, sourceDlo, props.fieldMappings);

    const body = {
      sourceEntityDeveloperName: sourceDlo,
      targetEntityDeveloperName: props.targetDmoName,
      fieldMapping: props.fieldMappings.map((f) => ({
        sourceFieldDeveloperName: f.source,
        targetFieldDeveloperName: f.target,
      })),
    } as Parameters<Data360Client["dataModelObjects"]["createMappings"]>[0];
    try {
      const result = await retryOn5xx(() =>
        ctx.client.dataModelObjects.createMappings(body, { dataspace: props.dataSpace }),
      );
      return toOutput(result as never, eff);
    } catch (err) {
      // Quirk B4 — createMappings throws DUPLICATE_DLO_TO_DMO_MAPPING when a
      // mapping already exists with the same (dlo, dmo, dataSpace). Since
      // Mapping.delete is a no-op (Data Cloud refuses DELETE on a DMO's sole
      // DLO mapping with 500 INTERNAL_ERROR), any Day-2 edit to `fieldMappings`
      // (add, multi-add, remove, or target replacement) hits this branch during
      // recreate. Never return unverified success:
      //   1. Fail closed if live `fieldMappings` are absent (cannot verify equivalence).
      //   2. Compute both `missing` (authored not in live) and `stale` (live
      //      non-system pairs not in authored).
      //   3. If any drift exists, fail closed if `existing.output.developerName` is empty.
      //   4. Apply `PATCH .../field-mappings/{firstMissing}` (live-verified to add
      //      single or multiple simultaneous fields) and `DELETE .../field-mappings/{devName}`
      //      for each stale user-authored mapping (live-verified HTTP 204).
      //   5. Re-read via GET and assert full equivalence (0 missing, 0 stale).
      if (errBodyIncludes(err, "DUPLICATE_DLO_TO_DMO_MAPPING")) {
        const existing = await lookupWithFields(ctx, props.targetDmoName, sourceDlo, props.dataSpace);
        if (existing) {
          if (!existing.fieldMappings) {
            throw new Error(
              `Mapping reconciliation for DLO "${sourceDlo}" → DMO "${props.targetDmoName}" ` +
                `cannot verify live field mappings: GET /ssot/data-model-object-mappings did not ` +
                `return fieldMappings. Refusing to treat DUPLICATE_DLO_TO_DMO_MAPPING as success.`,
            );
          }

          const missing = findMissingFieldMappings(props.fieldMappings, existing.fieldMappings);
          const stale = findStaleFieldMappings(props.fieldMappings, existing.fieldMappings);

          if (missing.length === 0 && stale.length === 0) {
            return existing.output;
          }

          const mapDevName = existing.output.developerName;
          if (!mapDevName) {
            const driftParts: string[] = [];
            if (missing.length > 0) {
              driftParts.push(`missing: ${missing.map((m) => `${m.source}→${m.target}`).join(", ")}`);
            }
            if (stale.length > 0) {
              driftParts.push(`stale: ${stale.map((s) => `${s.source}→${s.target}`).join(", ")}`);
            }
            throw new Error(
              `Mapping reconciliation for DLO "${sourceDlo}" → DMO "${props.targetDmoName}" ` +
                `detected drift (${driftParts.join("; ")}) but the live mapping has no developerName, ` +
                `so PATCH/DELETE reconciliation cannot proceed.`,
            );
          }

          if (missing.length > 0) {
            const first = missing[0]!;
            const fieldMapName = `${first.source}_fieldmap_${first.target}`;
            await retryOn5xx(() =>
              connectRequest(ctx.session, {
                method: "PATCH",
                path:
                  `/ssot/data-model-object-mappings/${encodeURIComponent(mapDevName)}` +
                  `/field-mappings/${encodeURIComponent(fieldMapName)}` +
                  `?dataspace=${encodeURIComponent(props.dataSpace)}`,
                body,
              }),
            );
          }

          for (const entry of stale) {
            if (!entry.developerName) {
              throw new Error(
                `Mapping reconciliation for DLO "${sourceDlo}" → DMO "${props.targetDmoName}" ` +
                  `cannot remove stale field mapping ${entry.source}→${entry.target}: live entry has no developerName.`,
              );
            }
            const fieldMapDevName = entry.developerName;
            try {
              await retryOn5xx(() =>
                connectRequest(ctx.session, {
                  method: "DELETE",
                  path:
                    `/ssot/data-model-object-mappings/${encodeURIComponent(mapDevName)}` +
                    `/field-mappings/${encodeURIComponent(fieldMapDevName)}` +
                    `?dataspace=${encodeURIComponent(props.dataSpace)}`,
                }),
              );
            } catch (delErr) {
              if (!isNotFound(delErr)) throw delErr;
            }
          }

          const verified = await lookupWithFields(
            ctx,
            props.targetDmoName,
            sourceDlo,
            props.dataSpace,
            mapDevName,
          );
          if (!verified?.fieldMappings) {
            throw new Error(
              `Mapping reconciliation for DLO "${sourceDlo}" → DMO "${props.targetDmoName}" ` +
                `could not confirm updated field mappings on GET read-back (fieldMappings absent).`,
            );
          }
          const stillMissing = findMissingFieldMappings(props.fieldMappings, verified.fieldMappings);
          const stillStale = findStaleFieldMappings(props.fieldMappings, verified.fieldMappings);
          if (stillMissing.length > 0 || stillStale.length > 0) {
            const problems: string[] = [];
            if (stillMissing.length > 0) {
              problems.push(
                `missing authored field mapping(s): ${stillMissing.map((m) => `${m.source}→${m.target}`).join(", ")}`,
              );
            }
            if (stillStale.length > 0) {
              problems.push(
                `stale live field mapping(s) still present: ${stillStale.map((s) => `${s.source}→${s.target}`).join(", ")}`,
              );
            }
            throw new Error(
              `Mapping update for DLO "${sourceDlo}" → DMO "${props.targetDmoName}" did not achieve ` +
                `equivalence on read-back (${problems.join("; ")}). Recreate the target DMO or check ` +
                `field compatibility on the org.`,
            );
          }
          return verified.output;
        }
        // If we somehow can't find it after the duplicate error, surface the
        // original error — something genuinely strange is going on.
      }
      // The platform requires the DLO's primary key in the fieldMapping set,
      // but reports its absence with an opaque MISSING_ARGUMENT ("Unable to
      // find Primary Key of DLO in POST request of Mapping Creation"). Rethrow
      // with an actionable message — the fix is almost always adding the PK
      // pair (e.g. `{ source: "Id__c", target: "Id__c" }`) to `fieldMappings`.
      if (errBodyIncludes(err, "Unable to find Primary Key of DLO")) {
        const detail =
          (err as { message?: string }).message ??
          JSON.stringify((err as { body?: unknown }).body ?? err);
        throw new Error(
          `Mapping create for DLO "${sourceDlo}" → DMO "${props.targetDmoName}" failed: ` +
            `the DLO's primary key must be included in fieldMappings. Add the PK pair ` +
            `(e.g. { source: "Id__c", target: "Id__c" }) — for a same-org CRM (Home) ` +
            `stream the PK field is "Id". Original error: ${detail}`,
        );
      }
      throw err;
    }
  },

  async update(_ctx, _id, _props): Promise<MappingOutput> {
    // v1 policy: hash drift → delete-and-recreate (PLAN §9). Field-level
    // PATCH (patchMappingsFieldMappings) is a possible future path.
    throw new Error(
      "MappingResource.update is not implemented in v1 — hash drift triggers delete-and-recreate (PLAN §9).",
    );
  },

  async delete(_ctx, _compositeId): Promise<void> {
    // Quirk B3 — Mapping cannot be deleted directly; delete the target DMO
    // and let the platform cascade. This resource's delete is a no-op so
    // reverse-topological destroy doesn't fire a redundant API call.
    // The DMO's delete runs after ours in reverse-topo order and handles it.
  },

  hash(props): string {
    // Exclude dataSpace from the hash input? Keep it — changing dataSpace
    // means a genuinely different mapping. But normalize fieldMappings order
    // by source so reordering the array doesn't force a recreate.
    const normalizedFields = [...props.fieldMappings].sort((a, b) =>
      a.source.localeCompare(b.source),
    );
    return hashProps({ ...props, fieldMappings: normalizedFields });
  },
};

/**
 * Resolve the real DLO developer name for a stream's source object.
 *
 * afd360 derives `${sourceObject}__dll`, which is correct for S3/Snowflake streams. But an
 * **IngestApi** stream's DLO is named `<stream>_<object>_<hash>__dll` by the platform (with a
 * sibling `PR_<stream>_<object>_<hash>__dll` profile DLO), so the derived name doesn't exist.
 * Fast path: if the derived name resolves, use it. Fallback: list DLOs and match the data DLO.
 *
 * Two platform wrinkles the fallback must survive (both live-confirmed):
 *  - **Profile sibling.** A `PR_`-prefixed profile DLO is NOT a Mapping source — exclude it. It
 *    can even keep the *untruncated* object name (its hash segment is shorter), so a naive
 *    `includes(token)` would wrongly resolve the Mapping to the profile DLO. Exclude `PR_` on the
 *    exact path too, not just the prefix fallback.
 *  - **Object-segment truncation.** Data Cloud caps the object segment of the generated devname,
 *    so a long `sourceObject` is clipped (`InsightPocFeed` → `..._InsightPocFee_<hash>__dll`) and
 *    the full token is no longer a substring. After the exact match misses, retry with
 *    progressively shorter token prefixes, taking the longest prefix that yields exactly one
 *    data-DLO candidate so we never guess between two streams.
 */
async function resolveDloName(ctx: ResourceContext, derivedName: string): Promise<string> {
  try {
    const raw = await ctx.client.dataLakeObjects.get(derivedName);
    if (raw) return derivedName; // derived name exists (S3/Snowflake) — fast path
  } catch {
    /* not found → fall back to a listing lookup (IngestApi) */
  }
  const token = derivedName.replace(/__dll$/i, "");
  try {
    const items: Array<{ name?: string; developerName?: string }> = [];
    const dloSvc = ctx.client.dataLakeObjects as unknown as {
      listAll?: () => AsyncIterable<{ name?: string; developerName?: string }>;
      list?: () => Promise<unknown>;
    };
    if (typeof dloSvc.listAll === "function") {
      for await (const d of dloSvc.listAll()) {
        items.push(d);
      }
    } else if (typeof dloSvc.list === "function") {
      const list = await dloSvc.list();
      const pageItems =
        (list as { dataLakeObjects?: Array<{ name?: string; developerName?: string }> })
          .dataLakeObjects ??
        (list as { data?: Array<{ name?: string; developerName?: string }> }).data ??
        [];
      items.push(...pageItems);
    }
    const nameOf = (d: { name?: string; developerName?: string }) =>
      d.name ?? d.developerName ?? "";
    // A Mapping always sources the DATA DLO, never the PR_ profile sibling.
    const dataDlos = items.filter((d) => {
      const n = nameOf(d);
      return /__dll$/i.test(n) && !/^PR_/i.test(n);
    });
    // 1. Exact: the devname embeds the full object token (normal IngestApi stream).
    let match = dataDlos.find((d) => nameOf(d).includes(token));
    // 2. Truncated object segment — longest unambiguous prefix wins.
    for (let len = token.length - 1; len >= 8 && !match; len--) {
      const pref = token.slice(0, len);
      const cands = dataDlos.filter((d) => nameOf(d).includes(pref));
      if (cands.length === 1) match = cands[0];
    }
    if (match) return nameOf(match) || derivedName;
  } catch {
    /* fall through — return the derived name and let the poll surface the problem */
  }
  return derivedName;
}

/**
 * Poll until `dataLakeObjects.get(name)` returns a DLO with at least one
 * non-system field populated — that's the signal from the platform that
 * the DLO has materialized enough for Mapping to reference it.
 *
 * prior tooling's lesson: an S3 stream create returns 201 + status=PROCESSING, and
 * the DLO appears in listings quickly, but getting its fields is subject
 * to a lag of 5-60s. Mapping create will fail during that window.
 *
 * Defaults: 5s × 36 = 3 min budget — covers the long tail prior tooling observed.
 *
 * On timeout, rethrow with the actionable cause rather than the bare poll
 * message. afd360's connectors all declare the DLO schema UP FRONT — IngestApi
 * via its ConnectionSchema, S3/Snowflake via the stream's `sourceFields` — so
 * the DLO's fields materialize at stream-CREATE, not on first ingest
 * (live-confirmed 2026-10-02: a pre-ingest IngestApi DLO already
 * exposes all its schema fields at rowcount 0). A timeout here therefore means
 * a provisioning lag (the DLO is still settling) or a wrong DLO name (the other
 * cause; `resolveDloName` handles that upstream) — NOT a missing ingest. The
 * fix is to re-run deploy, not to push data.
 */
async function waitForDloDiscoverable(
  ctx: ResourceContext,
  dloName: string,
  opts: { intervalMs?: number; timeoutMs?: number } = {},
): Promise<void> {
  try {
    await pollUntil<true>(
      async () => {
        try {
          const raw = await ctx.client.dataLakeObjects.get(dloName);
          return extractDloFieldArray(raw).length > 0 ? true : null;
        } catch {
          return null;
        }
      },
      { intervalMs: opts.intervalMs ?? 5_000, timeoutMs: opts.timeoutMs ?? 180_000 },
    );
  } catch (err) {
    if (err instanceof PollTimeoutError) {
      throw new Error(
        `DLO "${dloName}" never exposed any fields within ${Math.round(err.elapsedMs / 1000)}s, ` +
          `so the Mapping can't be created. afd360's connectors declare the DLO schema up front ` +
          `(IngestApi via ConnectionSchema, S3/Snowflake via the stream's sourceFields), so the ` +
          `fields should appear at stream-create — a timeout here is most likely a provisioning ` +
          `lag or a stream still settling. Re-run \`afd360 deploy\` to retry. (If it persists, ` +
          `confirm the stream deployed cleanly and that the resolved DLO name is correct.)`,
      );
    }
    throw err;
  }
}

/**
 * Extract the field array from a `dataLakeObjects.get` response. The SDK
 * sometimes wraps the response in `{ dataLakeObjects: [...] }` (prior tooling-observed),
 * and the field array is under either `fields` or the verbose
 * `dataLakeFieldInfoRepresentation`. Handle all shapes defensively.
 */
function extractDloFieldArray(raw: unknown): unknown[] {
  const dlo =
    (raw as { dataLakeObjects?: Array<unknown> }).dataLakeObjects?.[0] ?? raw;
  return (
    (dlo as { fields?: unknown[]; dataLakeFieldInfoRepresentation?: unknown[] }).fields ??
    (dlo as { dataLakeFieldInfoRepresentation?: unknown[] }).dataLakeFieldInfoRepresentation ??
    []
  );
}

/**
 * The set of a DLO's live field dev-names. The field dev-name lives under
 * `name` — live-verified on a live org (2026-10-01): each
 * `dataLakeFieldInfoRepresentation` entry is
 * `{ dataType, isPrimaryKey, label, name }`, e.g. `name: "BillingState__c"`,
 * and it already carries the double-c flatten for custom fields
 * (`Foo__c` → `Foo_c__c`) — so validating `Mapping.homeFields` output against
 * these raw names is exactly right. `developerName`/`fieldName` are kept as
 * defensive fallbacks for other response shapes; SF never repurposes them for
 * a display label (that's `label`, which we deliberately don't read). Returns
 * an empty set on any failure so callers can decline to validate rather than
 * block a valid create.
 */
async function getDloFieldNames(ctx: ResourceContext, dloName: string): Promise<Set<string>> {
  const names = new Set<string>();
  try {
    const raw = await ctx.client.dataLakeObjects.get(dloName);
    for (const f of extractDloFieldArray(raw)) {
      const rec = f as Record<string, unknown>;
      for (const key of ["name", "developerName", "fieldName"] as const) {
        const v = rec[key];
        if (typeof v === "string" && v.length > 0) names.add(v);
      }
    }
  } catch {
    /* return whatever we gathered (possibly empty) — see callers */
  }
  return names;
}

/**
 * Pre-validate `fieldMappings` source names against the live DLO field set.
 * Throws an actionable error naming the offending source(s) — the platform
 * otherwise reports a bad source only as an opaque 400 "SourceField must not
 * be null" with no field name. Skips silently when the DLO field set can't be
 * read (empty), so an unexpected response shape degrades to the status-quo
 * platform error rather than falsely blocking a valid create.
 */
async function validateSourceFields(
  ctx: ResourceContext,
  dloName: string,
  fieldMappings: ReadonlyArray<FieldMapping>,
): Promise<void> {
  const available = await getDloFieldNames(ctx, dloName);
  if (available.size === 0) return; // can't validate safely — defer to platform
  const missing = fieldMappings.map((f) => f.source).filter((src) => !available.has(src));
  if (missing.length === 0) return;
  const plural = missing.length === 1 ? "" : "s";
  const avail = [...available].sort().join(", ");
  throw new Error(
    `Mapping create for DLO "${dloName}" would fail: source field${plural} ` +
      `${missing.map((m) => `"${m}"`).join(", ")} ${missing.length === 1 ? "does" : "do"} not ` +
      `exist on the DLO. (The platform reports this only as an opaque 400 ` +
      `"SourceField must not be null".) Available DLO fields: ${avail}. ` +
      `For a same-org CRM (Home) source, Mapping.homeFields derives source names ` +
      `from the sObject field names — if the live DLO column diverges (e.g. a ` +
      `renamed source field), pass explicit fieldMappings with the actual DLO ` +
      `column name (e.g. { source: "Region_c__c", target: "Region__c" }).`,
  );
}

interface LiveFieldMapping {
  readonly developerName?: string;
  readonly sourceFieldDeveloperName?: string;
  readonly targetFieldDeveloperName?: string;
}

interface StaleFieldMapping {
  readonly developerName?: string;
  readonly source: string;
  readonly target: string;
}

/**
 * Platform-managed system field mappings Data Cloud auto-attaches to every
 * DLO→DMO mapping (never authored by users): `DataSource__c`,
 * `DataSourceObject__c`, `InternalOrganization__c`, `KQ_*` key-qualifier
 * columns, and `cdp_sys_*` (e.g. `cdp_sys_record_currency__c`). Ignored when
 * computing stale user-authored mappings to remove on Day-2 reconciliation.
 */
function isPlatformSystemField(fieldName: string): boolean {
  const lower = fieldName.toLowerCase();
  return (
    lower === "datasource__c" ||
    lower === "datasourceobject__c" ||
    lower === "internalorganization__c" ||
    lower.startsWith("kq_") ||
    lower.startsWith("cdp_sys_")
  );
}

function findMissingFieldMappings(
  authored: ReadonlyArray<FieldMapping>,
  live: ReadonlyArray<LiveFieldMapping>,
): FieldMapping[] {
  const present = new Set(
    live.map(
      (f) => `${(f.sourceFieldDeveloperName ?? "").toLowerCase()}::${(f.targetFieldDeveloperName ?? "").toLowerCase()}`,
    ),
  );
  return authored.filter(
    (a) => !present.has(`${a.source.toLowerCase()}::${a.target.toLowerCase()}`),
  );
}

function findStaleFieldMappings(
  authored: ReadonlyArray<FieldMapping>,
  live: ReadonlyArray<LiveFieldMapping>,
): StaleFieldMapping[] {
  const desired = new Set(
    authored.map((a) => `${a.source.toLowerCase()}::${a.target.toLowerCase()}`),
  );
  const stale: StaleFieldMapping[] = [];
  for (const f of live) {
    const source = f.sourceFieldDeveloperName ?? "";
    const target = f.targetFieldDeveloperName ?? "";
    if (!source || !target) continue;
    if (isPlatformSystemField(source) && isPlatformSystemField(target)) continue;
    if (!desired.has(`${source.toLowerCase()}::${target.toLowerCase()}`)) {
      stale.push({
        ...(f.developerName ? { developerName: f.developerName } : {}),
        source,
        target,
      });
    }
  }
  return stale;
}

async function lookupWithFields(
  ctx: { client: Data360Client },
  dmoName: string,
  dloName: string,
  dataSpace: string,
  preferredDeveloperName?: string,
): Promise<{ output: MappingOutput; fieldMappings?: ReadonlyArray<LiveFieldMapping> } | null> {
  try {
    const result = await ctx.client.dataModelObjects.listMappings({
      dmoDeveloperName: dmoName,
      dloDeveloperName: dloName,
      dataspace: dataSpace,
    });
    const mappings = (result as { objectSourceTargetMaps?: Array<{
      developerName?: string;
      sourceEntityDeveloperName?: string;
      targetEntityDeveloperName?: string;
      fieldMappings?: ReadonlyArray<LiveFieldMapping>;
    }> }).objectSourceTargetMaps ?? [];
    const match =
      (preferredDeveloperName &&
        mappings.find((m) => m.developerName === preferredDeveloperName)) ||
      mappings.find(
        (m) =>
          m.sourceEntityDeveloperName === dloName &&
          m.targetEntityDeveloperName === dmoName,
      );
    if (!match) return null;
    return {
      output: {
        developerName: match.developerName ?? "",
        sourceEntityDeveloperName: match.sourceEntityDeveloperName ?? dloName,
        targetEntityDeveloperName: match.targetEntityDeveloperName ?? dmoName,
        dataSpace,
      },
      ...(Array.isArray(match.fieldMappings) ? { fieldMappings: match.fieldMappings } : {}),
    };
  } catch (err) {
    // The SDK's ConnectionsService.listMappings override normalizes the
    // "no mappings" 404 into an empty collection, so we shouldn't normally
    // see errors. If we do, treat missing as a clean null and rethrow others.
    if (isNotFound(err)) return null;
    throw err;
  }
}

async function lookup(
  ctx: { client: Data360Client },
  dmoName: string,
  dloName: string,
  dataSpace: string,
  preferredDeveloperName?: string,
): Promise<MappingOutput | null> {
  const found = await lookupWithFields(ctx, dmoName, dloName, dataSpace, preferredDeveloperName);
  return found?.output ?? null;
}

interface MappingOpts {
  readonly dependsOn?: readonly Construct[];
}

export class Mapping extends Construct {
  readonly resource = MappingResource;
  readonly props: MappingResourceProps;
  readonly dependsOn: readonly Construct[];

  constructor(scope: Stack, id: string, props: MappingProps, opts: MappingOpts = {}) {
    super(scope, id);
    const targetIsString = typeof props.target === "string";
    const targetDmoName = targetIsString
      ? (props.target as string)
      : (props.target as DMO).fullName;
    const dataSpace = props.dataSpace ?? (
      targetIsString ? "default" : (props.target as DMO).props.dataSpace
    );
    this.props = {
      sourceDloName: props.source.dlo.name,
      targetDmoName,
      dataSpace,
      fieldMappings: props.fieldMappings,
    };
    // Auto-wire dependencies on the source DataStream (so the DLO exists),
    // and on the target DMO if it's an afd360-managed construct. For
    // standard ssot__* DMOs (string target), the user is responsible for
    // ensuring the DMO already exists — afd360 doesn't create it.
    this.dependsOn = [
      props.source,
      ...(targetIsString ? [] : [props.target as DMO]),
      ...(opts.dependsOn ?? []),
    ];
    // Reciprocal wiring: tell any SearchIndex sibling that targets the same
    // DMO to depend on this Mapping. Without this, SearchIndex can run in
    // parallel with Mapping under topo sort and time out waiting for source
    // data that hasn't been mapped yet. Order-independent: SearchIndex's
    // own constructor scans for already-built Mappings; this scans for
    // already-built SearchIndexes.
    attachMappingToSearchIndexes(scope, this);
    // Same reciprocal wiring for Relationships. The Connect API rejects
    // a `createRelationships` call until both DMOs have at least one
    // ObjectSourceTargetMap (i.e. mapping). Without this hook a Relationship
    // construct that only auto-wires to the DMOs can deploy in parallel
    // with the Mapping, and the platform errors out:
    //   INVALID_INPUT: No ObjectSourceTargetMaps were found for the DMOs in
    //   the relationships. Make sure that the DMOs are mapped.
    // Probed against awt 2026-06-11.
    attachMappingToRelationships(scope, this);
    // Same reciprocal wiring for CalculatedInsights. A CI validates against
    // the DMO's fact table, which only materializes after this Mapping runs.
    // Any CI that references this Mapping's target DMO (via its dependsOn)
    // must therefore deploy after this Mapping. Without it a fresh deploy can
    // run the CI before any mapping exists → 500 ENTITY_SAVE_ERROR
    // "Error getting FactTable …__dlm" and the whole deploy aborts.
    attachMappingToCalculatedInsights(scope, this);
    // Same reciprocal wiring for SemanticModels. A model over a DMO reads its
    // FACT TABLE, which only materializes after this Mapping runs — so any
    // model referencing this Mapping's target DMO must deploy after it.
    attachMappingToSemanticModels(scope, this);
    // Same reciprocal wiring for DataActions. A data action's projected fields
    // reference the source DMO's fields, which only exist once this Mapping has
    // run (and its fact table materializes) — so any DataAction sourcing from
    // this Mapping's target DMO must deploy after it.
    attachMappingToDataActions(scope, this);
  }

  /**
   * Helper: build field mappings where source and target share the same name
   * (with __c suffix on source). Handy when DLO and DMO fields are aligned —
   * the IngestApi / AwsS3 / Snowflake case, where a DLO field authored as
   * `Title` materializes as `Title__c` on both the DLO and a DMO field of the
   * same authored name.
   *
   * WRONG for same-org CRM (Home) DLO sources — those flatten custom fields
   * differently (`Foo__c` → `Foo_c__c` on the DLO but `Foo__c` on the DMO).
   * Use {@link Mapping.homeFields} for Home streams.
   */
  static oneToOne(names: readonly string[]): FieldMapping[] {
    return names.map((n) => {
      const src = n.endsWith("__c") ? n : `${n}__c`;
      const tgt = n.endsWith("__c") ? n : `${n}__c`;
      return { source: src, target: tgt };
    });
  }

  /**
   * Helper: build field mappings for a **same-org CRM (Home) DLO source**,
   * applying the platform's Home DLO field dev-name rule (live-verified,
   * a live org). Pass the sObject field names; standard fields bare
   * (`Name`, `Id`, `OpportunityId`), custom fields with their `__c`
   * (`CompetitorName__c`):
   *
   *   - **standard** `Name`   → source `Name__c`,        target `Name__c`
   *   - **custom**   `Foo__c` → source `Foo_c__c` (the sObject `__c` flattens
   *                             to `_c`, then the DLO re-appends `__c`),
   *                             target `Foo__c` (the DMO field is authored as
   *                             the base name `Foo`, so it lands on `Foo__c`)
   *
   * A single mapping may mix both forms. The Home DLO's primary key
   * (`Id`) MUST be among `names` — the platform 400s on create without it.
   *
   * If your DMO field names diverge from the sObject base names, build the
   * `FieldMapping[]` by hand instead — this helper assumes DMO field = base.
   */
  static homeFields(names: readonly string[]): FieldMapping[] {
    return names.map((n) => {
      if (n.endsWith("__c")) {
        // Custom sObject field. Base = name minus the trailing `__c`.
        const base = n.slice(0, -"__c".length);
        // DLO flattens `__c` → `_c`, then appends `__c`: `Foo` → `Foo_c__c`.
        const source = `${base}_c__c`;
        // DMO field is authored as the base name → `Foo__c`.
        const target = `${base}__c`;
        return { source, target };
      }
      // Standard sObject field: single `__c` on both sides.
      return { source: `${n}__c`, target: `${n}__c` };
    });
  }
}

export type { DeployedRef };
