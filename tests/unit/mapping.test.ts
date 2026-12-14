import { describe, it, expect, vi } from "vitest";
import { App, Stack } from "../../src/core/app.js";
import { Connection } from "../../src/resources/connection.js";
import { DataStream } from "../../src/resources/data-stream.js";
import { DMO } from "../../src/resources/dmo.js";
import { Mapping, MappingResource } from "../../src/resources/mapping.js";
import type { ResourceContext } from "../../src/core/construct.js";

function buildFixture() {
  const app = new App();
  const stack = new Stack(app, "S", { targetOrg: "x" });
  const conn = new Connection(stack, "Conn", {
    connectorType: "IngestApi",
    label: "Conn",
    schema: { name: "KB", label: "KB", fields: [{ name: "Id", dataType: "Text" }] },
  });
  const stream = new DataStream(stack, "Stream", {
    connection: conn,
    sourceObject: "KB",
    primaryKey: { name: "Id" },
  });
  const dmo = new DMO(stack, "Product", {
    fields: [{ name: "Id", dataType: "Text", isPrimaryKey: true }],
  });
  return { app, stack, conn, stream, dmo };
}

function mockCtx(): ResourceContext {
  return {
    client: {
      dataModelObjects: {
        createMappings: vi.fn(),
        listMappings: vi.fn(),
      },
      // DLO get is stubbed to return a ready DLO immediately so the
      // discoverability poll AND the source-field pre-validation in
      // Mapping.create don't block unit tests. Fields cover the sources the
      // create tests map (Id, a__c). Real S3 / IngestApi runs wait for fields
      // to materialize. Validation tests below override this per-case.
      dataLakeObjects: {
        get: vi.fn().mockResolvedValue({ fields: [{ name: "Id" }, { name: "a__c" }] }),
      },
    } as unknown as ResourceContext["client"],
    session: {
      alias: "dev-org",
      username: "u",
      orgId: "00D",
      instanceUrl: "https://x",
      apiVersion: "66.0",
      accessToken: "tok",
    },
    orgAlias: "dev-org",
  };
}

describe("Mapping construct", () => {
  it("resolves source DLO name + target DMO full name", () => {
    const { stream, dmo } = buildFixture();
    const app = new App();
    const s = new Stack(app, "S2", { targetOrg: "x" });
    const mapping = new Mapping(s, "M", {
      source: stream,
      target: dmo,
      fieldMappings: [{ source: "Id__c", target: "Id__c" }],
    });
    expect(mapping.props.sourceDloName).toBe("KB__dll");
    expect(mapping.props.targetDmoName).toBe("Product__dlm");
    expect(mapping.props.dataSpace).toBe("default");
  });

  it("depends on both source stream and target DMO", () => {
    const { stream, dmo } = buildFixture();
    const app = new App();
    const s = new Stack(app, "S2", { targetOrg: "x" });
    const m = new Mapping(s, "M", {
      source: stream,
      target: dmo,
      fieldMappings: [],
    });
    expect(m.dependsOn).toContain(stream);
    expect(m.dependsOn).toContain(dmo);
  });

  it("oneToOne helper appends __c to bare names", () => {
    expect(Mapping.oneToOne(["Id", "Title__c"])).toEqual([
      { source: "Id__c", target: "Id__c" },
      { source: "Title__c", target: "Title__c" },
    ]);
  });
});

describe("Mapping.homeFields (same-org CRM Home DLO field-name rule)", () => {
  it("standard fields get a single __c on both sides", () => {
    expect(Mapping.homeFields(["Id", "Name", "OpportunityId"])).toEqual([
      { source: "Id__c", target: "Id__c" },
      { source: "Name__c", target: "Name__c" },
      { source: "OpportunityId__c", target: "OpportunityId__c" },
    ]);
  });

  it("custom fields flatten __c → _c on the DLO source (double-c), single __c on the DMO target", () => {
    expect(Mapping.homeFields(["CompetitorName__c", "PricePerMW__c"])).toEqual([
      { source: "CompetitorName_c__c", target: "CompetitorName__c" },
      { source: "PricePerMW_c__c", target: "PricePerMW__c" },
    ]);
  });

  it("mixes standard and custom fields in one call", () => {
    expect(Mapping.homeFields(["Id", "OpportunityId", "WalletSharePct__c"])).toEqual([
      { source: "Id__c", target: "Id__c" },
      { source: "OpportunityId__c", target: "OpportunityId__c" },
      { source: "WalletSharePct_c__c", target: "WalletSharePct__c" },
    ]);
  });

  it("differs from oneToOne for custom fields (the bug it fixes)", () => {
    // oneToOne would wrongly emit source === target === "Foo__c"; homeFields
    // corrects the source to the platform's flattened double-c dev name.
    expect(Mapping.oneToOne(["Foo__c"])).toEqual([{ source: "Foo__c", target: "Foo__c" }]);
    expect(Mapping.homeFields(["Foo__c"])).toEqual([
      { source: "Foo_c__c", target: "Foo__c" },
    ]);
  });
});

