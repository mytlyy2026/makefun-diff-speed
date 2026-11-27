// A faster drop-in for makefun-diff 1.0.0: run(input) returns exactly the patch makefun-diff 1.0.0
// returns for { old, new }, by the same rule (see the header notes in the search section below), but
// computed with integer line tokens, typed arrays and no per-step object allocation.
//
// How it maps to the reference rule:
// - Lines are cut after every "\n" (a "\r" is part of its line); a last line without "\n" is a line
//   too. Two lines are equal only as whole code-unit strings, newline included. Here each distinct
//   line content is interned to an integer id per call, and a token is id * 2 + (endsWithNewline ?
//   1 : 0), so token equality is exactly line equality.
// - The common prefix of the lines is kept, then the common suffix of what is left; the middle is
//   searched with Myers's greedy furthest-reach search exactly as the reference runs it: for
//   d = 0, 1, 2, ... and each diagonal k, the candidate further into the old text wins, the deletion
//   on a tie, no move past either text's end, no edge pruning, and every snake (run of equal lines)
//   walked to its end. The first path reaching both ends is the script.
// - Instead of a linked list of path objects per diagonal, the search keeps only the furthest old
//   position per diagonal in two Int32Array rows, and records per (d, k) node just what rebuilding
//   the winning path takes: which move made it (deletion or insertion) and how long its snake was,
//   in triangular typed arrays. The winning path is then walked backwards and its runs merged,
//   which is the same run list the reference's component chain gives (its addToPath merges
//   consecutive runs of a kind the same way). If a search would run past the storage bound, the
//   entry falls back to a faithful port of the reference search on the same integer tokens, so
//   the answer is the reference's for every input, not only for ones that fit the fast path.
// - The patch text is then built by the reference's own rule: the header line, change runs listing
//   deletions before insertions, hunks with 3 kept lines of context, runs at most 6 kept lines
//   apart sharing a hunk, and a "%" line after any line written without its newline.

const FORMAT = 'makefun-diff/1';
const CONTEXT = 3;
const KEEP = '=';
const DELETE = '-';
const INSERT = '+';

/** Deepest search the triangular node storage is sized for; deeper searches take the fallback. */
const MAX_TRI_D = 7000;
const ABSENT = -1000000000;

/**
 * A text's lines as integer tokens. Returns the split parts (for writing the patch later), the
 * token array, and per line whether it ends with "\n". The empty text has no lines; a text that
 * ends with "\n" has no extra last line; any other last part is a line without a newline.
 */
function tokenize(text, ids) {
  const parts = text.split('\n');
  const nParts = parts.length;
  const lastBare = parts[nParts - 1] !== '';
  const count = lastBare ? nParts : nParts - 1;
  const toks = new Int32Array(count);
  const endsNl = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    const part = parts[i];
    let id = ids.get(part);
    if (id === undefined) {
      id = ids.size;
      ids.set(part, id);
    }
    const nl = i < nParts - 1 ? 1 : 0;
    endsNl[i] = nl;
    toks[i] = id * 2 + nl;
  }
  return { parts, toks, endsNl, count };
}

/**
 * The reference search itself, on integer tokens, with its linked path components: the fallback
 * for searches deeper than the fast path's storage. Returns merged runs [{ kind, count }].
 */
