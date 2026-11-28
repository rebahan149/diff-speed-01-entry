# Diff Speed — flat-frontier Myers diff

[![Competition](https://make.fun/badge/diff-speed-01-run-20261126.svg)](https://make.fun/c/diff-speed-01-run-20261126)
[![Rank](https://make.fun/badge/diff-speed-01-run-20261126/rebahan149/diff-speed-01-entry/rank.svg)](https://make.fun/c/diff-speed-01-run-20261126)
[![Reward](https://make.fun/badge/diff-speed-01-run-20261126/rebahan149/diff-speed-01-entry/reward.svg)](https://make.fun/c/diff-speed-01-run-20261126)

Entry for the make.fun bounty [Diff two texts faster](https://make.fun/c/diff-speed-01-run-20261126).

## What it does

A drop-in replacement for makefun-diff 1.0.0 that returns its exact patch string — byte-identical or the case fails — in less CPU time. `main.ts` is the driver; `solve.js` exports `run({old, new})`.

Approach, all clean-room:

- Lines are interned to integer ids through one Map per case.
- The contest's exact Myers semantics are preserved (common prefix/suffix, deletion wins ties, no edge pruning, snakes follow all equal lines), but the frontier history lives in flat triangular typed arrays as two ints per (d, k) step — no allocation inside the search loop.
- The winning step's predecessor chain is walked back once to rebuild coalesced runs; the patch writer follows the stated format (3 context lines, hunks merged when ≤6 kept lines apart, `%` line for a final unterminated line).

## Local benchmark (kit practice set)

- Correctness: kit scorer passed all 4 practice cases; `answers.json` byte-identical to the baseline's on every case. A separate fuzz run of **6,019 cases** (random small texts with heavy line reuse, mutation-generated edits, CRLF / no-trailing-newline / empty-text edges) produced **0 mismatches** against the reference implementation.
- Speed: median user CPU over the full driver, alternating rounds — **1.097 s vs the baseline's 1.703 s, about 1.55× faster**.
