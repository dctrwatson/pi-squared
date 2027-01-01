import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { JsonObject, Tool } from "@earendil-works/pi-ai";
import { validateToolArguments } from "@earendil-works/pi-ai";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { createAskUserTool, normalizeAskUserInput } from "../../extensions/agent-tools/ask-user.ts";
import { createAgentBashTool, normalizeInput as normalizeBashInput } from "../../extensions/agent-tools/bash.ts";
import { createAgentBashJobTool } from "../../extensions/agent-tools/bash-job.ts";
import { BashJobRegistry } from "../../extensions/agent-tools/bash-jobs.ts";
import { BashProcessOwner } from "../../extensions/agent-tools/bash-process.ts";
import { createAgentGhTool } from "../../extensions/agent-tools/gh.ts";
import { createAgentGitTool } from "../../extensions/agent-tools/git.ts";
import { omitNullOptionalFields } from "../../extensions/agent-tools/optional-input.ts";
import type { ProcessArtifact } from "../../extensions/agent-tools/process-artifacts.ts";
import { createAgentReadTool } from "../../extensions/agent-tools/read.ts";
import { createAgentFindTool, createAgentGrepTool } from "../../extensions/agent-tools/search.ts";
import { createAgentWebSearchTool } from "../../extensions/agent-tools/web-search.ts";

type Input = Record<string, unknown>;

interface Details {
  ok: boolean;
  error?: { code: string };
  duration_ms?: number;
  artifact?: unknown;
}

interface InputTool
  extends Tool<{
    properties: Record<string, object>;
    required?: readonly string[];
    additionalProperties?: boolean;
  }> {
  prepareArguments?(input: unknown): JsonObject;
  execute(
    id: string,
    input: unknown,
    signal: AbortSignal | undefined,
    onUpdate: undefined,
    context: ExtensionToolContext,
  ): Promise<AgentToolResult<Details>>;
}

interface Fixture {
  directory: string;
  rg: string;
  onArtifactCreated: (artifact: ProcessArtifact) => void;
}

interface ToolCase {
  tool: InputTool;
  required: string;
  base: Input;
  fields: readonly (readonly [field: string, valid: unknown, invalid: unknown, base?: Input])[];
}

function context(cwd: string): ExtensionToolContext {
  // Supply only the context these tests need. No model is available for network work.
  return {
    cwd,
    mode: "print",
    sessionManager: { getSessionId: () => "input-test", getSessionFile: () => undefined },
    modelRegistry: { getAvailable: () => [] },
  } as unknown as ExtensionToolContext;
}

async function withDirectory(callback: (fixture: Fixture) => Promise<void>): Promise<void> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "pi-agent-input-test-")));
  const artifacts: string[] = [];
  const originalPath = process.env.PATH;
  try {
    await mkdir(join(directory, "nested"));
    await writeFile(join(directory, "source"), "one\ntwo\n");
    for (const name of ["git", "gh"]) {
      await writeFile(join(directory, name), '#!/bin/sh\nprintf "cwd=%s\\n" "$PWD"\nprintf "arg=<%s>\\n" "$@"\ncat\n', {
        mode: 0o700,
      });
    }
    const rg = join(directory, "rg");
    await writeFile(rg, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    process.env.PATH = `${directory}${delimiter}${originalPath ?? ""}`;
    const onArtifactCreated = (artifact: ProcessArtifact) => {
      artifacts.push(artifact.directory);
    };
    await callback({ directory, rg, onArtifactCreated });
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    await Promise.all(artifacts.map((path) => rm(path, { recursive: true, force: true })));
    await rm(directory, { recursive: true, force: true });
  }
}

function prepare(tool: InputTool, input: unknown): JsonObject {
  assert.ok(tool.prepareArguments, `${tool.name} must prepare raw arguments`);
  return tool.prepareArguments(input);
}

function validate(tool: InputTool, args: JsonObject): unknown {
  return validateToolArguments(tool, { type: "toolCall", id: "input-test", name: tool.name, arguments: args });
}

