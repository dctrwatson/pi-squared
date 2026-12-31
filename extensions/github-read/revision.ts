import { hash } from "node:crypto";
import { generateUnifiedPatch, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import { omitNullOptionalFields } from "../agent-tools/optional-input.ts";
import { readGitHubJson } from "./http.ts";
import { GitHubRequestError } from "./runner.ts";

const FILE_BYTES = 256 * 1024;
const RESPONSE_BYTES = 1024 * 1024;
const PAGE_BYTES = 16 * 1024;
const TEXT_LIMIT = 2_000;
const PATH_LIMIT = 100;
const COMPARE_LIMIT = 300;
const OWNER = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}$/;
const REPOSITORY = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/[a-zA-Z0-9._-]{1,100}$/;
const action = Type.Union([Type.Literal("file"), Type.Literal("paths"), Type.Literal("diff")]);
const revision = Type.String({ pattern: "^[0-9a-fA-F]{40}$", description: "Full GitHub commit SHA" });
const path = Type.String({ minLength: 1, maxLength: 512, description: "Exact relative Git path, not a glob" });
const parameters = Type.Object(
  {
    action,
    repository: Type.String({ pattern: REPOSITORY.source, description: "owner/repo on github.com" }),
    sha: revision,
    baseSha: Type.Optional(revision),
    path: Type.Optional(path),
    basePath: Type.Optional(Type.String({ ...path, description: "diff only. Earlier path, if different." })),
    startLine: Type.Optional(
      Type.Integer({ minimum: 1, maximum: FILE_BYTES + 1, description: "file only, instead of offset" }),
    ),
    offset: Type.Optional(
      Type.Integer({ minimum: 0, maximum: RESPONSE_BYTES, description: "From nextOffset; default 0" }),
    ),
    limit: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: TEXT_LIMIT,
        description: "Unicode code points (default 2000) or paths (default 50, max 100)",
      }),
    ),
  },
  { additionalProperties: false },
);
type Input = Static<typeof parameters>;

const source = Type.Object({ blobSha: revision, bytes: Type.Integer(), mode: Type.String() });
const change = Type.Object({ path, status: Type.String(), previousPath: Type.Optional(path) });
const page = {
  offset: Type.Integer(),
  total: Type.Integer(),
  nextOffset: Type.Union([Type.Integer(), Type.Null()]),
  coverage: Type.Union([Type.Literal("complete"), Type.Literal("page"), Type.Literal("gap")]),
};
const outputSchema = Type.Object(
  {
    ok: Type.Boolean(),
    tool: Type.Literal("github_revision"),
    action,
    repository: Type.String(),
    sha: revision,
    baseSha: Type.Optional(revision),
    observedAt: Type.String(),
    data: Type.Optional(
      Type.Union([
        Type.Object({
          ...page,
          path,
          file: source,
          basePath: Type.Optional(path),
          baseFile: Type.Optional(source),
          text: Type.String({ maxLength: TEXT_LIMIT }),
          startLine: Type.Integer(),
          startsMidLine: Type.Boolean(),
        }),
        Type.Object({
          ...page,
          items: Type.Array(change, { maxItems: PATH_LIMIT }),
          pathListSha256: Type.String(),
          gapReasons: Type.Array(Type.String()),
        }),
      ]),
    ),
    error: Type.Optional(Type.Object({ code: Type.String(), side: Type.Optional(Type.String()) })),
  },
  { additionalProperties: false },
);
type Output = Static<typeof outputSchema>;

function validPath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.isWellFormed() &&
    [...value].length <= 512 &&
    !/[\\\u0000-\u001f\u007f]/.test(value) &&
    value.split("/").every((part) => part !== "" && part !== "." && part !== ".." && part.toLowerCase() !== ".git")
  );
}