function editRunsReference(a, b) {
  const oldLen = a.length;
  const newLen = b.length;
  const addToPath = (path, kind, oldPosInc) => {
    const last = path.lastComponent;
    if (last !== undefined && last.kind === kind) {
      return { oldPos: path.oldPos + oldPosInc, lastComponent: { count: last.count + 1, kind, previousComponent: last.previousComponent } };
    }
    return { oldPos: path.oldPos + oldPosInc, lastComponent: { count: 1, kind, previousComponent: last } };
  };
  const extractCommon = (path, diagonal) => {
    let oldPos = path.oldPos;
    let newPos = oldPos - diagonal;
    let common = 0;
    while (newPos + 1 < newLen && oldPos + 1 < oldLen && a[oldPos + 1] === b[newPos + 1]) {
      newPos++;
      oldPos++;
      common++;
    }
    if (common > 0) path.lastComponent = { count: common, kind: KEEP, previousComponent: path.lastComponent };
    path.oldPos = oldPos;
    return newPos;
  };
  const runsOf = (lastComponent) => {
    const runs = [];
    for (let c = lastComponent; c !== undefined; c = c.previousComponent) runs.push({ kind: c.kind, count: c.count });
    return runs.reverse();
  };
  const maxEdit = oldLen + newLen;
  const offset = maxEdit + 1;
  const bestPath = new Array(2 * maxEdit + 3);
  bestPath[offset] = { oldPos: -1, lastComponent: undefined };
  let newPos = extractCommon(bestPath[offset], 0);
  if (bestPath[offset].oldPos + 1 >= oldLen && newPos + 1 >= newLen) return runsOf(bestPath[offset].lastComponent);
  for (let d = 1; d <= maxEdit; d++) {
    for (let k = -d; k <= d; k += 2) {
      const removePath = bestPath[offset + k - 1];
      const addPath = bestPath[offset + k + 1];
      if (removePath !== undefined) bestPath[offset + k - 1] = undefined;
      const canRemove = removePath !== undefined && removePath.oldPos + 1 < oldLen;
      const canAdd = addPath !== undefined && addPath.oldPos - k < newLen;
      if (!canRemove && !canAdd) {
        bestPath[offset + k] = undefined;
        continue;
      }
      const byDeletion = canRemove ? removePath.oldPos + 1 : -2;
      const byInsertion = canAdd ? addPath.oldPos : -2;
      const path = byDeletion >= byInsertion ? addToPath(removePath, DELETE, 1) : addToPath(addPath, INSERT, 0);
      newPos = extractCommon(path, k);
      if (path.oldPos + 1 >= oldLen && newPos + 1 >= newLen) return runsOf(path.lastComponent);
      bestPath[offset + k] = path;
    }
  }
  throw new Error('makefun-diff: the search ended without reaching both ends');
}

/**
 * The same search on typed arrays. Node (d, k) sits at index d*(d+1)/2 + (k+d)/2 of choice[]
 * (1 = made by a deletion, 2 = by an insertion, 0 = the d = 0 node) and snake[] (its snake's
 * length). Returns the merged runs of the first path that reaches both ends, or null when the
 * search runs past MAX_TRI_D (the caller then takes the reference search).
 */
function editRunsFast(a, b) {
  const oldLen = a.length;
  const newLen = b.length;
  const cap = Math.min(oldLen + newLen, MAX_TRI_D);
  const entries = ((cap + 1) * (cap + 2)) / 2;
  const wide = Math.max(oldLen, newLen) > 65535;
  const snake = wide ? new Uint32Array(entries) : new Uint16Array(entries);
  const choice = new Uint8Array(entries);
  const rowSize = 2 * cap + 3;
  let prev = new Int32Array(rowSize).fill(ABSENT);
  let cur = new Int32Array(rowSize).fill(ABSENT);
  const off = cap + 1;

  // d = 0, k = 0: the path that has consumed nothing, extended along its snake.
  let x = -1;
  let y = -1;
  while (x + 1 < oldLen && y + 1 < newLen && a[x + 1] === b[y + 1]) {
    x++;
    y++;
  }
  snake[0] = x + 1;
  prev[off] = x;
  if (x + 1 >= oldLen && y + 1 >= newLen) return rebuild(snake, choice, 0, 0, x);

  for (let d = 1; d <= cap; d++) {
    const base = (d * (d + 1)) / 2;
    for (let k = -d; k <= d; k += 2) {
      const rem = prev[off + k - 1];
      const add = prev[off + k + 1];
      const canRemove = rem !== ABSENT && rem + 1 < oldLen;
      const canAdd = add !== ABSENT && add - k < newLen;
      if (!canRemove && !canAdd) {
        cur[off + k] = ABSENT;
        continue;
      }
      const byDeletion = canRemove ? rem + 1 : -2;
      const byInsertion = canAdd ? add : -2;
      let nx;
      let ch;
      if (byDeletion >= byInsertion) {
        nx = rem + 1;
        ch = 1;
      } else {
        nx = add;
        ch = 2;
      }
      let ny = nx - k;
      const startX = nx;
      while (nx + 1 < oldLen && ny + 1 < newLen && a[nx + 1] === b[ny + 1]) {
        nx++;
        ny++;
      }
      const idx = base + (k + d) / 2;
      choice[idx] = ch;
      snake[idx] = nx - startX;
      cur[off + k] = nx;
      if (nx + 1 >= oldLen && ny + 1 >= newLen) return rebuild(snake, choice, d, k, nx);
    }
    const swap = prev;
    prev = cur;
    cur = swap;
  }
  return null;
}

