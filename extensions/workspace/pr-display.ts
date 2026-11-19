import { parseWorkspaceTarget } from "./core.ts";
import type { WorkspaceRecord, WorkspaceTarget } from "./types.ts";

export function savedPullRequestTarget(url: string): Extract<WorkspaceTarget, { type: "pr" }> | undefined {
  if (!/^https:\/\//i.test(url)) return undefined;
  const target = parseWorkspaceTarget(url);
  if (target?.type === "pr" && target.url && Number.isSafeInteger(target.number) && target.number > 0) return target;
  return undefined;
}

export function savedPullRequestNumbers(record: Pick<WorkspaceRecord, "prs" | "prUrls">): number[] {
  const numbers = new Set<number>();
  for (const { number } of record.prs ?? []) {
    if (Number.isSafeInteger(number) && number > 0) numbers.add(number);
  }
  for (const url of record.prUrls ?? []) {
    const target = savedPullRequestTarget(url);
    if (target) numbers.add(target.number);
  }
  return [...numbers];
}
