import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const skills = resolve(import.meta.dirname, "../../skills");

for (const skill of ["publish-pr", "revise-pr"]) {
  test(`${skill} preserves gh output and exit status but shows diagnostics only on failure`, async (t) => {
    const cwd = await mkdtemp(join(tmpdir(), "pr-gh-"));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    await writeFile(join(cwd, "gh"), `#!/usr/bin/env bash
cat
printf '%s' "$2" >&2
exit "$1"
`, { mode: 0o755 });

    const library = join(skills, skill, "scripts/lib.sh");
    // The wrapper must pass stdin and stdout through without trimming any bytes.
    const input = '{"number":1}\n{"number":2}\n\n';
    const diagnostic = "first line\nsecond line\n";
    for (const status of [0, 8]) {
      const args = ["-c", 'source "$1"; gh "$2" "$3"', "bash", library, String(status), diagnostic];
      const result = spawnSync("bash", args, {
        cwd,
        env: { ...process.env, PATH: `${cwd}:${process.env.PATH}` },
        input,
        encoding: "utf8",
      });
      assert.equal(result.status, status, result.stderr);
      assert.equal(result.stdout, input);
      assert.equal(result.stderr, status === 0 ? "" : diagnostic);
    }
  });
}

test("the gh wrapper does not satisfy the command check when gh is missing", () => {
  const library = join(skills, "_shared/github.sh");
  const script = 'PATH=/dev/null; source "$1" || exit 2; pr_require_commands printf gh';
  const result = spawnSync("bash", ["-c", script, "bash", library]);
  assert.equal(result.status, 1);
});