function prepare(raw: unknown, owners: ReadonlySet<string>): Input {
  const request = omitNullOptionalFields(raw, ["baseSha", "path", "basePath", "startLine", "offset", "limit"]);
  if (!Check(parameters, request))
    throw new TypeError("Invalid github_revision request. Use owner/repo and full commit SHAs.");
  const repository = request.repository.toLowerCase();
  const [owner, name] = repository.split("/");
  if (!owner || !owners.has(owner) || !name || name === "." || name === ".." || name.endsWith(".git")) {
    throw new TypeError("Repository outside the allowed GitHub source scope.");
  }
  if (
    (request.action === "file") !== (request.baseSha === undefined) ||
    (request.action === "paths"
      ? request.path !== undefined || (request.limit ?? 1) > PATH_LIMIT
      : !validPath(request.path)) ||
    (request.basePath !== undefined && (request.action !== "diff" || !validPath(request.basePath))) ||
    (request.startLine !== undefined && (request.action !== "file" || request.offset !== undefined))
  ) {
    throw new TypeError(
      "Use file with path; paths with baseSha and up to 100 rows; diff with path and baseSha. Only file accepts startLine instead of offset.",
    );
  }
  return {
    ...request,
    repository,
    sha: request.sha.toLowerCase(),
    ...(request.baseSha ? { baseSha: request.baseSha.toLowerCase() } : {}),
  };
}