describe("MappingResource.hash", () => {
  it("stable across fieldMappings reordering", () => {
    const a = MappingResource.hash({
      sourceDloName: "X__dll",
      targetDmoName: "Y__dlm",
      dataSpace: "default",
      fieldMappings: [
        { source: "a__c", target: "a__c" },
        { source: "b__c", target: "b__c" },
      ],
    });
    const b = MappingResource.hash({
      sourceDloName: "X__dll",
      targetDmoName: "Y__dlm",
      dataSpace: "default",
      fieldMappings: [
        { source: "b__c", target: "b__c" },
        { source: "a__c", target: "a__c" },
      ],
    });
    expect(a).toBe(b);
  });
});

describe("MappingResource.create (quirk B4 — DUPLICATE_DLO_TO_DMO_MAPPING)", () => {
  const props = {
    sourceDloName: "X__dll",
    targetDmoName: "Y__dlm",
    dataSpace: "default",
    fieldMappings: [{ source: "a__c", target: "a__c" }],
  };

  it("swallows DUPLICATE and returns the existing mapping", async () => {
    const ctx = mockCtx();
    (ctx.client.dataModelObjects.createMappings as ReturnType<typeof vi.fn>).mockRejectedValue({
      status: 400,
      body: { errorCode: "DUPLICATE_DLO_TO_DMO_MAPPING", message: "already exists" },
    });
    (ctx.client.dataModelObjects.listMappings as ReturnType<typeof vi.fn>).mockResolvedValue({
      objectSourceTargetMaps: [
        {
          developerName: "X_map_Y",
          sourceEntityDeveloperName: "X__dll",
          targetEntityDeveloperName: "Y__dlm",
          fieldMappings: [
            { sourceFieldDeveloperName: "a__c", targetFieldDeveloperName: "a__c" },
            { sourceFieldDeveloperName: "DataSource__c", targetFieldDeveloperName: "DataSource__c" },
          ],
        },
      ],
    });
    const out = await MappingResource.create(ctx, props);
    expect(out.developerName).toBe("X_map_Y");
  });

  it("rethrows unrelated errors", async () => {
    const ctx = mockCtx();
    (ctx.client.dataModelObjects.createMappings as ReturnType<typeof vi.fn>).mockRejectedValue({
      status: 400,
      body: { errorCode: "SOMETHING_ELSE" },
    });
    await expect(MappingResource.create(ctx, props)).rejects.toMatchObject({ status: 400 });
  });

  it("rewrites the opaque MISSING_ARGUMENT PK error into an actionable message", async () => {
    const ctx = mockCtx();
    (ctx.client.dataModelObjects.createMappings as ReturnType<typeof vi.fn>).mockRejectedValue({
      status: 400,
      body: {
        errorCode: "MISSING_ARGUMENT",
        message: "Unable to find Primary Key of DLO in POST request of Mapping Creation",
      },
    });
    await expect(MappingResource.create(ctx, props)).rejects.toThrow(
      /primary key must be included in fieldMappings/,
    );
  });
});

