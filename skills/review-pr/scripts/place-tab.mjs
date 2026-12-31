import { execFileSync } from "node:child_process";

const bundledRex = "/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex";
const reviewTitle = /^[\w.-]+#[1-9]\d*$/;
const order = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

function rex(args) {
  const run = (file) => execFileSync(file, [...args, "--autostart=false"], { encoding: "utf8", timeout: 3000 });
  try {
    return run("rex");
  } catch (error) {
    if (process.platform !== "darwin" || error.code !== "ENOENT") throw error;
    return run(bundledRex);
  }
}

export function placeTab(block, title, run = rex) {
  if (!block || !reviewTitle.test(title)) return;
  const { windows, session_id } = JSON.parse(run(["window", "ls", "-s", block, "--json"]));
  const current = windows.find((win) => win.layers.some((layer) => layer.blocks.some((pane) => pane.block_id === block)));
  if (!current) throw new Error("Rex did not list the review pane.");
  // A terminal title does not always change the Rex label. Preserve custom labels.
  if (current.label !== title) {
    if (current.label !== `Window ${current.window_id.slice(-8)}`) return;
    run(["window", "rename", "-s", session_id, current.window_id, title]);
    current.label = title;
  }

  const reviews = windows.filter((win) => reviewTitle.test(win.label));
  const index = reviews.indexOf(current);
  const sorted = reviews.toSorted((a, b) => order.compare(a.label, b.label));
  const target = sorted.indexOf(current);
  if (index === target) return;
  const before = target < index;
  const neighbor = sorted[target + (before ? 1 : -1)];
  run(["window", "move", "-s", session_id, current.window_id, before ? "--before" : "--after", neighbor.window_id]);
}

if (import.meta.main) placeTab(process.env.REX_BLOCK, process.argv[2]);
