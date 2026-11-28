// A faster drop-in for makefun-diff 1.0.0: run(input) returns exactly
// makefun-diff's patch of { old, new }, as one JSON string.
//
// Same rule as the reference (its header states it): lines cut after every
// "\n"; longest common prefix, then longest common suffix; between them
// Myers's greedy search that keeps, on each diagonal, the path reaching
// furthest into the old text, deletion on a tie, no edge pruning, and
// follows every run of equal lines as far as it goes; the first path to
// reach both ends is the script. The patch format is the reference's.
//
// Faster than the reference in three ways:
//  1. Lines are interned to integer ids once (a Map), so every comparison
//     in the search is an integer === instead of a string ===.
//  2. The search keeps only the furthest-x per diagonal (an Int32Array),
//     one snapshot per d for backtracking. No linked-list path objects
//     are built during the search, so there is no per-step allocation.
//  3. The patch is built from the backtracked run list with plain loops.

const KEEP = '=';
const DELETE = '-';
const INSERT = '+';
const FORMAT = 'makefun-diff/1';
const CONTEXT = 3;

/** A text's lines, each with its "\n" (the last one without, when the text does not end in one). */
function tokenize(text) {
  const parts = text.split('\n');
  const lines = [];
  const last = parts.length - 1;
  for (let i = 0; i < last; i++) lines.push(`${parts[i]}\n`);
  if (parts[last] !== '') lines.push(parts[last]);
  return lines;
}

/** Intern lines to integer ids; returns the id arrays for old and new. */
function intern(aLines, bLines) {
  const ids = new Map();
  const a = new Int32Array(aLines.length);
  const b = new Int32Array(bLines.length);
  let next = 0;
  for (let i = 0; i < aLines.length; i++) {
    const s = aLines[i];
    let id = ids.get(s);
    if (id === undefined) {
      id = next++;
      ids.set(s, id);
    }
    a[i] = id;
  }
  for (let i = 0; i < bLines.length; i++) {
    const s = bLines[i];
    let id = ids.get(s);
    if (id === undefined) {
      id = next++;
      ids.set(s, id);
    }
    b[i] = id;
  }
  return { a, b };
}

/**
 * Myers's search on integer-id line arrays a (length N) and b (length M),
 * returning the edit runs [{kind, count}] in order. Same tie-break as the
 * reference: on a diagonal the candidate further into the old text wins,
 * and the deletion wins when both reach the same point.
 */