describe("MappingResource.create (source-field pre-validation)", () => {
  const props = {
    sourceDloName: "X__dll",
    targetDmoName: "Y__dlm",
    dataSpace: "default",
    fieldMappings: [
      { source: "Id__c", target: "Id__c" },
      { source: "Region_c__c", target: "Region__c" },
    ],
  };

  it("throws an actionable error naming the missing source field", async () => {
    const ctx = mockCtx();
    // Live DLO has Id__c but the source column is actually Territory_c__c, not
    // the derived Region_c__c (stale DLO / renamed source field).
    (ctx.client.dataLakeObjects.get as ReturnType<typeof vi.fn>).mockResolvedValue({
      fields: [{ developerName: "Id__c" }, { developerName: "Territory_c__c" }],
    });
    await expect(MappingResource.create(ctx, props)).rejects.toThrow(/"Region_c__c"/);
    await expect(MappingResource.create(ctx, props)).rejects.toThrow(
      /SourceField must not be null/,
    );
    // The create must not be attempted when validation fails.
    expect(ctx.client.dataModelObjects.createMappings).not.toHaveBeenCalled();
  });

  it("lists the available DLO fields to guide the fix", async () => {
    const ctx = mockCtx();
    (ctx.client.dataLakeObjects.get as ReturnType<typeof vi.fn>).mockResolvedValue({
      fields: [{ developerName: "Id__c" }, { developerName: "Territory_c__c" }],
    });
    await expect(MappingResource.create(ctx, props)).rejects.toThrow(
      /Available DLO fields: Id__c, Territory_c__c/,
    );
  });

  it("passes validation and creates when all sources exist", async () => {
    const ctx = mockCtx();
    (ctx.client.dataLakeObjects.get as ReturnType<typeof vi.fn>).mockResolvedValue({
      // Verbose shape (dataLakeFieldInfoRepresentation) + developerName key.
      dataLakeObjects: [
        {
          dataLakeFieldInfoRepresentation: [
            { developerName: "Id__c" },
            { developerName: "Region_c__c" },
          ],
        },
      ],
    });
    (ctx.client.dataModelObjects.createMappings as ReturnType<typeof vi.fn>).mockResolvedValue({
      developerName: "X_map_Y",
      sourceEntityDeveloperName: "X__dll",
      targetEntityDeveloperName: "Y__dlm",
    });
    const out = await MappingResource.create(ctx, props);
    expect(out.developerName).toBe("X_map_Y");
    expect(ctx.client.dataModelObjects.createMappings).toHaveBeenCalledOnce();
  });

  it("skips validation (defers to the platform) when the DLO field set can't be read", async () => {
    const ctx = mockCtx();
    // No fields available — an unexpected shape. Don't falsely block; let the
    // create proceed and the platform be the source of truth.
    (ctx.client.dataLakeObjects.get as ReturnType<typeof vi.fn>).mockResolvedValue({});
    (ctx.client.dataModelObjects.createMappings as ReturnType<typeof vi.fn>).mockResolvedValue({
      developerName: "X_map_Y",
      sourceEntityDeveloperName: "X__dll",
      targetEntityDeveloperName: "Y__dlm",
    });
    // waitForDloDiscoverable would spin on an empty DLO, so give it fields on
    // the first poll but an empty set for name extraction is what we test —
    // simulate by returning fields with no recognizable name keys.
    (ctx.client.dataLakeObjects.get as ReturnType<typeof vi.fn>).mockResolvedValue({
      fields: [{ someUnknownKey: "x" }],
    });
    const out = await MappingResource.create(ctx, props);
    expect(out.developerName).toBe("X_map_Y");
  });
});

describe("MappingResource.create (IngestApi DLO name resolution)", () => {
  // Build a ctx whose get() throws for the derived ghost name but returns a
  // ready field set for `realDlo`, and whose list() returns `dlos`.
  function resolveCtx(realDlo: string, dlos: Array<{ name: string }>): ResourceContext {
    const ctx = mockCtx();
    (ctx.client.dataLakeObjects.get as ReturnType<typeof vi.fn>).mockImplementation(
      async (name: string) => {
        if (name === realDlo) return { fields: [{ developerName: "Id__c" }] };
        throw new Error("404 not found");
      },
    );
    (
      ctx.client.dataLakeObjects as unknown as { list: ReturnType<typeof vi.fn> }
    ).list = vi.fn().mockResolvedValue({ dataLakeObjects: dlos });
    (ctx.client.dataModelObjects.createMappings as ReturnType<typeof vi.fn>).mockImplementation(
      async (body: { sourceEntityDeveloperName: string }) => ({
        developerName: "map1",
        sourceEntityDeveloperName: body.sourceEntityDeveloperName,
        targetEntityDeveloperName: "Y__dlm",
      }),
    );
    return ctx;
  }

  const props = (sourceDloName: string) => ({
    sourceDloName,
    targetDmoName: "Y__dlm",
    dataSpace: "default",
    fieldMappings: [{ source: "Id__c", target: "Id__c" }],
  });

  it("resolves the truncated data DLO when the object segment is clipped", async () => {
    // Platform clips "LongFeedObjectName" → "LongFeedObjectNam" in the data DLO
    // devname; the full-token includes() misses. The PR_ profile sibling keeps
    // the UNtruncated token (shorter hash) and must NOT be chosen.
    const dataDlo = "Str_Ingest_LongFeedObjectNam_A1B2C3D4__dll";
    const prDlo = "PR_Str_Ingest_LongFeedObjectName_A1B2__dll";
    const ctx = resolveCtx(dataDlo, [{ name: prDlo }, { name: dataDlo }]);
    const out = await MappingResource.create(ctx, props("LongFeedObjectName__dll"));
    expect(out.sourceEntityDeveloperName).toBe(dataDlo);
    const body = (ctx.client.dataModelObjects.createMappings as ReturnType<typeof vi.fn>).mock
      .calls[0][0] as { sourceEntityDeveloperName: string };
    expect(body.sourceEntityDeveloperName).toBe(dataDlo);
  });

  it("excludes the PR_ profile sibling even on an exact token match", async () => {
    // Both DLOs embed the full token "Feed"; the data DLO (non-PR_) wins.
    const dataDlo = "Str_Ingest_Feed_H1__dll";
    const prDlo = "PR_Str_Ingest_Feed_H2__dll";
    const ctx = resolveCtx(dataDlo, [{ name: prDlo }, { name: dataDlo }]);
    const out = await MappingResource.create(ctx, props("Feed__dll"));
    expect(out.sourceEntityDeveloperName).toBe(dataDlo);
  });

  it("falls back to the derived name when no unambiguous data DLO matches", async () => {
    // Two non-PR_ candidates share the prefix → ambiguous → don't guess; the
    // derived name is returned and the (mocked-ready) poll lets create proceed.
    const derived = "Feed__dll";
    const ctx = mockCtx();
    (ctx.client.dataLakeObjects.get as ReturnType<typeof vi.fn>).mockResolvedValue({
      fields: [{ developerName: "Id__c" }],
    });
    (
      ctx.client.dataLakeObjects as unknown as { list: ReturnType<typeof vi.fn> }
    ).list = vi
      .fn()
      .mockResolvedValue({ dataLakeObjects: [{ name: "A_Feed_x__dll" }, { name: "B_Feed_y__dll" }] });
    (ctx.client.dataModelObjects.createMappings as ReturnType<typeof vi.fn>).mockResolvedValue({
      developerName: "map1",
      sourceEntityDeveloperName: derived,
      targetEntityDeveloperName: "Y__dlm",
    });
    const out = await MappingResource.create(ctx, props(derived));
    expect(out.sourceEntityDeveloperName).toBe(derived);
  });
});

