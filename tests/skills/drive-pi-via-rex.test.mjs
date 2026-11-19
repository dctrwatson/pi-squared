import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { DefaultPackageManager, loadSkillsFromDir, SettingsManager } from "@earendil-works/pi-coding-agent";

const packageRoot = resolve(import.meta.dirname, "../..");
const skillPath = join(packageRoot, "skills", "drive-pi-via-rex", "SKILL.md");

test("the Pi package exposes a loadable /skill:drive-pi-via-rex", async (t) => {
  const agentDir = await mkdtemp(join(tmpdir(), "drive-pi-via-rex-test-"));
  t.after(() => rm(agentDir, { recursive: true, force: true }));
  const manager = new DefaultPackageManager({
    cwd: agentDir,
    agentDir,
    settingsManager: SettingsManager.inMemory(),
  });
  const resources = await manager.resolveExtensionSources([packageRoot]);
  const resource = resources.skills.find(({ path, enabled }) => enabled && path === skillPath);
  assert.ok(resource);

  const { skills, diagnostics } = loadSkillsFromDir({ dir: dirname(resource.path), source: "path" });
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(skills.map(({ name, filePath }) => ({ name, filePath })), [
    { name: "drive-pi-via-rex", filePath: skillPath },
  ]);
});
