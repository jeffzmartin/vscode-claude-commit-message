/**
 * Fair-share ("water-filling") cap: the largest per-item cap such that
 * sum(min(size_i, cap)) <= budget. Small items keep all their content and
 * large items share what is left equally. Returns Infinity when everything fits.
 */
export function waterFillCap(sizes: number[], budget: number): number {
  const total = sizes.reduce((a, b) => a + b, 0);
  if (total <= budget) {
    return Infinity;
  }
  const sorted = [...sizes].sort((a, b) => a - b);
  let remaining = budget;
  for (let i = 0; i < sorted.length; i++) {
    const share = remaining / (sorted.length - i);
    if (sorted[i] <= share) {
      remaining -= sorted[i];
    } else {
      return Math.floor(share);
    }
  }
  return Infinity;
}

/**
 * Cut a unified diff to at most `maxChars`, at a line boundary, keeping the
 * header lines and noting how many lines were dropped.
 */
export function truncatePatch(patch: string, maxChars: number): { text: string; truncated: boolean } {
  if (patch.length <= maxChars) {
    return { text: patch, truncated: false };
  }
  // Leave room for the marker so the result never exceeds maxChars.
  const limit = Math.max(0, maxChars - TRUNCATION_MARKER_RESERVE);
  let cut = patch.lastIndexOf('\n', limit);
  if (cut <= 0) {
    cut = limit;
  }
  const kept = patch.slice(0, cut);
  const rest = patch.slice(cut);
  const droppedLines = rest.split('\n').filter((l) => l.length > 0).length;
  return {
    text: `${kept}${kept ? '\n' : ''}... [diff truncated: ${droppedLines} more line(s) not shown]\n`,
    truncated: true,
  };
}

const TRUNCATION_MARKER_RESERVE = 64;

/** Rough characters-per-line used to estimate diff size from line counts. */
const EST_CHARS_PER_LINE = 45;
const EST_HEADER_CHARS = 200;

export function estimatePatchChars(additions = 0, deletions = 0, contextLines = 3): number {
  const changed = additions + deletions;
  // Context lines are added per hunk; assume roughly one hunk per 15 changed lines.
  const contextEstimate = Math.ceil(changed / 15 + 1) * contextLines * 2;
  return EST_HEADER_CHARS + (changed + contextEstimate) * EST_CHARS_PER_LINE;
}