describe("MappingResource.create (DLO-never-materialized timeout message)", () => {
  it("rethrows the poll timeout as actionable provisioning-lag / re-run guidance", async () => {
    vi.useFakeTimers();
    try {
      const ctx = mockCtx();
      // Derived name resolves (fast path) but the DLO never exposes fields —
      // a provisioning lag. The readiness poll must time out. (NOT a
      // never-ingested condition: afd360 connectors declare the DLO schema up
      // front, so fields appear at stream-create — a live run corrected the
      // original "push data first" framing on 2026-10-02.)
      (ctx.client.dataLakeObjects.get as ReturnType<typeof vi.fn>).mockResolvedValue({
        fields: [],
      });
      const p = MappingResource.create(ctx, {
        sourceDloName: "X__dll",
        targetDmoName: "Y__dlm",
        dataSpace: "default",
        fieldMappings: [{ source: "Id__c", target: "Id__c" }],
      });
      const assertion = expect(p).rejects.toThrow(/provisioning lag|Re-run `afd360 deploy`/);
      // Drive the 180s poll budget to exhaustion under fake timers.
      await vi.advanceTimersByTimeAsync(200_000);
      await assertion;
      // The opaque poll message must NOT be what surfaces.
      await expect(p).rejects.not.toThrow(/pollUntil timed out/);
      // And the retired "push data / first ingest" directive must be gone.
      await expect(p).rejects.not.toThrow(/ingest/);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("MappingResource.delete (quirk B3 — cascade from DMO)", () => {
  it("is a no-op — does not call the API", async () => {
    const ctx = mockCtx();
    // No delete method mocked; if the resource tries to call one, the test fails.
    await MappingResource.delete(ctx, "any::id::here::X");
    // Sanity: confirm nothing was spied into existence
    expect(ctx.client.dataModelObjects).not.toHaveProperty("deleteMappings");
  });
});

describe("MappingResource.create Day-2 field reconciliation (FL-1 wire-cassette regression)", () => {
  it("reconciles missing field mappings via PATCH when DUPLICATE_DLO_TO_DMO_MAPPING fires on Day-2 edit", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          developerName: "ar_sc01_map_Dmo",
          fieldMappings: [
            { sourceFieldDeveloperName: "EventId__c", targetFieldDeveloperName: "EventId__c" },
            { sourceFieldDeveloperName: "Title__c", targetFieldDeveloperName: "Title__c" },
            { sourceFieldDeveloperName: "Severity__c", targetFieldDeveloperName: "Severity__c" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    try {
      const ctx = mockCtx();
      (ctx.client.dataLakeObjects.get as ReturnType<typeof vi.fn>).mockResolvedValue({
        fields: [{ name: "EventId__c" }, { name: "Title__c" }, { name: "Severity__c" }],
      });
      // Recorded SC-01 wire error on Day-2 recreate (Mapping.delete is a no-op)
      (ctx.client.dataModelObjects.createMappings as ReturnType<typeof vi.fn>).mockRejectedValue({
        status: 400,
        body: [
          {
            errorCode: "DUPLICATE_ARGUMENT_VALUE",
            message:
              "ObjectSourceTargetMapObject::saveHook_Validate ErrorCode: DUPLICATE_DLO_TO_DMO_MAPPING. Insert validation failed",
          },
        ],
      });
      // First GET shows only the original 2 fields (Severity__c missing); second GET (after PATCH) shows all 3
      (ctx.client.dataModelObjects.listMappings as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce({
          objectSourceTargetMaps: [
            {
              developerName: "ar_sc01_map_Dmo",
              sourceEntityDeveloperName: "X__dll",
              targetEntityDeveloperName: "Y__dlm",
              fieldMappings: [
                { sourceFieldDeveloperName: "EventId__c", targetFieldDeveloperName: "EventId__c" },
                { sourceFieldDeveloperName: "Title__c", targetFieldDeveloperName: "Title__c" },
              ],
            },
          ],
        })
        .mockResolvedValueOnce({
          objectSourceTargetMaps: [
            {
              developerName: "ar_sc01_map_Dmo",
              sourceEntityDeveloperName: "X__dll",
              targetEntityDeveloperName: "Y__dlm",
              fieldMappings: [
                { sourceFieldDeveloperName: "EventId__c", targetFieldDeveloperName: "EventId__c" },
                { sourceFieldDeveloperName: "Title__c", targetFieldDeveloperName: "Title__c" },
                { sourceFieldDeveloperName: "Severity__c", targetFieldDeveloperName: "Severity__c" },
              ],
            },
          ],
        });

      const out = await MappingResource.create(ctx, {
        sourceDloName: "X__dll",
        targetDmoName: "Y__dlm",
        dataSpace: "default",
        fieldMappings: [
          { source: "EventId__c", target: "EventId__c" },
          { source: "Title__c", target: "Title__c" },
          { source: "Severity__c", target: "Severity__c" },
        ],
      });

      expect(out.developerName).toBe("ar_sc01_map_Dmo");
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [calledUrl, calledInit] = fetchSpy.mock.calls[0]!;
      expect(String(calledUrl)).toContain(
        "/ssot/data-model-object-mappings/ar_sc01_map_Dmo/field-mappings/Severity__c_fieldmap_Severity__c?dataspace=default",
      );
      expect(calledInit?.method).toBe("PATCH");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("throws loudly instead of silently dropping edits if GET read-back after PATCH still lacks authored fields", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ developerName: "ar_sc01_map_Dmo" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    try {
      const ctx = mockCtx();
      (ctx.client.dataLakeObjects.get as ReturnType<typeof vi.fn>).mockResolvedValue({
        fields: [{ name: "EventId__c" }, { name: "Severity__c" }],
      });
      (ctx.client.dataModelObjects.createMappings as ReturnType<typeof vi.fn>).mockRejectedValue({
        status: 400,
        body: { errorCode: "DUPLICATE_DLO_TO_DMO_MAPPING", message: "already exists" },
      });
      // Both before and after GET lack Severity__c (simulating a silent-200 drop)
      (ctx.client.dataModelObjects.listMappings as ReturnType<typeof vi.fn>).mockResolvedValue({
        objectSourceTargetMaps: [
          {
            developerName: "ar_sc01_map_Dmo",
            sourceEntityDeveloperName: "X__dll",
            targetEntityDeveloperName: "Y__dlm",
            fieldMappings: [
              { sourceFieldDeveloperName: "EventId__c", targetFieldDeveloperName: "EventId__c" },
            ],
          },
        ],
      });

      await expect(
        MappingResource.create(ctx, {
          sourceDloName: "X__dll",
          targetDmoName: "Y__dlm",
          dataSpace: "default",
          fieldMappings: [
            { source: "EventId__c", target: "EventId__c" },
            { source: "Severity__c", target: "Severity__c" },
          ],
        }),
      ).rejects.toThrow(/Severity__c/);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("fails closed when existing.fieldMappings is absent on DUPLICATE_DLO_TO_DMO_MAPPING", async () => {
    const ctx = mockCtx();
    (ctx.client.dataLakeObjects.get as ReturnType<typeof vi.fn>).mockResolvedValue({
      fields: [{ name: "EventId__c" }],
    });
    (ctx.client.dataModelObjects.createMappings as ReturnType<typeof vi.fn>).mockRejectedValue({
      status: 400,
      body: { errorCode: "DUPLICATE_DLO_TO_DMO_MAPPING", message: "already exists" },
    });
    (ctx.client.dataModelObjects.listMappings as ReturnType<typeof vi.fn>).mockResolvedValue({
      objectSourceTargetMaps: [
        {
          developerName: "ar_sc01_map_Dmo",
          sourceEntityDeveloperName: "X__dll",
          targetEntityDeveloperName: "Y__dlm",
          // fieldMappings intentionally omitted
        },
      ],
    });

    await expect(
      MappingResource.create(ctx, {
        sourceDloName: "X__dll",
        targetDmoName: "Y__dlm",
        dataSpace: "default",
        fieldMappings: [{ source: "EventId__c", target: "EventId__c" }],
      }),
    ).rejects.toThrow(/did not return fieldMappings/i);
  });

  it("fails closed when drift is detected but existing.output.developerName is empty", async () => {
    const ctx = mockCtx();
    (ctx.client.dataLakeObjects.get as ReturnType<typeof vi.fn>).mockResolvedValue({
      fields: [{ name: "EventId__c" }, { name: "Severity__c" }],
    });
    (ctx.client.dataModelObjects.createMappings as ReturnType<typeof vi.fn>).mockRejectedValue({
      status: 400,
      body: { errorCode: "DUPLICATE_DLO_TO_DMO_MAPPING", message: "already exists" },
    });
    (ctx.client.dataModelObjects.listMappings as ReturnType<typeof vi.fn>).mockResolvedValue({
      objectSourceTargetMaps: [
        {
          developerName: "",
          sourceEntityDeveloperName: "X__dll",
          targetEntityDeveloperName: "Y__dlm",
          fieldMappings: [
            { sourceFieldDeveloperName: "EventId__c", targetFieldDeveloperName: "EventId__c" },
          ],
        },
      ],
    });

    await expect(
      MappingResource.create(ctx, {
        sourceDloName: "X__dll",
        targetDmoName: "Y__dlm",
        dataSpace: "default",
        fieldMappings: [
          { source: "EventId__c", target: "EventId__c" },
          { source: "Severity__c", target: "Severity__c" },
        ],
      }),
    ).rejects.toThrow(/no developerName/i);
  });

  it("reconciles multiple simultaneous added fields in one PATCH while preserving platform system mappings", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ developerName: "map_multi" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    try {
      const ctx = mockCtx();
      (ctx.client.dataLakeObjects.get as ReturnType<typeof vi.fn>).mockResolvedValue({
        fields: [{ name: "Id__c" }, { name: "FieldA__c" }, { name: "FieldB__c" }, { name: "FieldC__c" }],
      });
      (ctx.client.dataModelObjects.createMappings as ReturnType<typeof vi.fn>).mockRejectedValue({
        status: 400,
        body: { errorCode: "DUPLICATE_DLO_TO_DMO_MAPPING", message: "already exists" },
      });
      (ctx.client.dataModelObjects.listMappings as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce({
          objectSourceTargetMaps: [
            {
              developerName: "map_multi",
              sourceEntityDeveloperName: "X__dll",
              targetEntityDeveloperName: "Y__dlm",
              fieldMappings: [
                { developerName: "DataSource__c_fieldmap_DataSource__c", sourceFieldDeveloperName: "DataSource__c", targetFieldDeveloperName: "DataSource__c" },
                { developerName: "KQ_Id__c_fieldmap_KQ_Id__c", sourceFieldDeveloperName: "KQ_Id__c", targetFieldDeveloperName: "KQ_Id__c" },
                { developerName: "Id__c_fieldmap_Id__c", sourceFieldDeveloperName: "Id__c", targetFieldDeveloperName: "Id__c" },
                { developerName: "FieldA__c_fieldmap_FieldA__c", sourceFieldDeveloperName: "FieldA__c", targetFieldDeveloperName: "FieldA__c" },
              ],
            },
          ],
        })
        .mockResolvedValueOnce({
          objectSourceTargetMaps: [
            {
              developerName: "map_multi",
              sourceEntityDeveloperName: "X__dll",
              targetEntityDeveloperName: "Y__dlm",
              fieldMappings: [
                { developerName: "DataSource__c_fieldmap_DataSource__c", sourceFieldDeveloperName: "DataSource__c", targetFieldDeveloperName: "DataSource__c" },
                { developerName: "KQ_Id__c_fieldmap_KQ_Id__c", sourceFieldDeveloperName: "KQ_Id__c", targetFieldDeveloperName: "KQ_Id__c" },
                { developerName: "Id__c_fieldmap_Id__c", sourceFieldDeveloperName: "Id__c", targetFieldDeveloperName: "Id__c" },
                { developerName: "FieldA__c_fieldmap_FieldA__c", sourceFieldDeveloperName: "FieldA__c", targetFieldDeveloperName: "FieldA__c" },
                { developerName: "FieldB__c_fieldmap_FieldB__c", sourceFieldDeveloperName: "FieldB__c", targetFieldDeveloperName: "FieldB__c" },
                { developerName: "FieldC__c_fieldmap_FieldC__c", sourceFieldDeveloperName: "FieldC__c", targetFieldDeveloperName: "FieldC__c" },
              ],
            },
          ],
        });

      const out = await MappingResource.create(ctx, {
        sourceDloName: "X__dll",
        targetDmoName: "Y__dlm",
        dataSpace: "default",
        fieldMappings: [
          { source: "Id__c", target: "Id__c" },
          { source: "FieldA__c", target: "FieldA__c" },
          { source: "FieldB__c", target: "FieldB__c" },
          { source: "FieldC__c", target: "FieldC__c" },
        ],
      });

      expect(out.developerName).toBe("map_multi");
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [calledUrl, calledInit] = fetchSpy.mock.calls[0]!;
      expect(calledInit?.method).toBe("PATCH");
      expect(String(calledUrl)).toContain("/field-mappings/FieldB__c_fieldmap_FieldB__c?dataspace=default");
      const sentBody = JSON.parse(String(calledInit?.body)) as { fieldMapping: unknown[] };
      expect(sentBody.fieldMapping).toHaveLength(4);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("removes stale user-authored field mappings via DELETE and verifies equivalence on read-back", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(null, { status: 204 }),
    );
    try {
      const ctx = mockCtx();
      (ctx.client.dataLakeObjects.get as ReturnType<typeof vi.fn>).mockResolvedValue({
        fields: [{ name: "Id__c" }, { name: "FieldA__c" }],
      });
      (ctx.client.dataModelObjects.createMappings as ReturnType<typeof vi.fn>).mockRejectedValue({
        status: 400,
        body: { errorCode: "DUPLICATE_DLO_TO_DMO_MAPPING", message: "already exists" },
      });
      (ctx.client.dataModelObjects.listMappings as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce({
          objectSourceTargetMaps: [
            {
              developerName: "map_rm",
              sourceEntityDeveloperName: "X__dll",
              targetEntityDeveloperName: "Y__dlm",
              fieldMappings: [
                { developerName: "DataSource__c_fieldmap_DataSource__c", sourceFieldDeveloperName: "DataSource__c", targetFieldDeveloperName: "DataSource__c" },
                { developerName: "Id__c_fieldmap_Id__c", sourceFieldDeveloperName: "Id__c", targetFieldDeveloperName: "Id__c" },
                { developerName: "FieldA__c_fieldmap_FieldA__c", sourceFieldDeveloperName: "FieldA__c", targetFieldDeveloperName: "FieldA__c" },
                { developerName: "FieldC__c_fieldmap_FieldC__c", sourceFieldDeveloperName: "FieldC__c", targetFieldDeveloperName: "FieldC__c" },
              ],
            },
          ],
        })
        .mockResolvedValueOnce({
          objectSourceTargetMaps: [
            {
              developerName: "map_rm",
              sourceEntityDeveloperName: "X__dll",
              targetEntityDeveloperName: "Y__dlm",
              fieldMappings: [
                { developerName: "DataSource__c_fieldmap_DataSource__c", sourceFieldDeveloperName: "DataSource__c", targetFieldDeveloperName: "DataSource__c" },
                { developerName: "Id__c_fieldmap_Id__c", sourceFieldDeveloperName: "Id__c", targetFieldDeveloperName: "Id__c" },
                { developerName: "FieldA__c_fieldmap_FieldA__c", sourceFieldDeveloperName: "FieldA__c", targetFieldDeveloperName: "FieldA__c" },
              ],
            },
          ],
        });

      const out = await MappingResource.create(ctx, {
        sourceDloName: "X__dll",
        targetDmoName: "Y__dlm",
        dataSpace: "default",
        fieldMappings: [
          { source: "Id__c", target: "Id__c" },
          { source: "FieldA__c", target: "FieldA__c" },
        ],
      });

      expect(out.developerName).toBe("map_rm");
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [calledUrl, calledInit] = fetchSpy.mock.calls[0]!;
      expect(calledInit?.method).toBe("DELETE");
      expect(String(calledUrl)).toContain(
        "/ssot/data-model-object-mappings/map_rm/field-mappings/FieldC__c_fieldmap_FieldC__c?dataspace=default",
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("retargets a field mapping via PATCH (add new target) + DELETE (remove old target) and fails if stale remains", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ developerName: "map_rep" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    try {
      const ctx = mockCtx();
      (ctx.client.dataLakeObjects.get as ReturnType<typeof vi.fn>).mockResolvedValue({
        fields: [{ name: "Id__c" }, { name: "FieldB__c" }],
      });
      (ctx.client.dataModelObjects.createMappings as ReturnType<typeof vi.fn>).mockRejectedValue({
        status: 400,
        body: { errorCode: "DUPLICATE_DLO_TO_DMO_MAPPING", message: "already exists" },
      });
      (ctx.client.dataModelObjects.listMappings as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce({
          objectSourceTargetMaps: [
            {
              developerName: "map_rep",
              sourceEntityDeveloperName: "X__dll",
              targetEntityDeveloperName: "Y__dlm",
              fieldMappings: [
                { developerName: "Id__c_fieldmap_Id__c", sourceFieldDeveloperName: "Id__c", targetFieldDeveloperName: "Id__c" },
                { developerName: "FieldB__c_fieldmap_FieldB__c", sourceFieldDeveloperName: "FieldB__c", targetFieldDeveloperName: "FieldB__c" },
              ],
            },
          ],
        })
        .mockResolvedValueOnce({
          objectSourceTargetMaps: [
            {
              developerName: "map_rep",
              sourceEntityDeveloperName: "X__dll",
              targetEntityDeveloperName: "Y__dlm",
              fieldMappings: [
                { developerName: "Id__c_fieldmap_Id__c", sourceFieldDeveloperName: "Id__c", targetFieldDeveloperName: "Id__c" },
                { developerName: "FieldB__c_fieldmap_AltTarget__c", sourceFieldDeveloperName: "FieldB__c", targetFieldDeveloperName: "AltTarget__c" },
              ],
            },
          ],
        });

      const out = await MappingResource.create(ctx, {
        sourceDloName: "X__dll",
        targetDmoName: "Y__dlm",
        dataSpace: "default",
        fieldMappings: [
          { source: "Id__c", target: "Id__c" },
          { source: "FieldB__c", target: "AltTarget__c" },
        ],
      });

      expect(out.developerName).toBe("map_rep");
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(fetchSpy.mock.calls[0]![1]?.method).toBe("PATCH");
      expect(String(fetchSpy.mock.calls[0]![0])).toContain("FieldB__c_fieldmap_AltTarget__c");
      expect(fetchSpy.mock.calls[1]![1]?.method).toBe("DELETE");
      expect(String(fetchSpy.mock.calls[1]![0])).toContain("FieldB__c_fieldmap_FieldB__c");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("throws loudly if a stale field mapping still remains on GET read-back after DELETE", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(null, { status: 204 }),
    );
    try {
      const ctx = mockCtx();
      (ctx.client.dataLakeObjects.get as ReturnType<typeof vi.fn>).mockResolvedValue({
        fields: [{ name: "Id__c" }],
      });
      (ctx.client.dataModelObjects.createMappings as ReturnType<typeof vi.fn>).mockRejectedValue({
        status: 400,
        body: { errorCode: "DUPLICATE_DLO_TO_DMO_MAPPING", message: "already exists" },
      });
      // Both before and after GET still include FieldC__c
      (ctx.client.dataModelObjects.listMappings as ReturnType<typeof vi.fn>).mockResolvedValue({
        objectSourceTargetMaps: [
          {
            developerName: "map_stale",
            sourceEntityDeveloperName: "X__dll",
            targetEntityDeveloperName: "Y__dlm",
            fieldMappings: [
              { developerName: "Id__c_fieldmap_Id__c", sourceFieldDeveloperName: "Id__c", targetFieldDeveloperName: "Id__c" },
              { developerName: "FieldC__c_fieldmap_FieldC__c", sourceFieldDeveloperName: "FieldC__c", targetFieldDeveloperName: "FieldC__c" },
            ],
          },
        ],
      });

      await expect(
        MappingResource.create(ctx, {
          sourceDloName: "X__dll",
          targetDmoName: "Y__dlm",
          dataSpace: "default",
          fieldMappings: [{ source: "Id__c", target: "Id__c" }],
        }),
      ).rejects.toThrow(/stale live field mapping.*FieldC__c/i);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe("MappingResource.create DLO pagination (FL-2 regression)", () => {
  it("paginates dataLakeObjects via listAll() past page 1 when resolving IngestApi DLO names", async () => {
    const dataDlo = "IngConn_Feed_90630722__dll";
    const ctx = mockCtx();
    (ctx.client.dataLakeObjects.get as ReturnType<typeof vi.fn>).mockImplementation(
      async (name: string) => {
        if (name === dataDlo) return { fields: [{ name: "Id__c" }] };
        throw { status: 404 };
      },
    );
    // Simulate a server whose first page only has unrelated DLOs; our target is yielded on page 2 by listAll()
    const listAll = vi.fn().mockImplementation(async function* () {
      for (let i = 0; i < 12; i++) yield { name: `OtherDlo_${i}__dll` };
      yield { name: dataDlo };
    });
    (ctx.client.dataLakeObjects as unknown as { listAll: typeof listAll; list: ReturnType<typeof vi.fn> }).listAll = listAll;
    (ctx.client.dataLakeObjects as unknown as { list: ReturnType<typeof vi.fn> }).list = vi.fn().mockResolvedValue({
      dataLakeObjects: [{ name: "OtherDlo_0__dll" }],
    });
    (ctx.client.dataModelObjects.createMappings as ReturnType<typeof vi.fn>).mockResolvedValue({
      developerName: "map_p2",
      sourceEntityDeveloperName: dataDlo,
      targetEntityDeveloperName: "Y__dlm",
    });

    const out = await MappingResource.create(ctx, {
      sourceDloName: "Feed__dll",
      targetDmoName: "Y__dlm",
      dataSpace: "default",
      fieldMappings: [{ source: "Id__c", target: "Id__c" }],
    });
    expect(listAll).toHaveBeenCalledTimes(1);
    expect(out.sourceEntityDeveloperName).toBe(dataDlo);
  });
});