class SourceGap extends Error {
  readonly side?: "base" | "target";
  constructor(code: string, side?: "base" | "target") {
    super(code);
    this.side = side;
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function windowFields(offset: number, count: number, total: number, gap = false) {
  if (offset > total) throw new SourceGap("offset_out_of_range");
  const nextOffset = offset + count < total ? offset + count : null;
  const coverage = gap ? "gap" : offset === 0 && nextOffset === null ? "complete" : "page";
  return { offset, total, nextOffset, coverage } as const;
}

// GitHub paginates commits, not files. Only the first page has paths. Discard all patches in gh.
async function paths(input: Input, signal?: AbortSignal) {
  const endpoint = `/repos/${input.repository}/compare/${input.baseSha}...${input.sha}`;
  const response = await readGitHubJson(endpoint, {
    fields: ["page=1", "per_page=1"],
    projection:
      '{url,base_commit:{sha:.base_commit.sha},merge_base_commit:{sha:.merge_base_commit.sha},files:(.files|if type=="array" then map({filename,previous_filename,status}) else null end)}',
    maxOutputBytes: RESPONSE_BYTES,
    signal,
  });
  const result = response.status === "ok" ? response.value : null;
  if (
    !record(result) ||
    typeof result.url !== "string" ||
    result.url.toLowerCase() !== `https://api.github.com${endpoint}` ||
    !record(result.base_commit) ||
    result.base_commit.sha !== input.baseSha
  )
    throw new SourceGap("comparison_mismatch");
  // A three-dot comparison from another merge base does not describe these two snapshots.
  if (!record(result.merge_base_commit) || result.merge_base_commit.sha !== input.baseSha)
    throw new SourceGap("merge_base_mismatch");
  if (!Array.isArray(result.files) || result.files.length > COMPARE_LIMIT) throw new SourceGap("invalid_path_list");
  const gapReasons = new Set<string>();
  if (result.files.length === COMPARE_LIMIT) gapReasons.add("compare_file_limit");
  const seen = new Set<string>();
  const rows = result.files.map((value: unknown) => {
    if (
      !record(value) ||
      !validPath(value.filename) ||
      seen.has(value.filename) ||
      typeof value.status !== "string" ||
      !["added", "modified", "removed", "renamed", "copied", "changed"].includes(value.status)
    ) {
      throw new SourceGap("invalid_path_list");
    }
    seen.add(value.filename);
    const previousPath = value.previous_filename;
    if (value.status === "renamed" || value.status === "copied") {
      if (validPath(previousPath)) return { path: value.filename, status: value.status, previousPath };
      gapReasons.add("previous_path_unavailable");
    }
    return { path: value.filename, status: value.status };
  });
  const offset = input.offset ?? 0;
  const items = [];
  let bytes = 0;
  for (const row of rows.slice(offset, offset + (input.limit ?? 50))) {
    bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
    if (bytes > PAGE_BYTES - 1024) break;
    items.push(row);
  }
  return {
    ...windowFields(offset, items.length, rows.length, gapReasons.size > 0),
    items,
    pathListSha256: hash("sha256", JSON.stringify(rows)),
    gapReasons: [...gapReasons],
  };
}

const entry = `path mode oid object { __typename oid ... on Blob { byteSize isBinary isTruncated text } }`;
const target = `target: object(oid: $sha) { __typename oid ... on Commit { file(path: $path) { ${entry} } } }`;
const fileQuery = `query($owner: String!, $name: String!, $sha: GitObjectID!, $path: String!) {
  repository(owner: $owner, name: $name, followRenames: false) { nameWithOwner ${target} }
}`;
const diffQuery = `query($owner: String!, $name: String!, $sha: GitObjectID!, $path: String!, $baseSha: GitObjectID!, $basePath: String!) {
  repository(owner: $owner, name: $name, followRenames: false) {
    nameWithOwner ${target}
    base: object(oid: $baseSha) { __typename oid ... on Commit { file(path: $basePath) { ${entry} } } }
  }
}`;

function checkedFile(commit: unknown, sha: string, path: string, side: "base" | "target") {
  if (!record(commit) || commit.__typename !== "Commit" || commit.oid !== sha)
    throw new SourceGap("commit_unavailable", side);
  const entry = commit.file;
  if (!record(entry) || entry.path !== path) throw new SourceGap("path_unavailable", side);
  const mode =
    entry.mode === 0o100644 || entry.mode === 100644
      ? "100644"
      : entry.mode === 0o100755 || entry.mode === 100755
        ? "100755"
        : undefined;
  const blob = entry.object;
  if (!mode || !record(blob) || blob.__typename !== "Blob") throw new SourceGap("not_regular_file", side);
  if (blob.isTruncated !== false || typeof blob.byteSize !== "number" || blob.byteSize > FILE_BYTES) {
    throw new SourceGap("incomplete_or_oversized_blob", side);
  }
  const text = blob.text;
  if (blob.isBinary !== false || typeof text !== "string" || !text.isWellFormed() || text.includes("\0")) {
    throw new SourceGap("non_text_blob", side);
  }
  // GraphQL can convert encodings. Only report text that reproduces the Git object byte for byte.
  const bytes = Buffer.byteLength(text);
  if (bytes !== blob.byteSize || blob.oid !== entry.oid || blob.oid !== hash("sha1", `blob ${bytes}\0${text}`)) {
    throw new SourceGap("blob_mismatch", side);
  }
  return { text, source: { blobSha: blob.oid, bytes, mode } };
}

function patch(basePath: string, path: string, before: string, after: string): string {
  if (before === after) return "";
  // Limit the span before calling the synchronous SDK diff. A page limit alone cannot bound that work.
  const left = before.split("\n");
  const right = after.split("\n");
  const common = Math.min(left.length, right.length);
  let head = 0;
  let tail = 0;
  while (head < common && left[head] === right[head]) head++;
  while (head + tail < common && left[left.length - 1 - tail] === right[right.length - 1 - tail]) tail++;
  if (left.length + right.length - 2 * (head + tail) > 2048) throw new SourceGap("diff_span_limit");
  // The SDK takes one name for both headers. Keep the selected base name on a rename.
  return generateUnifiedPatch(path, before, after, 3).replace(/^--- [^\n]*\n/, () => `--- ${basePath}\n`);
}

function graphQLError(errors: readonly unknown[]): SourceGap {
  // Only classify a single unambiguous API error. Do not return remote messages, paths or partial data.
  const error = errors[0];
  if (errors.length === 1 && record(error) && Array.isArray(error.path) && error.path[0] === "repository") {
    const side = error.path[1] === "base" || error.path[1] === "target" ? error.path[1] : undefined;
    if (error.type === "FORBIDDEN") return new SourceGap("permission", side);
    if (error.type === "NOT_FOUND") {
      if (error.path.length === 1) return new SourceGap("source_unavailable");
      if (side && error.path.length === 2) return new SourceGap("commit_unavailable", side);
      if (side && error.path.length === 3 && error.path[2] === "file") return new SourceGap("path_unavailable", side);
    }
  }
  return new SourceGap("incomplete_graphql_response");
}

async function textPage(input: Input, signal?: AbortSignal) {
  const { repository, path, sha, baseSha } = input;
  if (path === undefined) throw new SourceGap("path_unavailable");
  const [owner, name] = repository.split("/");
  const basePath = input.basePath ?? path;
  const response = await readGitHubJson("/graphql", {
    rawFields: true,
    fields: [
      `owner=${owner}`,
      `name=${name}`,
      `sha=${sha}`,
      `path=${path}`,
      ...(baseSha ? [`baseSha=${baseSha}`, `basePath=${basePath}`] : []),
    ],
    query: baseSha ? diffQuery : fileQuery,
    graphQLError,
    maxOutputBytes: RESPONSE_BYTES,
    signal,
  });
  const result = response.status === "ok" ? response.value : null;
  if (!record(result) || (result.errors !== undefined && !Array.isArray(result.errors)) || !record(result.data)) {
    throw new SourceGap("incomplete_graphql_response");
  }
  const repo = result.data.repository;
  if (
    !record(repo) ||
    typeof repo.nameWithOwner !== "string" ||
    !REPOSITORY.test(repo.nameWithOwner) ||
    repo.nameWithOwner.toLowerCase() !== repository
  ) {
    throw new SourceGap("repository_mismatch");
  }
  const file = checkedFile(repo.target, sha, path, "target");
  const base = baseSha ? checkedFile(repo.base, baseSha, basePath, "base") : undefined;
  const value = base ? patch(basePath, path, base.text, file.text) : file.text;
  const points = Array.from(value);
  let offset = input.offset ?? 0;
  let line = 1;
  for (let i = 0; i < points.length && (input.startLine ? line < input.startLine : i < offset); i++) {
    if (points[i] === "\n") line++;
    if (input.startLine) offset++;
  }
  if (input.startLine && input.startLine !== line) throw new SourceGap("line_out_of_range");
  // Reserve space for the longest pair of encoded paths, including non-BMP names.
  const textBytes = PAGE_BYTES - 1024 - Buffer.byteLength(JSON.stringify([path, basePath]));
  const selected = points.slice(offset, offset + (input.limit ?? TEXT_LIMIT));
  if (Buffer.byteLength(JSON.stringify(selected.join(""))) > textBytes)
    selected.length = Math.floor((textBytes - 2) / 6);
  return {
    ...windowFields(offset, selected.length, points.length),
    path,
    file: file.source,
    ...(base ? { basePath, baseFile: base.source } : {}),
    text: selected.join(""),
    startLine: line,
    startsMidLine: offset > 0 && points[offset - 1] !== "\n",
  };
}

function errorDetails(error: unknown) {
  if (error instanceof SourceGap) return { code: error.message, ...(error.side ? { side: error.side } : {}) };
  if (error instanceof GitHubRequestError) {
    if (error.httpStatus === 401 || /gh auth login|not logged into|GH_TOKEN environment variable/i.test(error.message))
      return { code: "authentication" };
    if (error.httpStatus === 403) return { code: "permission" };
    if (error.httpStatus === 404) return { code: "source_unavailable" };
  }
  return { code: "github_read_failed" };
}

/** Opt in separately from issue and PR reads. No ambient repository or caller-selected host. */
export function createGitHubRevisionTool(options: {
  owners: readonly string[];
}): ToolDefinition<typeof parameters, Output> {
  if (!options.owners.length || !options.owners.every((owner) => typeof owner === "string" && OWNER.test(owner))) {
    throw new TypeError("Supply explicit GitHub source owners.");
  }
  const owners = new Set(options.owners.map((owner) => owner.toLowerCase()));
  return {
    name: "github_revision",
    label: "GitHub revision",
    exposure: "deferred",
    description: `Read GitHub commits in ${[...owners].join(", ")}. file: text at sha and path. paths: changes from baseSha (must be merge base) to sha, up to 300. diff: compare one text path at both full SHAs. Check coverage, gaps and nextOffset. No checkout or writes.`,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    parameters,
    outputSchema,
    prepareArguments: (raw) => prepare(raw, owners),
    async execute(_id, params, signal) {
      const input = prepare(params, owners);
      const { repository, action, sha, baseSha } = input;
      const reference = { tool: "github_revision", action, repository, sha, ...(baseSha ? { baseSha } : {}) } as const;
      let output: Output;
      try {
        const data = action === "paths" ? await paths(input, signal) : await textPage(input, signal);
        output = { ok: true, ...reference, observedAt: new Date().toISOString(), data };
        if (Buffer.byteLength(JSON.stringify(output)) > PAGE_BYTES) throw new SourceGap("output_limit");
      } catch (error) {
        if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
        output = { ok: false, ...reference, observedAt: new Date().toISOString(), error: errorDetails(error) };
      }
      return {
        content: [{ type: "text", text: JSON.stringify(output) }],
        details: output,
        structuredContent: output,
        ...(output.ok ? {} : { isError: true }),
      };
    },
  };
}
