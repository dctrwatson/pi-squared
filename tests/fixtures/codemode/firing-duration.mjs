// Source-owned analysis for a verified, fixed evaluation grid. No source calls.
export function firingDurations(rows, { from, to, step }) {
  if (!(Number.isFinite(from) && Number.isFinite(to) && to >= from && Number.isFinite(step) && step > 0)) {
    throw new Error("Invalid evaluation window");
  }
  const intervals = (to - from) / step;
  if (!Number.isSafeInteger(intervals)) throw new Error("Window is not step-aligned");
  return rows.map(({ pod, samples }) => {
    let firingSeconds = 0;
    let invalidValues = 0;
    let complete = samples.length === intervals + 1;
    for (let i = 0; i < samples.length; i++) {
      const [time, raw] = samples[i];
      const numeric = typeof raw === "number" ? raw
        : typeof raw === "string" && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(raw) ? Number(raw) : NaN;
      if (!Number.isFinite(numeric)) { invalidValues++; complete = false; }
      if (time !== from + i * step) complete = false;
      const next = samples[i + 1];
      // A final positive sample does not establish another trailing interval.
      if (next && numeric > 0 && next[0] - time === step && time >= from && next[0] <= to) firingSeconds += step;
    }
    return { pod, firing_seconds: firingSeconds, invalid_values: invalidValues, complete };
  });
}