function execute(tool: InputTool, input: unknown, directory: string, signal?: AbortSignal) {
  return tool.execute("input-test", input, signal, undefined, context(directory));
}

const fixtureErrors: Readonly<Partial<Record<string, string>>> = {
  ask_user: "UI_UNAVAILABLE",
  bash_job: "JOB_NOT_FOUND",
  web_search: "MODEL_UNAVAILABLE",
};

function assertOutcome(result: AgentToolResult<Details>, error?: string): void {
  assert.equal(result.details.error?.code, error, JSON.stringify(result));
  assert.equal(result.details.ok, error === undefined, JSON.stringify(result));
}

async function assertAccepted(tool: InputTool, input: Input, directory: string): Promise<void> {
  // These process tools report cancellation after input validation and before launch.
  const cancelled = ["bash", "git", "gh"].includes(tool.name);
  const result = await execute(tool, input, directory, cancelled ? AbortSignal.abort() : undefined);
  assertOutcome(result, cancelled ? "CANCELLED" : fixtureErrors[tool.name]);
}

function comparableResult(result: AgentToolResult<Details>): AgentToolResult<Details> {
  const copy = structuredClone(result);
  const duration = /duration_ms=\d+/;
  if (copy.details.duration_ms !== undefined) {
    delete copy.details.duration_ms;
    delete copy.details.artifact;
    const first = copy.content[0];
    if (first?.type === "text") first.text = first.text.replace(duration, "duration_ms=0");
  }
  const structured = copy.structuredContent;
  if (isRecord(structured) && isRecord(structured.details) && typeof structured.details.duration_ms === "number") {
    delete structured.details.duration_ms;
    if (typeof structured.preview === "string")
      structured.preview = structured.preview.replace(duration, "duration_ms=0");
  }
  return copy;
}

function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null && !Array.isArray(input);
}

const option = { id: "first", label: " First " };

function cases({ rg, onArtifactCreated }: Fixture): ToolCase[] {
  const readBytes = { path: "source", mode: "bytes" };
  const jobOutput = { action: "output", job_id: "job_test" };
  const choices = { prompt: "Choose", options: [option] };
  return [
    {
      tool: createAgentReadTool(),
      required: "path",
      base: { path: "source" },
      fields: [
        ["mode", "lines", "invalid"],
        ["start_line", 1, "10"],
        ["max_lines", 1, "10"],
        ["ranges", [{ start_line: 1, end_line: 2 }], [{ start_line: 1, end_line: "2" }]],
        ["tail_lines", 2, "2"],
        ["show_line_numbers", true, 1],
        ["structured", true, "true"],
        ["max_bytes", 10, "10"],
        ["start_byte", 0, "10", readBytes],
        ["encoding", "base64", "invalid", readBytes],
      ],
    },
    {
      tool: createAgentBashTool({ onArtifactCreated }),
      required: "command",
      base: { command: "printf ok" },
      fields: [
        ["cwd", "nested", 1],
        ["timeout_seconds", 1.25, "10"],
        ["background", false, 1],
        ["max_output_bytes", 2048, "2048"],
      ],
    },
    {
      tool: createAgentBashJobTool(new BashJobRegistry(new BashProcessOwner(), "input-test")),
      required: "job_id",
      base: { action: "status", job_id: "job_test" },
      fields: [
        ["wait_seconds", 0.125, "1", { action: "wait", job_id: "job_test" }],
        ["stream", "stderr", "invalid", jobOutput],
        ["start_byte", 0, "0", jobOutput],
        ["max_bytes", 2048, "2048", jobOutput],
        ["encoding", "base64", "invalid", jobOutput],
      ],
    },
    ...[createAgentGitTool, createAgentGhTool].map((factory) => ({
      tool: factory({ onArtifactCreated }),
      required: "args",
      base: { args: [" inspect "] },
      fields: [
        ["cwd", "nested", 1],
        ["stdin", " exact\ntext ", 1],
        ["timeout_seconds", 1.25, "10"],
        ["max_output_bytes", 2048, "2048"],
      ] as const,
    })),
    {
      tool: createAgentFindTool({
        onArtifactCreated,
        operations: { exists: () => true, glob: async () => ["source"] },
      }),
      required: "pattern",
      base: { pattern: " * " },
      fields: [
        ["path", "nested", 1],
        ["include_ignored", true, 1],
        ["limit", 10, "10"],
        ["max_depth", 1, "1"],
      ],
    },
    {
      tool: createAgentGrepTool({ executable: rg, onArtifactCreated }),
      required: "pattern",
      base: { pattern: " target " },
      fields: [
        ["path", "nested", 1],
        ["glob", " *.ts ", 1],
        ["ignore_case", true, 1],
        ["literal", true, 1],
        ["mode", "files", "invalid"],
        ["include_ignored", true, 1],
        ["context", 10, "10"],
        ["limit", 10, "10"],
      ],
    },
    { tool: createAgentWebSearchTool(), required: "query", base: { query: " exact query " }, fields: [] },
    {
      tool: createAskUserTool(),
      required: "prompt",
      base: { prompt: " exact question " },
      fields: [
        ["options", [option], {}],
        ["multiple", true, 1, choices],
        ["allow_other", false, 1, choices],
        ["placeholder", " exact hint ", 1],
      ],
    },
  ];
}

