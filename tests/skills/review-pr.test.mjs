import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { loadSkillsFromDir } from "@earendil-works/pi-coding-agent";

const skillDir = resolve(import.meta.dirname, "../../skills/review-pr");
const skillPath = join(skillDir, "SKILL.md");

test("Pi loads /skill:review-pr and makes it available for automatic selection", () => {
  const { skills, diagnostics } = loadSkillsFromDir({ dir: skillDir, source: "path" });
  assert.deepEqual(diagnostics, []);
  assert.equal(skills.length, 1);
  const [skill] = skills;
  assert.equal(skill.name, "review-pr");
  assert.equal(skill.filePath, skillPath);
  assert.equal(skill.disableModelInvocation, false);
});

test("review-pr links all bundled reference guides and each link loads", async () => {
  const instructions = await readFile(skillPath, "utf8");
  const links = new Set(Array.from(instructions.matchAll(/\]\((references\/[^)]+\.md)\)/g), (match) => match[1]));
  const guides = (await readdir(join(skillDir, "references"))).filter((name) => name.endsWith(".md"));
  assert.ok(guides.length > 0);
  assert.deepEqual(links, new Set(guides.map((name) => `references/${name}`)));
  for (const link of links) {
    assert.ok((await readFile(join(skillDir, link), "utf8")).trim().length > 0, link);
  }
});