function editRuns(a, b) {
  const N = a.length;
  const M = b.length;
  if (N === 0 && M === 0) return [];
  if (N === 0) return [{ kind: INSERT, count: M }];
  if (M === 0) return [{ kind: DELETE, count: N }];

  // V snapshots: snaps[d] is an Int32Array over k in [-d, d] holding the
  // furthest x (old lines consumed) reached with d edits, after the snake.
  // Index into a snapshot by k + d.
  const snaps = [];
  // d = 0: snake from (0,0).
  let x = 0;
  let y = 0;
  while (x < N && y < M && a[x] === b[y]) {
    x++;
    y++;
  }
  let v0 = new Int32Array(1);
  v0[0] = x;
  snaps.push(v0);
  if (x === N && y === M) return [{ kind: KEEP, count: x }];

  const maxD = N + M;
  let D = -1;
  let kFinal = 0;
  // Reusable V arrays (current and previous), sized for the largest d.
  // Entries hold the furthest x, or -1 where no path exists. Only the
  // diagonals in range are read, so no whole-array fill is needed: a
  // diagonal outside the previous d's range is out of bounds, not stale.
  let vPrev = new Int32Array(2 * maxD + 3);
  let vCur = new Int32Array(2 * maxD + 3);
  const off = maxD + 1;
  vPrev[off] = x;
  let found = false;
  for (let d = 1; d <= maxD && !found; d++) {
    for (let k = -d; k <= d; k += 2) {
      const idx = off + k;
      // Deletion candidate: from diagonal k-1, x = V[k-1] + 1. Only in
      // range when k-1 is within the previous d's diagonals.
      let xPrevDel = -1;
      let canDel = false;
      if (k - 1 >= -(d - 1) && k - 1 <= d - 1) {
        xPrevDel = vPrev[off + k - 1];
        canDel = xPrevDel >= 0 && xPrevDel < N;
      }
      const xDel = canDel ? xPrevDel + 1 : -1;
      // Insertion candidate: from diagonal k+1, x unchanged.
      let xPrevIns = -1;
      let canIns = false;
      if (k + 1 >= -(d - 1) && k + 1 <= d - 1) {
        xPrevIns = vPrev[off + k + 1];
        canIns = xPrevIns >= 0 && xPrevIns - k <= M;
      }
      const xIns = canIns ? xPrevIns : -1;
      if (!canDel && !canIns) {
        vCur[idx] = -1;
        continue;
      }
      // Further into the old text wins; deletion on a tie.
      let xx;
      if (canDel && (!canIns || xDel >= xIns)) xx = xDel;
      else xx = xIns;
      let yy = xx - k;
      while (xx < N && yy < M && a[xx] === b[yy]) {
        xx++;
        yy++;
      }
      vCur[idx] = xx;
      if (xx === N && yy === M) {
        D = d;
        kFinal = k;
        found = true;
        break;
      }
    }
    // Snapshot this d's V over k in [-d, d].
    const snap = new Int32Array(2 * d + 1);
    for (let k = -d; k <= d; k += 2) snap[k + d] = vCur[off + k];
    snaps.push(snap);
    if (found) break;
    // Swap current/previous for the next d.
    const tmp = vPrev;
    vPrev = vCur;
    vCur = tmp;
  }
  if (!found) throw new Error('makefun-diff: the search ended without reaching both ends');

  // Backtrack from (D, kFinal) to reconstruct the runs, in reverse.
  // ops collects single ops in reverse: 0 = keep, 1 = delete, 2 = insert.
  const ops = [];
  let k = kFinal;
  let xx = snaps[D][kFinal + D];
  for (let d = D; d >= 1; d--) {
    const vPrevSnap = snaps[d - 1];
    // Predecessor candidates at d-1. A diagonal outside the previous
    // d's range holds no path, so it is not a candidate.
    let xPrevDel = -1;
    let canDel = false;
    if (k - 1 >= -(d - 1) && k - 1 <= d - 1) {
      xPrevDel = vPrevSnap[k - 1 + (d - 1)];
      canDel = xPrevDel >= 0 && xPrevDel < N;
    }
    const xDel = canDel ? xPrevDel + 1 : -1;
    let xPrevIns = -1;
    let canIns = false;
    if (k + 1 >= -(d - 1) && k + 1 <= d - 1) {
      xPrevIns = vPrevSnap[k + 1 + (d - 1)];
      canIns = xPrevIns >= 0 && xPrevIns - k <= M;
    }
    const xIns = canIns ? xPrevIns : -1;
    let isDel;
    let xBefore;
    if (canDel && (!canIns || xDel >= xIns)) {
      isDel = true;
      xBefore = xDel;
    } else {
      isDel = false;
      xBefore = xIns;
    }
    // The snake after the move consumed xx - xBefore equal lines.
    const snake = xx - xBefore;
    for (let i = 0; i < snake; i++) ops.push(0);
    ops.push(isDel ? 1 : 2);
    xx = isDel ? xPrevDel : xPrevIns;
    k = isDel ? k - 1 : k + 1;
  }
  // d = 0: the initial snake from (0,0) consumed xx lines, all kept.
  for (let i = 0; i < xx; i++) ops.push(0);
  ops.reverse();
  // Compress single ops into runs.
  const runs = [];
  for (const op of ops) {
    const kind = op === 0 ? KEEP : op === 1 ? DELETE : INSERT;
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === kind) last.count++;
    else runs.push({ kind, count: 1 });
  }
  return runs;
}

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, line) {
  return line.endsWith('\n') ? `${op}${line}` : `${op}${line}\n%\n`;
}

/** make.fun's own patch of input.old into input.new. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const aLines = tokenize(input.old);
  const bLines = tokenize(input.new);
  const n = aLines.length;
  const m = bLines.length;
  const { a, b } = intern(aLines, bLines);
  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;
  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  runs.push(...editRuns(a.subarray(prefix, n - suffix), b.subarray(prefix, m - suffix)));
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes.at(-1);
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks.at(-1);
    const prev = h?.at(-1);
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h.at(-1);
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written(KEEP, aLines[at]));
      for (let i = 0; i < c.dels; i++) out.push(written(DELETE, aLines[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written(INSERT, bLines[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written(KEEP, aLines[at]));
  }
  return out.join('');
}