/** The winning path's runs, walked backwards from its last node and merged, in forward order. */
function rebuild(snake, choice, dEnd, kEnd, xEnd) {
  const rev = [];
  let d = dEnd;
  let k = kEnd;
  let x = xEnd;
  while (d > 0) {
    const idx = (d * (d + 1)) / 2 + (k + d) / 2;
    const s = snake[idx];
    if (s > 0) rev.push(KEEP, s);
    x -= s;
    if (choice[idx] === 1) {
      rev.push(DELETE, 1);
      x -= 1;
      k -= 1;
    } else {
      rev.push(INSERT, 1);
      k += 1;
    }
    d -= 1;
  }
  if (snake[0] > 0) rev.push(KEEP, snake[0]);
  const runs = [];
  for (let i = rev.length - 2; i >= 0; i -= 2) {
    const kind = rev[i];
    const count = rev[i + 1];
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === kind) last.count += count;
    else runs.push({ kind, count });
  }
  return runs;
}

/** The edit runs of the middle (already prefix/suffix-trimmed) token arrays. */
function editRuns(a, b) {
  if (a.length + b.length <= 1) {
    // One side empty or both: the search below handles it, but the trivial shapes are cheaper
    // to state directly, and they are exactly what the search returns for them.
    if (a.length === 0 && b.length === 0) return [];
    if (a.length === 0) return [{ kind: INSERT, count: b.length }];
    if (b.length === 0) return [{ kind: DELETE, count: a.length }];
  }
  const fast = editRunsFast(a, b);
  return fast !== null ? fast : editRunsReference(a, b);
}

/** A line as the patch writes it: its op, the line, and "%" on its own line when it had none. */
function written(op, tok, at) {
  const part = tok.parts[at];
  return tok.endsNl[at] === 1 ? `${op}${part}\n` : `${op}${part}\n%\n`;
}

/** makefun-diff 1.0.0's patch of input.old into input.new, computed faster. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const ids = new Map();
  const A = tokenize(input.old, ids);
  const B = tokenize(input.new, ids);
  const a = A.toks;
  const b = B.toks;
  const n = A.count;
  const m = B.count;

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;

  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  runs.push(...editRuns(a.subarray(prefix, n - suffix), b.subarray(prefix, m - suffix)));
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // The change runs: each a stretch of deletions and insertions between two kept lines.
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
    let c = changes[changes.length - 1];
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
    const h = hunks[hunks.length - 1];
    const prev = h === undefined ? undefined : h[h.length - 1];
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }

  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written(KEEP, A, at));
      for (let i = 0; i < c.dels; i++) out.push(written(DELETE, A, c.o + i));
      for (let i = 0; i < c.ins; i++) out.push(written(INSERT, B, c.p + i));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written(KEEP, A, at));
  }
  return out.join('');
}
