// Where a seller's run of calls began again after a confirmed change, as the record reads it.

// The shares a rise is weighed against; their average holds the false alarm bound for all of them.
const RISE_TO = [0.15, 0.3, 0.5, 0.8] as const;
// A run missing up to half its calls is watched for missing nearly all; past half, for recovery.
const RUN_RISES = [...RISE_TO, 0.95] as const;
// A run is not judged for a change until it has this many calls to read its own miss share from.
const RUN_SETTLES = 10;
// One false restart in about a thousand calls of a seller whose share of misses has not moved.
const RUN_ALPHA = 0.001;
const RUN_FLOOR = 0.05;
const RUN_CEILING = 0.9;
// A failing run is watched for answers coming back above this share.
const RECOVERY_LINE = 0.5;

// Averaged CUSUMs over several rises, so at least 1 / alpha calls pass between false alarms.
function firstRise(
	misses: readonly boolean[],
	line: number,
	alpha: number,
	rises: readonly number[] = RISE_TO,
): number | null {
	if (!(line > 0 && line < 1)) return null;
	const used = rises.filter((q) => q > line && q < 1);
	if (used.length === 0) return null;
	const log = used.map(() => 0);
	const bar = Math.log(1 / alpha);
	for (let t = 0; t < misses.length; t++) {
		for (let i = 0; i < used.length; i++) {
			const q = used[i] as number;
			const step = misses[t] ? Math.log(q / line) : Math.log((1 - q) / (1 - line));
			log[i] = Math.max(0, log[i] as number) + step;
		}
		const top = Math.max(...log);
		const mean = top + Math.log(log.reduce((a, l) => a + Math.exp(l - top), 0) / used.length);
		if (mean >= bar) return t;
	}
	return null;
}

export type RunStart = { readonly start: number; readonly restarts: number };

// A restart lands after the call that raised the alarm; routing 2 watched no rise past 0.8.
export function runStart(misses: readonly boolean[], wide = true): RunStart {
	let start = 0;
	let restarts = 0;
	let from = Math.min(misses.length, RUN_SETTLES);
	while (from < misses.length) {
		const seen = misses.slice(start, from);
		const share = seen.filter(Boolean).length / seen.length;
		const line = Math.min(RUN_CEILING, Math.max(RUN_FLOOR, 2 * share));
		const ahead = misses.slice(from);
		const worse = firstRise(
			ahead,
			line,
			RUN_ALPHA,
			wide && share <= RECOVERY_LINE ? RUN_RISES : RISE_TO,
		);
		const better =
			share > RECOVERY_LINE
				? firstRise(
						ahead.map((m) => !m),
						RECOVERY_LINE,
						RUN_ALPHA,
					)
				: null;
		const alarm = better !== null && (worse === null || better < worse) ? better : worse;
		if (alarm === null) break;
		restarts++;
		start = from + alarm + 1;
		from = Math.min(misses.length, start + RUN_SETTLES);
	}
	return { start, restarts };
}
