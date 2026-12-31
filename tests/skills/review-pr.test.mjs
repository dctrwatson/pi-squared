import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { loadSkillsFromDir } from "@earendil-works/pi-coding-agent";

import { placeTab } from "../../skills/review-pr/scripts/place-tab.mjs";

const skillDir = resolve(import.meta.dirname, "../../skills/review-pr");
const skillPath = join(skillDir, "SKILL.md");

test("review-pr moves only its own Rex tab by repository and numeric PR order", () => {
  const moves = [];
  function run(args) {
    if (args[1] === "move") return moves.push(args);
    assert.deepEqual(args, ["window", "ls", "-s", "mine", "--json"]);
    return JSON.stringify({
      session_id: "reviews",
      active_window_id: "0",
      windows: ["api#2", "notes", "api#10", "web#1", "API#3"].map((label, i) => ({
        label,
        window_id: String(i),
        layers: [{ blocks: [{ block_id: i === 4 ? "mine" : String(i) }] }],
      })),
    });
  }
  placeTab(undefined, "API#3", assert.fail);
  placeTab("mine", "other#1", run);
  placeTab("mine", "API#3", run);
  assert.deepEqual(moves, [["window", "move", "-s", "reviews", "4", "--before", "2"]]);
});

test("review-pr sets the default Rex label before moving a new tab and preserves custom labels", () => {
  const changes = [];
  const id = "window:1234-abcdef12";
  let label = "Window 12345678";
  function run(args) {
    if (args[1] !== "ls") return changes.push(args);
    return JSON.stringify({
      session_id: "reviews",
      windows: [
        { window_id: "web", label: "web#1", layers: [] },
        { window_id: id, label, layers: [{ blocks: [{ block_id: "mine" }] }] },
      ],
    });
  }
  placeTab("mine", "api#2", run);
  assert.deepEqual(changes, []);
  label = "Window abcdef12";
  placeTab("mine", "api#2", run);
  assert.deepEqual(changes, [
    ["window", "rename", "-s", "reviews", id, "api#2"],
    ["window", "move", "-s", "reviews", id, "--before", "web"],
  ]);
});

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