async function assertInvalid(tool: InputTool, input: unknown, directory: string): Promise<void> {
  const original = structuredClone(input);
  assert.throws(() => prepare(tool, input), `${tool.name} preparation must reject ${JSON.stringify(input)}`);
  const result = await execute(tool, input, directory);
  assertOutcome(result, "INVALID_INPUT");
  assert.deepEqual(input, original);
}

test("the optional-null helper copies only listed null fields", () => {
  const input = { optional: null, omitted: undefined, required: null, surprise: null };
  const original = structuredClone(input);
  const copied = omitNullOptionalFields(input, ["optional", "omitted"]);
  assert.deepEqual(copied, { omitted: undefined, required: null, surprise: null });
  assert.notEqual(copied, input);
  assert.deepEqual(input, original);
});

test("all optional fields use the same omission defaults without conversion or mutation", async (t) => {
  await withDirectory(async (fixture) => {
    for (const { tool, base, fields } of cases(fixture)) {
      assert.deepEqual(
        new Set(fields.map(([field]) => field)),
        new Set(Object.keys(tool.parameters.properties).filter((field) => !tool.parameters.required?.includes(field))),
      );
      const omissionGroups = new Map<Input, string[]>();
      for (const [field, valid, invalid, fieldBase = base] of fields) {
        const group = omissionGroups.get(fieldBase);
        if (group) group.push(field);
        else omissionGroups.set(fieldBase, [field]);
        await t.test(`${tool.name}.${field}`, async () => {
          for (const absent of [undefined, null]) {
            const input = { ...structuredClone(fieldBase), [field]: absent };
            const original = structuredClone(input);
            const prepared = prepare(tool, input);
            assert.deepEqual(prepared, fieldBase);
            assert.deepEqual(validate(tool, prepared), fieldBase);
            assert.deepEqual(input, original);
          }
          const input = { ...structuredClone(fieldBase), [field]: structuredClone(valid) };
          const original = structuredClone(input);
          const prepared = prepare(tool, input);
          assert.notEqual(prepared, input);
          assert.deepEqual(prepared, original);
          assert.deepEqual(validate(tool, prepared), original);
          await assertAccepted(tool, input, fixture.directory);
          assert.deepEqual(input, original);
          await assertInvalid(tool, { ...fieldBase, [field]: invalid }, fixture.directory);
          for (const badType of [[], {}, true, 1]) {
            if (typeof badType !== typeof valid || Array.isArray(badType) !== Array.isArray(valid)) {
              await assertInvalid(tool, { ...fieldBase, [field]: badType }, fixture.directory);
            }
          }
        });
      }
      // Run one omitted-value comparison per mode or action, not one process per field.
      for (const [fieldBase, group] of omissionGroups) {
        await t.test(`${tool.name} omits ${group.join(", ")} during execution`, async () => {
          const result = await execute(tool, fieldBase, fixture.directory);
          assertOutcome(result, fixtureErrors[tool.name]);
          const executionDefault = comparableResult(result);
          for (const absent of [undefined, null]) {
            const input = {
              ...structuredClone(fieldBase),
              ...Object.fromEntries(group.map((field) => [field, absent])),
            };
            const original = structuredClone(input);
            assert.deepEqual(comparableResult(await execute(tool, input, fixture.directory)), executionDefault);
            assert.deepEqual(input, original);
          }
        });
      }
    }
  });
});

