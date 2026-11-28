// Fast line diff producing makefun-diff 1.0.0's exact patch format and edit script.
//
// Design (clean-room, written for this entry):
//   * Lines are interned to small integer ids through one Map per case, so
//     the Myers search compares ints instead of strings.
//   * The search is the contest's rule, unchanged: common prefix, common
//     suffix, then Myers's greedy frontier where each diagonal keeps the
//     path reaching furthest into the old text, a deletion wins a tie
//     against an insertion, no move may pass either text's end, and edge
//     diagonals are not pruned.
//   * Where a naive port keeps a linked list of run objects per frontier
//     path, this search keeps only, per (edits d, diagonal k) step, two
//     ints in flat triangular arrays: the step's predecessor step and its
//     old-text position after the snake. The winning step's chain is walked
//     back once at the end to rebuild the runs. Nothing is allocated inside
//     the search loop, so its cost per step is a few typed-array accesses.
//   * The patch writer follows the stated format: header line, hunks with 3
//     context lines, runs merged when at most 6 kept lines apart, deletions
//     before insertions inside a run, and a "%" line after a final line
//     that has no newline of its own.

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;
const CONTEXT = 3;

/** Intern one text's lines into out (an Int32Array): returns the line count. */
function internLines(text, map, table, out) {
  const parts = text.split('\n');
  const last = parts.length - 1;
  let n = 0;
  for (let i = 0; i < last; i++) {
    const line = parts[i] + '\n';
    let id = map.get(line);
    if (id === undefined) {
      id = table.length;
      table.push(line);
      map.set(line, id);
    }
    out[n++] = id;
  }
  if (parts[last] !== '') {
    const line = parts[last];
    let id = map.get(line);
    if (id === undefined) {
      id = table.length;
      table.push(line);
      map.set(line, id);
    }
    out[n++] = id;
  }
  return n;
}

/**
 * The edit runs of aIds[a0..a0+aLen) into bIds[b0..b0+bLen) under the
 * contest's Myers rule, as two parallel arrays (kinds, counts) in order.
 * Search positions are "last line consumed" indices relative to the slice
 * starts, so the start is (-1, -1) and diagonal k holds x - y = k.
 */
function editRuns(aIds, a0, aLen, bIds, b0, bLen) {
  // Flat history: step (d, k) sits at index d*(d+1)/2 + (k+d)/2.
  let cap = 1 << 22;
  let prevStep = new Int32Array(cap);
  let stepX = new Int32Array(cap);
  function grow(need) {
    let ncap = cap;
    while (ncap <= need) ncap *= 2;
    const np = new Int32Array(ncap);
    np.set(prevStep);
    prevStep = np;
    const nx = new Int32Array(ncap);
    nx.set(stepX);
    stepX = nx;
    cap = ncap;
  }

  // Frontier over diagonals, indexed by k + offset: each live path's
  // furthest old-text position, stored as x + 2 so that 0 marks "no path".
  const maxEdit = aLen + bLen;
  const offset = maxEdit + 1;
  const bpV = new Int32Array(2 * maxEdit + 3);

  // d = 0: the bare snake from the start.
  let x = -1;
  let y = -1;
  while (x + 1 < aLen && y + 1 < bLen && aIds[a0 + x + 1] === bIds[b0 + y + 1]) {
    x++;
    y++;
  }
  prevStep[0] = -1;
  stepX[0] = x;
  bpV[offset] = x + 2;
  if (x + 1 >= aLen && y + 1 >= bLen) return finish(0, x, 0, 0);

  let winIdx = -1;
  let winX = -1;
  let winD = 0;
  let winK = 0;
  outer: for (let d = 1; d <= maxEdit; d++) {
    const rowBase = (d * (d + 1)) / 2;
    const prevBase = ((d - 1) * d) / 2;
    if (rowBase + d >= cap) grow(rowBase + d);
    for (let k = -d; k <= d; k += 2) {
      const idx = rowBase + (k + d) / 2;
      const remIdx = offset + k - 1;
      const addIdx = offset + k + 1;
      const remV = bpV[remIdx];
      const remLive = remV !== 0;
      const remX = remV - 2;
      // Nothing else reads diagonal k - 1 at this d.
      if (remLive) bpV[remIdx] = 0;
      const addV = bpV[addIdx];
      const addLive = addV !== 0;
      const addX = addV - 2;

      const canRemove = remLive && remX + 1 < aLen;
      const canAdd = addLive && addX - k < bLen;
      if (!canRemove && !canAdd) {
        bpV[offset + k] = 0;
        continue;
      }
      // The candidate further into the old text wins; a tie goes to deletion.
      const byDeletion = canRemove ? remX + 1 : -2;
      const byInsertion = canAdd ? addX : -2;
      let px;
      if (byDeletion >= byInsertion) {
        px = remX + 1;
        prevStep[idx] = prevBase + (k - 1 + (d - 1)) / 2;
      } else {
        px = addX;
        prevStep[idx] = prevBase + (k + 1 + (d - 1)) / 2;
      }
      // The snake: every line equal in both, as far as it goes.
      let py = px - k;
      while (px + 1 < aLen && py + 1 < bLen && aIds[a0 + px + 1] === bIds[b0 + py + 1]) {
        px++;
        py++;
      }
      stepX[idx] = px;
      if (px + 1 >= aLen && py + 1 >= bLen) {
        winIdx = idx;
        winX = px;
        winD = d;
        winK = k;
        break outer;
      }
      bpV[offset + k] = px + 2;
    }
  }
  if (winIdx < 0) throw new Error('diff: the search ended without reaching both ends');
  return finish(winIdx, winX, winD, winK);

  // Walk the winning step's predecessor chain back to the start, collecting
  // the runs in reverse (a snake's kept lines, then the edit before it),
  // then reverse and coalesce neighbouring runs of one kind.
  function finish(idx, endX, d, k) {
    const kinds = [];
    const counts = [];
    let cur = idx;
    let cx = endX;
    let cd = d;
    let ck = k;
    for (;;) {
      const prev = prevStep[cur];
      if (prev < 0) {
        // The d = 0 step: its snake ran from x = -1.
        if (cx + 1 > 0) {
          kinds.push(KEEP);
          counts.push(cx + 1);
        }
        break;
      }
      const pd = cd - 1;
      const pk = 2 * (prev - (pd * (pd + 1)) / 2) - pd;
      const px = stepX[prev];
      const isDel = pk === ck - 1;
      const keep = cx - px - (isDel ? 1 : 0);
      if (keep > 0) {
        kinds.push(KEEP);
        counts.push(keep);
      }
      kinds.push(isDel ? DELETE : INSERT);
      counts.push(1);
      cur = prev;
      cx = px;
      cd = pd;
      ck = pk;
    }
    kinds.reverse();
    counts.reverse();
    // Coalesce adjacent runs of the same kind (single edits were pushed one
    // at a time; the reference's runs are maximal).
    const ok = [];
    const oc = [];
    for (let i = 0; i < kinds.length; i++) {
      if (ok.length > 0 && ok[ok.length - 1] === kinds[i]) oc[oc.length - 1] += counts[i];
      else {
        ok.push(kinds[i]);
        oc.push(counts[i]);
      }
    }
    return [ok, oc];
  }
}

