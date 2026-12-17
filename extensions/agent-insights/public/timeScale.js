const TICK_STEPS_MS = [1e3, 2e3, 5e3, 1e4, 15e3, 3e4, 6e4, 12e4, 3e5, 6e5, 18e5, 36e5, 72e5];

export function buildTimeScale(intervals, { width, compress, gapMs, breakPx, zoom = 1, padding = 0 }) {
	const sorted = intervals
		.filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end))
		.map(([start, end]) => [start, Math.max(start, end)])
		.sort((left, right) => left[0] - right[0]);
	if (sorted.length === 0) {
		return { toX: () => padding, width, segments: [], gaps: [], pxPerMs: 0 };
	}
	const segments = [];
	for (const [start, end] of sorted) {
		const last = segments[segments.length - 1];
		if (last && (!compress || start <= last.end + gapMs)) {
			last.end = Math.max(last.end, end);
		} else {
			segments.push({ start, end });
		}
	}
	const activeMs = Math.max(1, segments.reduce((sum, segment) => sum + segment.end - segment.start, 0));
	const usableWidth = Math.max(100, width - padding * 2 - (segments.length - 1) * breakPx);
	const pxPerMs = (usableWidth / activeMs) * zoom;
	let x = padding;
	segments.forEach((segment, index) => {
		segment.x0 = x;
		x += (segment.end - segment.start) * pxPerMs;
		segment.x1 = x;
		if (index < segments.length - 1) {
			x += breakPx;
		}
	});
	const gaps = segments.slice(1).map((segment, index) => ({
		x0: segments[index].x1,
		x1: segment.x0,
		durationMs: segment.start - segments[index].end,
	}));

	const toX = (time) => {
		if (time <= segments[0].start) {
			return segments[0].x0;
		}
		for (let index = segments.length - 1; index >= 0; index -= 1) {
			const segment = segments[index];
			if (time < segment.start) {
				continue;
			}
			if (time <= segment.end) {
				return segment.x0 + (time - segment.start) * pxPerMs;
			}
			const next = segments[index + 1];
			if (!next) {
				return segment.x1;
			}
			return segment.x1 + breakPx * Math.min(1, (time - segment.end) / (next.start - segment.end));
		}
		return segments[0].x0;
	};

	return { toX, width: x + padding, segments, gaps, pxPerMs };
}

export function tickStep(pxPerMs, minSpacingPx = 90) {
	return TICK_STEPS_MS.find((step) => step * pxPerMs >= minSpacingPx) ?? TICK_STEPS_MS[TICK_STEPS_MS.length - 1];
}

// Greedy interval packing; when every row is busy the span overlaps the row that frees up first.
export function packRows(spans, maxRows) {
	const rowEnds = [];
	return spans.map(({ x0, x1 }) => {
		let row = rowEnds.findIndex((end) => end <= x0);
		if (row === -1 && rowEnds.length < maxRows) {
			row = rowEnds.length;
			rowEnds.push(x1);
			return row;
		}
		if (row === -1) {
			row = rowEnds.indexOf(Math.min(...rowEnds));
		}
		rowEnds[row] = Math.max(rowEnds[row], x1);
		return row;
	});
}