test("all tools reject invalid required inputs, unknown fields, and invalid raw objects", async (t) => {
  await withDirectory(async (fixture) => {
    for (const { tool, base, required } of cases(fixture)) {
      await t.test(tool.name, async () => {
        assert.equal(tool.parameters.additionalProperties, false);
        for (const invalid of [null, undefined, 1, true, {}, []]) {
          await assertInvalid(tool, { ...base, [required]: invalid }, fixture.directory);
        }
        for (const raw of [null, undefined, [], "input", 1, true]) {
          await assertInvalid(tool, raw, fixture.directory);
        }
        for (const unknown of ["surprise", ""]) {
          await assertInvalid(tool, { ...base, [unknown]: null }, fixture.directory);
          await assertInvalid(tool, { ...base, [unknown]: undefined }, fixture.directory);
        }
        assert.throws(() => validate(tool, { ...prepare(tool, base), surprise: null }));
        const input = structuredClone(base);
        const original = structuredClone(input);
        assert.deepEqual(validate(tool, prepare(tool, input)), original);
        await assertAccepted(tool, input, fixture.directory);
        assert.deepEqual(input, original);
        if (required === "args") {
          for (const args of ["inspect", [1], [null], ["inspect", {}], ["\0"]]) {
            await assertInvalid(tool, { args }, fixture.directory);
          }
        }
      });
    }
  });
});

test("integer schemas and execution guards enforce safe bounded integers", async (t) => {
  await withDirectory(async (fixture) => {
    for (const { tool, base } of cases(fixture)) {
      for (const [field, schema] of Object.entries(tool.parameters.properties)) {
        if (!isRecord(schema) || schema.type !== "integer") continue;
        const { minimum, maximum } = schema;
        assert.ok(typeof minimum === "number" && typeof maximum === "number");
        await t.test(`${tool.name}.${field}`, async () => {
          const fieldBase =
            tool.name === "bash_job"
              ? { ...base, action: "output" }
              : field === "start_byte"
                ? { path: "source", mode: "bytes" }
                : base;
          for (const invalid of [
            "10",
            1.5,
            Number.MAX_SAFE_INTEGER + 1,
            NaN,
            Infinity,
            -Infinity,
            minimum - 1,
            maximum + 1,
          ]) {
            await assertInvalid(tool, { ...fieldBase, [field]: invalid }, fixture.directory);
          }
          for (const valid of [minimum, maximum]) {
            const input = { ...fieldBase, [field]: valid };
            assert.deepEqual(validate(tool, prepare(tool, input)), input);
            if (tool.name === "read" && field === "max_bytes" && valid === 1) {
              assertOutcome(await execute(tool, input, fixture.directory), "LINE_TOO_LONG");
            } else {
              await assertAccepted(tool, input, fixture.directory);
            }
          }
        });
      }
    }
  });
});

