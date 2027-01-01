import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, realpath, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { createAgentFindTool, createAgentGrepTool } from "../../extensions/agent-tools/search.ts";
import { createAgentReadTool } from "../../extensions/agent-tools/read.ts";
import { execute, findTool, grepTool, nativeFd, nativeRg, nativeTest, withDirectory } from "./agent-tools-search-test-support.mjs";

async function withEnvironment(values, callback) {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  try {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    return await callback();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

nativeTest("search accepts home paths and returns unambiguous paths for read", async () => {
  await withDirectory(async (directory) => {
    const cwd = join(directory, "work");
    const home = join(directory, "home");
    const file = join(home, "source.ts");
    await mkdir(join(cwd, "~"), { recursive: true });
    await mkdir(home);
    await writeFile(file, "needle home\n");
    await writeFile(join(cwd, "~", "source.ts"), "needle local\n");
    await withEnvironment({ HOME: home }, async () => {
      const find = findTool((root) => [join(root, "source.ts")]);
      const grep = grepTool();
      const read = createAgentReadTool();
      for (const path of ["~/source.ts", "@~/source.ts", "~//source.ts"]) {
        const page = await execute(read, { path }, cwd);
        assert.equal(page.details.path, await realpath(file));
        assert.ok(page.content[0].text.startsWith("1 │ needle home\n"));
      }
      for (const [path, expected] of [["~", file], ["@~/", file], ["./~", "./~/source.ts"]]) {
        for (const [tool, pattern] of [[find, "*.ts"], [grep, "needle"]]) {
          const result = await execute(tool, { pattern, path }, cwd);
          assert.deepEqual(result.details.read_paths, [expected]);
          const page = await execute(read, { path: result.details.read_paths[0] }, cwd);
          const source = path === "./~" ? join(cwd, "~", "source.ts") : file;
          assert.equal(page.details.path, await realpath(source));
        }
      }
    });
  });
});

test("real fd and every rg mode follow the ignore-rule table", { skip: (!nativeRg || !nativeFd) && "fd and rg must be installed" }, async () => {
  await withDirectory(async (directory) => {
    const root = join(directory, "repo");
    const home = join(directory, "home");
    const xdg = join(directory, "config");
    await mkdir(root);
    await mkdir(home);
    await mkdir(xdg);
    const globalIgnore = join(home, "global-ignore");
    await writeFile(globalIgnore, "global.txt\n");
    const gitConfig = join(home, ".gitconfig");
    await writeFile(gitConfig, `[core]\n\texcludesFile = ${globalIgnore}\n`);
    const rgConfig = join(home, "rgconfig");
    await writeFile(rgConfig, "--files-with-matches\n--max-count=1\n--glob=!*.txt\n");
    await withEnvironment({
      HOME: home, XDG_CONFIG_HOME: xdg,
      GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_SYSTEM: join(home, "no-system-config"),
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "0", GIT_CONFIG_PARAMETERS: undefined,
      RIPGREP_CONFIG_PATH: rgConfig,
    }, async () => {
      const initialized = spawnSync("git", ["init", "--quiet", root], { encoding: "utf8" });
      assert.equal(initialized.status, 0, initialized.stderr);
      const names = ["plain.txt", ".hidden/h.txt", "ignored.txt", ".hidden/ignored.txt", "ignore-rule.txt", "rg-only.txt", "fd-only.txt", "global.txt", "node_modules/n.txt", ".git/meta.txt", "nested/node_modules/n.txt", "nested/.git/meta.txt"];
      for (const name of names) {
        await mkdir(dirname(join(root, name)), { recursive: true });
        await writeFile(join(root, name), `marker witness:${name}\n`);
      }
      await writeFile(join(root, ".gitignore"), "ignored.txt\nnode_modules/\n");
      await writeFile(join(root, ".ignore"), "ignore-rule.txt\n");
      await writeFile(join(root, ".rgignore"), "rg-only.txt\n");
      await writeFile(join(root, ".fdignore"), "fd-only.txt\n");
      const grep = grepTool();
      const fd = createAgentFindTool({ executable: nativeFd });
      for (const include_ignored of [false, true]) {
        const allExpected = names.filter((name) => !name.includes(".git/"));
        const expectedGrep = (include_ignored ? allExpected : ["plain.txt", ".hidden/h.txt", "fd-only.txt"]).sort();
        const expectedFind = (include_ignored ? allExpected : ["plain.txt", ".hidden/h.txt", "rg-only.txt"]).sort();
        const find = await execute(fd, { pattern: "*.txt", include_ignored }, root);
        assert.equal(find.details.ok, true, find.content[0].text);
        assert.deepEqual([...find.details.read_paths].sort(), expectedFind);
        for (const mode of ["content", "files", "count"]) {
          const result = await execute(grep, { pattern: "marker", mode, include_ignored }, root);
          assert.equal(result.details.ok, true, result.content[0].text);
          assert.deepEqual([...result.details.read_paths].sort(), expectedGrep, `${mode}, include_ignored=${include_ignored}`);
          assert.equal(result.details.result_count, expectedGrep.length);
          if (mode === "count") assert.equal(result.details.total_matching_lines, expectedGrep.length);
        }
        for (const name of names) {
          const witness = await execute(grep, { pattern: `witness:${name}`, literal: true, mode: "exists", include_ignored }, root);
          assert.equal(witness.details.ok, true, witness.content[0].text);
          assert.equal(witness.details.exists, expectedGrep.includes(name), `exists ${name}, include_ignored=${include_ignored}`);
        }
        const positiveGlobExpected = allExpected.filter((name) => include_ignored || !name.includes("node_modules/")).sort();
        for (const mode of ["content", "files", "count", "exists"]) {
          const positiveGlob = await execute(grep, { pattern: mode === "exists" ? "witness:.git/meta.txt" : "marker", literal: true, mode, include_ignored, glob: "*.txt" }, root);
          assert.equal(positiveGlob.details.ok, true, positiveGlob.content[0].text);
          if (mode === "exists") assert.equal(positiveGlob.details.exists, false);
          else assert.deepEqual([...positiveGlob.details.read_paths].sort(), positiveGlobExpected);
        }
        for (const explicitRoot of [".git", "node_modules", "nested/.git", "nested/node_modules"]) {
          const expected = [`${explicitRoot}/${explicitRoot.endsWith(".git") ? "meta.txt" : "n.txt"}`];
          const findRoot = await execute(fd, { pattern: "*.txt", path: explicitRoot, include_ignored }, root);
          assert.equal(findRoot.details.ok, true, findRoot.content[0].text);
          assert.deepEqual(findRoot.details.read_paths, expected);
          for (const mode of ["content", "files", "count", "exists"]) {
            const grepRoot = await execute(grep, { pattern: "marker", path: explicitRoot, mode, include_ignored }, root);
            assert.equal(grepRoot.details.ok, true, grepRoot.content[0].text);
            if (mode === "exists") assert.equal(grepRoot.details.exists, true);
            else assert.deepEqual(grepRoot.details.read_paths, expected, `${mode}, ${explicitRoot}, include_ignored=${include_ignored}`);
          }
        }
        for (const name of ["ignored.txt", ".git/meta.txt", "node_modules/n.txt", "global.txt"]) {
          for (const mode of ["content", "files", "count", "exists"]) {
            const file = await execute(grep, { pattern: "marker", path: name, mode, include_ignored }, root);
            assert.equal(file.details.ok, true, file.content[0].text);
            assert.equal(file.details.result_count, 1, `${mode}, explicit ${name}`);
            if (mode !== "exists") assert.deepEqual(file.details.read_paths, [name]);
          }
        }
      }
      const outside = join(directory, "outside");
      await mkdir(outside);
      await writeFile(join(outside, ".gitignore"), "ignored.txt\n");
      await writeFile(join(outside, "ignored.txt"), "marker\n");
      await writeFile(join(outside, "plain.txt"), "marker\n");
      const find = await execute(fd, { pattern: "*.txt" }, outside);
      assert.deepEqual(find.details.read_paths, ["plain.txt"]);
    });
  });
});

test("native fd keeps basename, relative, and absolute glob semantics", { skip: !nativeFd && "fd is not installed" }, async () => {
  await withDirectory(async (directory) => {
    await mkdir(join(directory, "src"));
    await writeFile(join(directory, "src", "a.ts"), "target\n");
    await writeFile(join(directory, "src", "a.txt"), "target\n");
    for (const pattern of ["*.ts", "./*.ts", "src/*.ts", "./src/*.ts", "././src/*.ts", "**/*.ts", join(directory, "src", "*.ts")]) {
      const result = await execute(createAgentFindTool({ executable: nativeFd }), { pattern }, directory);
      assert.equal(result.details.ok, true, result.content[0].text);
      assert.deepEqual(result.details.read_paths, ["src/a.ts"], pattern);
    }
  });
});

test("new grep modes require a native executable without content provisioning", async () => {
  await withDirectory(async (directory) => {
    await withEnvironment({ PATH: directory, PI_CODING_AGENT_DIR: join(directory, "agent") }, async () => {
      for (const mode of ["files", "count", "exists"]) {
        let artifact;
        const result = await execute(createAgentGrepTool({ onArtifactCreated: (created) => { artifact = created; } }), { pattern: "target", mode }, directory);
        assert.equal(result.details.ok, false);
        assert.equal(result.details.error.code, "EXECUTABLE_NOT_FOUND");
        if (mode === "exists") assert.equal(artifact, undefined);
        else await assert.rejects(stat(artifact.directory), { code: "ENOENT" });
      }
    });
  });
});
