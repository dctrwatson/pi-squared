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
  for (const pr of record.prs ?? []) {
    if (!pr.referenceOnly && Number.isSafeInteger(pr.number) && pr.number > 0) numbers.add(pr.number);
  }
  return [...numbers];
}

export function savedPullRequestLabels(record: Pick<WorkspaceRecord, "prs" | "prUrls">): string[] {
  const labels = new Set<string>();
  const prs = record.prs ?? [];
  for (const url of record.prUrls ?? prs.map((pr) => pr.url)) {
    const target = savedPullRequestTarget(url);
    if (!target?.url) continue;
    const tracked = prs.some((pr) => !pr.referenceOnly && pr.url.toLowerCase() === target.url);
    labels.add(tracked ? `#${target.number}` : target.url);
  }
  return [...labels];
}