test("seconds retain finite fractions from 0.1 through 3600", async () => {
  await withDirectory(async (fixture) => {
    for (const { tool, base } of cases(fixture)) {
      const schema = tool.parameters.properties.timeout_seconds;
      if (!schema) continue;
      assert.partialDeepStrictEqual(schema, {
        type: "number",
        minimum: 0.1,
        maximum: tool.name === "bash" ? 86400 : 3600,
      });
      for (const invalid of ["10", NaN, Infinity, -Infinity, 0, 0.099, 3600.1, Number.MAX_SAFE_INTEGER + 1]) {
        await assertInvalid(tool, { ...base, timeout_seconds: invalid }, fixture.directory);
      }
      for (const valid of [0.1, 0.125, 3600]) {
        const input = { ...base, timeout_seconds: valid };
        assert.deepEqual(validate(tool, prepare(tool, input)), input);
        await assertAccepted(tool, input, fixture.directory);
      }
    }
    assert.deepEqual(normalizeBashInput({ command: " true ", cwd: undefined, timeout_seconds: null }), {
      command: " true ",
      timeoutSeconds: 120,
      maxOutputBytes: 8192,
      background: false,
    });
    const bash = createAgentBashTool();
    for (const timeout_seconds of [3600.1, 86400]) {
      const input = { command: "true", background: true, timeout_seconds };
      assert.deepEqual(validate(bash, prepare(bash, input)), input);
      assert.equal((await execute(bash, input, fixture.directory)).details.error?.code, "CONTROL_UNAVAILABLE");
    }
    await assertInvalid(bash, { command: "true", background: true, timeout_seconds: 86400.1 }, fixture.directory);
    const backgroundBudget = { command: "true", background: true, max_output_bytes: 8192 };
    assert.deepEqual(validate(bash, prepare(bash, backgroundBudget)), backgroundBudget);
    assert.equal((await execute(bash, backgroundBudget, fixture.directory)).details.error?.code, "CONTROL_UNAVAILABLE");
  });
});

test("read uses enum schemas and ignores only inert mode-specific defaults", async () => {
  await withDirectory(async ({ directory }) => {
    const tool = createAgentReadTool();
    assert.deepEqual(
      tool.parameters.properties.mode.anyOf.map((choice) => choice.const),
      ["lines", "bytes"],
    );
    assert.deepEqual(
      tool.parameters.properties.encoding.anyOf.map((choice) => choice.const),
      ["utf8", "base64"],
    );
    for (const [field, minimum, maximum] of [
      ["start_line", 1, 2147483647],
      ["max_lines", 1, 2000],
      ["max_bytes", 1, 40960],
      ["start_byte", 0, Number.MAX_SAFE_INTEGER],
    ] as const) {
      assert.partialDeepStrictEqual(tool.parameters.properties[field], { type: "integer", minimum, maximum });
    }
    for (const input of [
      { path: "source", mode: "invalid" },
      { path: "source", mode: "bytes", encoding: "invalid" },
      { path: "source", start_byte: 1 },
      { path: "source", encoding: "base64" },
      { path: "source", mode: "bytes", start_line: 2 },
      { path: "source", mode: "bytes", max_lines: 1 },
      { path: "source", mode: "bytes", show_line_numbers: "false" },
      { path: "source", mode: "bytes", encoding: "base64", max_bytes: 30721 },
    ]) {
      await assertInvalid(tool, input, directory);
    }
    for (const input of [
      { path: "source", mode: "lines", start_byte: 0, encoding: "utf8" },
      { path: "source", mode: "bytes", start_line: 1, max_lines: 200, show_line_numbers: false },
      { path: "source", mode: "bytes", start_line: 1, max_lines: 200, show_line_numbers: true },
    ]) {
      const original = structuredClone(input);
      assert.deepEqual(validate(tool, prepare(tool, input)), original);
      const base = { path: "source", mode: input.mode };
      assert.deepEqual(await execute(tool, input, directory), await execute(tool, base, directory));
      assert.deepEqual(input, original);
    }
    for (const mode of ["lines", "bytes"]) {
      const base = { path: "source", mode };
      for (const absent of [undefined, null]) {
        const input = {
          ...base,
          start_line: absent,
          max_lines: absent,
          show_line_numbers: absent,
          max_bytes: absent,
          start_byte: absent,
          encoding: absent,
        };
        assert.deepEqual(validate(tool, prepare(tool, input)), base);
        assert.deepEqual(await execute(tool, input, directory), await execute(tool, base, directory));
      }
    }
  });
});

