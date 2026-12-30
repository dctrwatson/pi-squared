import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import conditionalSkills from "../../extensions/conditional-skills.ts";

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), "conditional-skills-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(root, { recursive: true, force: true });
  });
  const repo = join(root, "repo");
  const git = (...args) => execFileSync("git", args, { cwd: repo });
  await mkdir(repo);
  git("init", "-q");
  const config = join(root, "conditional-skills.json");
  let discover;
  conditionalSkills({
    on(event, handler) {
      if (event === "resources_discover") discover = handler;
    },
  });
  return { config, git, repo, discover };
}

test("discovery checks the session origin and reads exclusions again on reload", async (t) => {
  const { config, repo, git, discover } = await setup(t);
  const cwd = join(repo, "subdir");
  await mkdir(cwd);
  git("remote", "add", "origin", "org-123@github.com:User/My.Repo.git");
  assert.equal(await discover({ cwd }), undefined);
  const skills = ["~/private/domain", "/other/skill"];
  await writeFile(config, JSON.stringify({ skills, excludeRepos: ["other/my.repo"] }));
  assert.deepEqual(await discover({ cwd, reason: "startup" }), {
    skillPaths: [join(homedir(), "private/domain"), "/other/skill"],
  });
  await writeFile(config, JSON.stringify({ skills, excludeRepos: ["user/my.repo"] }));
  for (const url of [
    "org-123@github.com:User/My.Repo.git",
    "https://github.com/user/my.repo/",
    "ssh://git@github.com:22/user/my.repo.git",
  ]) {
    git("remote", "set-url", "origin", url);
    assert.equal(await discover({ cwd, reason: "reload" }), undefined);
  }
});

test("discovery skips missing and unsupported origins and rejects invalid configuration", async (t) => {
  const { config, repo: cwd, git, discover } = await setup(t);
  const skills = ["/private/domain"];
  await writeFile(config, JSON.stringify({ skills, excludeRepos: [] }));
  assert.equal(await discover({ cwd }), undefined);
  git("remote", "add", "origin", "https://notgithub.com/user/project");
  assert.equal(await discover({ cwd }), undefined);
  git("remote", "set-url", "origin", "https://github.com/user/project");
  assert.deepEqual(await discover({ cwd }), { skillPaths: skills });
  for (const invalid of ["{", JSON.stringify({ skills }), JSON.stringify({ skills, excludeRepos: ["project"] })]) {
    await writeFile(config, invalid);
    await assert.rejects(discover({ cwd }));
  }
});
