import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { DefaultPackageManager, loadSkillsFromDir, SettingsManager } from "@earendil-works/pi-coding-agent";

const packageRoot = resolve(import.meta.dirname, "../..");

test("Pi discovers the package skills for automatic selection and their local links resolve", async (t) => {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-squared-skills-"));
  t.after(() => rm(agentDir, { recursive: true, force: true }));
  const manager = new DefaultPackageManager({ cwd: agentDir, agentDir, settingsManager: SettingsManager.inMemory() });
  const resources = await manager.resolveExtensionSources([packageRoot]);
  const enabled = resources.skills.filter((resource) => resource.enabled).map((resource) => resource.path);
  const { skills, diagnostics } = loadSkillsFromDir({ dir: join(packageRoot, "skills"), source: "path" });
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(enabled.sort(), skills.map((skill) => skill.filePath).sort());

  // These names are the public /skill: commands, not the descriptions in the prompt.
  const commands = [
    "codemode",
    "delegate-implementation",
    "drive-pi-via-rex",
    "pdc-incident-note",
    "publish-pr",
    "review-pr",
    "revise-pr",
  ];
  for (const name of commands) {
    const skill = skills.find((entry) => entry.name === name);
    assert.equal(skill?.filePath, join(packageRoot, "skills", name, "SKILL.md"));
  }
  for (const skill of skills) {
    assert.equal(skill.disableModelInvocation, false, skill.name);
    const instructions = await readFile(skill.filePath, "utf8");
    for (const [, link] of instructions.matchAll(/\]\(([^)]+)\)/g)) {
      if (!link || link.startsWith("#") || /^\w+:/.test(link)) continue;
      const path = resolve(skill.baseDir, link.replace(/#.*$/, ""));
      assert.ok((await readFile(path, "utf8")).trim(), `${skill.name}: ${link}`);
    }
  }
});