test("search limits and context have the specified schema bounds", () => {
  for (const tool of [createAgentFindTool(), createAgentGrepTool()]) {
    assert.partialDeepStrictEqual(tool.parameters.properties.limit, { minimum: 1, maximum: 2147483647 });
  }
  const contextSchema = createAgentGrepTool().parameters.properties.context;
  assert.partialDeepStrictEqual(contextSchema, { minimum: 0, maximum: 200 });
});

test("ask_user copies option objects and omits only optional descriptions", async () => {
  const tool = createAskUserTool();
  assert.partialDeepStrictEqual(tool.parameters.properties.options.items, { additionalProperties: false });
  assert.ok(tool.prepareArguments);
  const base = { prompt: " exact question ", options: [option] };
  const defaultResult = await execute(tool, base, process.cwd());
  for (const absent of [undefined, null]) {
    const input = { ...base, options: [{ ...option, description: absent }] };
    const original = structuredClone(input);
    const prepared = tool.prepareArguments(input);
    assert.deepEqual(prepared, base);
    assert.notEqual(prepared.options, input.options);
    assert.notEqual(prepared.options?.[0], input.options[0]);
    assert.deepEqual(validate(tool, prepared), base);
    assert.deepEqual(await execute(tool, input, process.cwd()), defaultResult);
    assert.deepEqual(input, original);
  }
  const input = { ...base, options: [{ ...option, description: " exact description " }] };
  const original = structuredClone(input);
  const prepared = tool.prepareArguments(input);
  const copied = prepared.options?.[0];
  assert.ok(copied);
  assert.notEqual(copied, input.options[0]);
  assert.deepEqual(validate(tool, prepared), original);
  assert.deepEqual(normalizeAskUserInput(input).options, original.options);
  await execute(tool, input, process.cwd());
  assert.deepEqual(input, original);
  copied.label = "Changed";
  assert.deepEqual(input, original);
  for (const invalid of [1, true, [], {}, " "]) {
    await assertInvalid(tool, { ...base, options: [{ ...option, description: invalid }] }, process.cwd());
  }
  for (const badOption of [
    { ...option, id: null },
    { ...option, label: null },
    { ...option, id: 1 },
    { ...option, label: 1 },
    { ...option, surprise: null },
    { ...option, "": null },
    null,
    1,
    [],
  ]) {
    await assertInvalid(tool, { ...base, options: [badOption] }, process.cwd());
  }
  assert.throws(() => validate(tool, { ...base, options: [{ ...option, surprise: null }] }));
});

test("ask_user keeps question rules with absent optional fields", async () => {
  const tool = createAskUserTool();
  for (const options of [undefined, null]) {
    for (const field of ["multiple", "allow_other"]) {
      for (const value of [true, false]) {
        await assertInvalid(tool, { prompt: "Choose", options, [field]: value }, process.cwd());
      }
    }
  }
  await assertInvalid(
    tool,
    { prompt: "Choose", options: [option], allow_other: false, placeholder: "other" },
    process.cwd(),
  );
  for (const absent of [undefined, null]) {
    assert.deepEqual(
      normalizeAskUserInput({
        prompt: " exact prompt ",
        options: absent,
        multiple: absent,
        allow_other: absent,
        placeholder: absent,
      }),
      { prompt: " exact prompt ", multiple: false, allowOther: true },
    );
    assert.deepEqual(
      normalizeAskUserInput({
        prompt: "Choose",
        options: [option],
        multiple: absent,
        allow_other: absent,
        placeholder: absent,
      }),
      { prompt: "Choose", options: [option], multiple: false, allowOther: true },
    );
  }
});

test("web_search rejects invalid input before model selection or network work", async () => {
  const tool = createAgentWebSearchTool();
  for (const input of [{ query: null }, { query: 1 }, { query: " " }, { query: "ok", surprise: null }]) {
    const result = await execute(tool, input, process.cwd());
    assert.equal(result.details.error?.code, "INVALID_INPUT");
  }
});