/** A line as the patch writes it: op, the line, and "%" when it had no newline. */
function written(parts, op, line) {
  if (line.charCodeAt(line.length - 1) === 10) parts.push(op + line);
  else parts.push(op + line + '\n%\n');
}

/** makefun-diff's patch of input.old into input.new, computed faster. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('diff: the input is { old, new }, two strings');
  }
  const map = new Map();
  const table = [];
  const aBuf = new Int32Array(input.old.length + 1);
  const bBuf = new Int32Array(input.new.length + 1);
  const n = internLines(input.old, map, table, aBuf);
  const m = internLines(input.new, map, table, bBuf);
  const a = aBuf.subarray(0, n);
  const b = bBuf.subarray(0, m);

  // Common prefix, then common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;

  const mid = editRuns(a, prefix, n - prefix - suffix, b, prefix, m - prefix - suffix);
  const kinds = [];
  const counts = [];
  if (prefix > 0) {
    kinds.push(KEEP);
    counts.push(prefix);
  }
  for (let i = 0; i < mid[0].length; i++) {
    kinds.push(mid[0][i]);
    counts.push(mid[1][i]);
  }
  if (suffix > 0) {
    kinds.push(KEEP);
    counts.push(suffix);
  }

  // Change runs: stretches of deletions and insertions between kept lines,
  // each recorded at old line o and new line p with its two counts.
  const chO = [];
  const chP = [];
  const chD = [];
  const chI = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (let i = 0; i < kinds.length; i++) {
    const kind = kinds[i];
    const count = counts[i];
    if (kind === KEEP) {
      o += count;
      p += count;
      continue;
    }
    const lastIdx = chO.length - 1;
    if (lastIdx < 0 || chO[lastIdx] + chD[lastIdx] !== o || chP[lastIdx] + chI[lastIdx] !== p) {
      chO.push(o);
      chP.push(p);
      chD.push(0);
      chI.push(0);
    }
    const idx = chO.length - 1;
    if (kind === DELETE) {
      chD[idx] += count;
      o += count;
      deleted += count;
    } else {
      chI[idx] += count;
      p += count;
      inserted += count;
    }
  }

  // Hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunkStart = [];
  const hunkEnd = []; // exclusive change index
  for (let ci = 0; ci < chO.length; ci++) {
    const hs = hunkStart.length - 1;
    if (hs >= 0) {
      const prev = hunkEnd[hs] - 1;
      if (chO[ci] - (chO[prev] + chD[prev]) <= 2 * CONTEXT) {
        hunkEnd[hs] = ci + 1;
        continue;
      }
    }
    hunkStart.push(ci);
    hunkEnd.push(ci + 1);
  }

  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunkStart.length} deleted=${deleted} inserted=${inserted}\n`];
  for (let h = 0; h < hunkStart.length; h++) {
    const first = hunkStart[h];
    const last = hunkEnd[h] - 1;
    const oldStart = Math.max(0, chO[first] - CONTEXT);
    const newStart = chP[first] - (chO[first] - oldStart);
    const after = Math.min(CONTEXT, n - (chO[last] + chD[last]));
    const oldEnd = chO[last] + chD[last] + after;
    const newEnd = chP[last] + chI[last] + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (let ci = first; ci <= last; ci++) {
      for (; at < chO[ci]; at++) written(out, '=', table[a[at]]);
      for (let i = 0; i < chD[ci]; i++) written(out, '-', table[a[chO[ci] + i]]);
      for (let i = 0; i < chI[ci]; i++) written(out, '+', table[b[chP[ci] + i]]);
      at = chO[ci] + chD[ci];
    }
    for (; at < oldEnd; at++) written(out, '=', table[a[at]]);
  }
  return out.join('');
}
