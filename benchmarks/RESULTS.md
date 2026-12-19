# Matched comparison: December 2026

Apple M5, macOS arm64 (Darwin 25.6.0), Node v24.18.0. Baseline: `ece41a4a55ae2f15018eda8648a1d3f06e1632ac`. All runs used synthetic data. The tables below use candidate runtime hash `9405de2321c77877f1952f19aab7d2bc5adc1b43d18d549172bb0158ceda1962`, with SQLite queue-head and thread index seeks enforced by the queries. [`matched-summary.json`](matched-summary.json) records the earlier, wider matrix (candidate hash `5ee13553f27cf2e660f3f900371f8f6823024ff82a18a840e68512c8ebd7da5d`; 1,000 and 100,000 rows per stream, 0 and 24 recall source books). The command below emits individual samples. Run it against the named snapshot and check the report's `candidateSourceSha256`; to use a source-only copy, add `--candidate "$SNAPSHOT" --baseline-repo .` from the repository root.

```sh
node benchmarks/compare.mjs --rows 100000 --profiles spread,skew \
  --samples 20 --restarts 6 --source-books 24 --sources-per-book 8
```

## Latency at 100,000 rows per stream

Times are median / p95 in milliseconds. Warm paths have 20 samples except the history-only new chat POST, which has 19 and reports its first sample separately. Restart paths have five samples; p95 is the largest of five. The first history lookup is cold at the process level; the filesystem page cache was not flushed. The three logs total 127.05 MB for spread and 126.65 MB for skew (decimal MB). There are 32 books, with 95,000 rows per stream in book 0 for skew, and 192 takeaways across 24 source books in both cases.

| Path | Spread `ece41a4` | Spread candidate JSONL | Spread SQLite | Skew `ece41a4` | Skew candidate JSONL | Skew SQLite |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Receiver restart to ready | 32.67 / 39.35 | 32.07 / 33.38 | 32.99 / 33.70 | 32.37 / 33.22 | 33.07 / 34.39 | 33.91 / 34.63 |
| Agent restart to ready | 33.30 / 35.59 | 34.27 / 35.65 | 50.62 / 50.99 | 36.45 / 43.16 | 35.63 / 36.80 | 51.65 / 53.16 |
| First `/state` after restart | 242.78 / 256.49 | 255.57 / 263.11 | 1.25 / 1.30 | 269.34 / 275.63 | 257.23 / 263.75 | 1.16 / 1.23 |
| Warm `/state`, full | 0.287 / 0.352 | 0.278 / 0.414 | 0.276 / 0.405 | 0.244 / 0.309 | 0.259 / 0.335 | 0.334 / 0.733 |
| Warm `/state`, conditional | 0.291 / 0.427 | 0.165 / 0.238 | 0.177 / 0.254 | 0.248 / 0.286 | 0.144 / 0.220 | 0.197 / 0.628 |
| Warm `/settings` control | 0.141 / 0.207 | 0.127 / 0.178 | 0.124 / 0.170 | 0.104 / 0.175 | 0.114 / 0.159 | 0.135 / 0.370 |
| Switch to another book | 13.02 / 14.74 | 0.314 / 0.373 | 0.445 / 0.487 | 15.61 / 18.35 | 0.334 / 0.392 | 1.09 / 1.65 |
| Switch back to book 0 | 13.37 / 15.14 | 0.269 / 0.638 | 0.265 / 0.289 | 34.37 / 38.46 | 0.250 / 0.715 | 0.677 / 0.925 |
| `/state` after visible POST | 13.24 / 14.46 | 0.296 / 0.378 | 0.524 / 0.567 | 37.05 / 57.48 | 0.273 / 0.386 | 0.562 / 0.930 |
| New chat POST, warm | 1.99 / 3.36 | 0.197 / 0.319 | 9.34 / 9.53 | 2.36 / 5.05 | 0.171 / 0.276 | 10.73 / 12.02 |
| Duplicate chat POST | 1.75 / 2.08 | 0.181 / 0.286 | 0.227 / 0.294 | 1.76 / 2.17 | 0.154 / 0.216 | 0.311 / 0.499 |
| First chat pickup after agent restart | 235.55 / 238.37 | 327.84 / 334.07 | 107.85 / 108.13 | 235.52 / 246.42 | 325.07 / 332.98 | 107.10 / 108.21 |
| Warm chat pickup | 28.57 / 51.24 | 18.03 / 61.06 | 86.93 / 134.52 | 18.42 / 28.78 | 18.40 / 63.51 | 87.84 / 135.47 |
| Warm annotation pickup | 54.32 / 71.52 | 31.24 / 37.02 | 84.79 / 87.75 | 47.05 / 59.14 | 31.66 / 40.54 | 84.32 / 88.24 |

### First launch, payload, import, and RSS

Each cell lists `ece41a4` / candidate JSONL / candidate SQLite, in that order. RSS is in MiB and is a single end-of-phase sample per process.

| Metric | 100,000 spread | 100,000 skew |
| --- | ---: | ---: |
| Receiver first launch to ready, ms | 30.59 / 38.59 / 32.97 | 30.85 / 38.59 / 35.93 |
| Agent first launch to ready, ms | 32.99 / 35.86 / 34.24 | 36.94 / 35.94 / 35.30 |
| First `/state`, ms | 235.97 / 254.27 / 1.23 | 263.20 / 263.83 / 1.16 |
| First chat POST after history warmup, ms | 2.52 / 14.31 / 10.27 | 2.96 / 14.49 / 11.73 |
| First chat pickup with fresh receiver and agent, ms | 322.03 / 414.34 / 108.27 | 323.14 / 407.55 / 107.51 |
| Warm full history JSON, bytes | 41,533 / 41,533 / 41,533 | 41,533 / 41,533 / 41,533 |
| Warm conditional history JSON, bytes | 41,533 / 180 / 180 | 41,533 / 180 / 180 |
| Other-book write: next `/state`, ms | 14.22 / 0.178 / 0.214 | 38.36 / 0.162 / 0.399 |
| Receiver RSS after history phase | 627.69 / 558.48 / 73.91 | 1,098.91 / 557.33 / 73.59 |
| Agent RSS after queue phase | 616.95 / 603.83 / 108.58 | 616.13 / 604.28 / 109.66 |

SQLite offline history import took 1.58 s / 2.47 s (spread / skew) and produced a 221.47 MB / 220.59 MB main database. In the earlier matrix at 1,000 rows per stream, spread/skew first state after restart was **3.96 / 4.36 ms** for baseline, **4.54 / 4.59 ms** for candidate JSONL, and **1.23 / 1.09 ms** for SQLite. Warm SQLite chat pickup at that size took **52.15 / 56.07 ms**, versus **18.08 / 17.87 ms** for candidate JSONL.

In the earlier matrix, removing the 24 recall source books barely changed annotation pickup. That control did not establish a recall-specific speedup.

Compared with `ece41a4`, SQLite cuts the first history lookup after restart by **194× for spread and 233× for skew** (ratios from unrounded medians). Adding the separately measured ready and history-read medians gives approximate gains of **8.0× and 8.6×**; these sums omit the `/settings` connection warm-up and are not observed end-to-end medians. Receiver RSS also falls at this corpus size. JSONL has the lowest median for warm visible-book reads after writes and new writes. Warm full-history responses remain close. Conditional response bodies are **231× smaller** for both candidate backends; this measures receiver response bytes, not extension rendering or the poll rate.

## What dominates SQLite warm pickup

A separate instrumented run of the **same** `9405de2…` runtime repeated both 100,000-row cases with 30 warm chats and 30 warm annotations each. The loopback model returned canned text. The four columns below are medians in milliseconds from this diagnostic run; the original tables remain the matched uninstrumented figures.

| Interval or operation | Spread chat | Skew chat | Spread annotation | Skew annotation |
| --- | ---: | ---: | ---: | ---: |
| HTTP POST to mock request receipt | 86.42 | 87.94 | 85.51 | 84.83 |
| HTTP POST to acknowledgement, with the agent running | 35.02 | 35.54 | 28.70 | 30.68 |
| Receiver write transaction | 33.74 | 34.37 | 27.82 | 29.90 |
| Legacy original-ID lookup within that transaction | 33.20 | 33.69 | 27.28 | 29.51 |
| `COMMIT` within that transaction | 0.30 | 0.43 | 0.17 | 0.19 |
| End of `COMMIT` to first nonempty agent head read | 51.79 | 51.23 | 50.37 | 48.33 |
| Agent head query alone | 0.14 | 0.16 | 0.14 | 0.16 |
| Head read to model fetch start | 1.85 | 1.88 | 2.90 | 3.21 |
| Model fetch start to mock receipt | 2.21 | 2.22 | 2.11 | 2.26 |

The 100 ms timer detected **118 of 120** warm requests; two were first seen through the filesystem watcher. For chat, commit-to-head p95 was 94–96 ms. Annotation follows the previous visible chat immediately, so its timing samples a different timer phase than the deliberately staggered chats. Treat the measured wait as specific to this schedule and machine. The separate 9–11 ms history-phase chat POST in the original table runs without an agent; it is not the POST component of the 87–88 ms warm pickup. The diagnosis does not measure real inference or reply rendering.

`EXPLAIN QUERY PLAN` on the imported schema shows `original_id` lookup using the primary key on `stream` alone. An unseen ID makes it walk the stream under the write transaction. Explicitly using the existing `entry_original` index seeks by `(stream, original_id)` and keeps `ORDER BY ordinal LIMIT 1` for retries against duplicate historical IDs. This is the first SQL change to test; keep the collision check for synthesized `legacy-*` IDs. The other change to test is an after-commit wake-up shared by the receiver and TTY enqueue paths, with the timer kept as a fallback if a notification is missed. Reducing the polling interval trades idle activity for lower delay. Neither proposal requires relaxing SQLite durability.

```sh
node benchmarks/compare.mjs --candidate "$SNAPSHOT" --rows 100000 \
  --profiles spread,skew --samples 30 --restarts 3 --source-books 24 \
  --variants sqlite --sqlite-queue-trace > sqlite-queue-trace.json

node benchmarks/compare.mjs --candidate "$SNAPSHOT" --baseline-repo . \
  --rows 100000 --profiles spread,skew --samples 20 --restarts 6 \
  --source-books 24 --variants sqlite,jsonl,baseline > matched-reverse.json
```

Reproduce the query plan without opening a data directory:

```sh
node --input-type=module - "$SNAPSHOT/shared/store.js" <<'NODE'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
const db = new DatabaseSync(':memory:')
db.exec(readFileSync(process.argv[2], 'utf8').match(/const schema = `([^`]+)`/)[1])
for (const index of ['', ' INDEXED BY entry_original']) {
  const sql = `EXPLAIN QUERY PLAN SELECT payload FROM entry${index}
    WHERE stream = ? AND original_id = ? ORDER BY ordinal LIMIT 1`
  console.log(db.prepare(sql).all(1, JSON.stringify('synthetic-new-id')).map(row => row.detail))
}
db.close()
NODE
```

The reverse-order control reproduced the main comparison on the same hash: first history reads after restart were 1.19–1.25 ms for SQLite, 259–281 ms for candidate JSONL, and 245–276 ms for baseline. Warm chat pickup was 80–82 ms for SQLite and 17–18 ms for candidate JSONL. This supports the backend differences while showing that the exact queue medians vary.

## Post-commit wake-up and indexed original-ID lookup

The follow-up snapshot `90adb003cc9923ad6bc7e6a1e47111c4a754eebc2140ebebfa7eefdff132f7c1` uses `entry_original` for the first matching original and writes a content-free signal file after committing a new input. Both HTTP and TTY inputs use this enqueue path. The agent watches the inbox and keeps polling every 100 ms. Use the same matched command at the top of this report to reproduce the run. Times are median / p95 in milliseconds; RSS is the single end-of-history sample in MiB.

| Path | Spread baseline | Spread JSONL | Spread SQLite | Skew baseline | Skew JSONL | Skew SQLite |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Receiver restart to ready | 31.70 / 33.06 | 32.36 / 33.92 | 33.54 / 34.33 | 33.17 / 33.49 | 32.47 / 34.90 | 33.96 / 35.96 |
| First `/state` after restart | 238.29 / 241.26 | 257.28 / 262.29 | 1.26 / 1.28 | 267.09 / 272.97 | 254.75 / 263.70 | 1.10 / 1.14 |
| Warm `/state`, full | 0.292 / 0.376 | 0.280 / 0.411 | 0.257 / 0.345 | 0.246 / 0.339 | 0.250 / 0.342 | 0.275 / 0.350 |
| New chat POST, warm | 2.22 / 3.47 | 0.198 / 0.273 | 0.378 / 0.573 | 2.40 / 5.39 | 0.175 / 0.379 | 0.398 / 0.529 |
| First chat pickup after agent restart | 235.39 / 239.40 | 330.03 / 337.83 | 15.29 / 15.73 | 244.07 / 245.81 | 327.37 / 330.93 | 14.47 / 15.65 |
| Warm chat pickup | 29.84 / 53.81 | 18.35 / 61.94 | 23.76 / 60.38 | 19.70 / 47.36 | 18.03 / 40.74 | 20.44 / 57.55 |
| Warm annotation pickup | 54.56 / 66.03 | 34.75 / 41.83 | 33.45 / 49.01 | 43.07 / 55.66 | 34.21 / 39.04 | 34.87 / 48.44 |
| Receiver RSS | 626.38 | 558.31 | 73.22 | 1,152.00 | 557.56 | 73.47 |

Warm SQLite chat pickup improved from 87–88 ms in the original snapshot to 20–24 ms and remained slightly slower than JSONL by median in these two workloads. The same follow-up trace command showed median original-ID lookups of **0.017–0.021 ms** and watcher pickup for **84 of 120** warm inputs. Commit-to-head medians were 14–17 ms for chat and 25–26 ms for annotation. The cold history lookup remained **189–243×** faster than baseline, or about **8–9×** if adding the separately measured startup medians. Offline import took 1.53–1.61 s. Full/conditional history bytes were unchanged from the original comparison. These measurements use a mock model and do not include inference or Chrome rendering.

Separate storage probes on synthetic fixtures measured an unchanged history with non-finite timestamps at 120.665 → 0.004 ms (100,000 rows), a committed duplicate during a held writer lock at 1,063.588 ms with `SQLITE_BUSY` → 0.008 ms with duplicate acknowledgement, and import of one 12 MiB JSONL line at 174.425 → 67.381 ms. These are targeted comparisons, not the matched workload above. A later write can still trigger a full legacy-history re-sort.

## Production line count and next cuts

See [the conversation-store review](STORE-REVIEW.md#rerun-with-both-ready-time-probes-removed) for a corrected run with observed spawn-to-first-history, spawn-to-mock-receipt, and spawn-to-visible-reply intervals. Its [consolidation plan](STORE-REVIEW.md#sequential-cuts-and-gates) budgets about 11 production lines saved, with behavioral and performance equivalence gates. Neither the 100× overall speed goal nor the 50%-less-code goal is met.

Production JS/HTML/JSON rose from **4,200 to 5,071 lines (+20.74%)** in the original snapshot and to **5,172 lines (+23.14%)** in the follow-up working tree, 3,072 over the 2,100-line goal. In the original snapshot, the 603 new lines across `shared/store.js`, `receiver/scripts/storage.js`, and `receiver/history.js` accounted for 69% of the 871-line net growth. Removing all 603 would still leave 4,468 lines and remove supported behavior.

| Candidate | Source in the snapshot | What to consolidate and preserve |
| --- | ---: | --- |
| Conversation lifecycle | `agent/index.js` and `receiver/index.js`: 766 lines; the three new storage/history files: 603 | Give both backends `enqueue`, `next`, `complete`, `history`, and request/reply lookups with common semantics. Share stream names, head arbitration, projection, and ordered message identity comparison; let each backend own reading and publication. Keep first matching input for retries, last matching input for prompt history, JSONL support for Node 22.9, atomic SQLite reply/takeaway/cursor commits, and offline downgrade. The 1,369 lines include unrelated controller code and are not a savings estimate. |
| Legacy byte I/O | `shared/data.js` and `receiver/scripts/storage.js` | Share JSONL line reading and validation where contracts match. Keep streaming import, raw payloads, original parsed ordinals, skipped-line reporting, same-timestamp order and missing-time fallback. Preserve malformed-cursor rejection, non-clobbering promotion, and exported credentials/config; a lossy reserialization or a `readFileSync` of all streams regresses those guarantees. |
| Browser workflow | `extension/`: 1,645 lines | Share the active-book check for chat/retry/memory and use one action binding for transcript controls. Bind the editor's shared scalar form fields once for load/save. Preserve stale-worker and pairing generations, draft/request IDs, keyed transcript focus/scroll, accepted captures, and unsaved preview. |
| Sources and model/gateway I/O | Character design and public-source files: 860 lines; `agent/model-client.js`, `agent/scripts/coldstart.js`, `agent/scripts/check-api.js`: 681 | Reuse MediaWiki request construction and article projection across exact subject/work lookups, without merging their identity checks. Share bounded fetch-body reading and cancellation between model and gateway adapters; keep provider-specific shapes, privacy/error handling, redirects, and existing CLI/voice behavior. |

For a working-tree count from the repository root (run on the relevant snapshot, with no private data files included):

```sh
git ls-files -co --exclude-standard -z -- '*.js' '*.html' '*.json' \
  ':(exclude)*.test.js' ':(exclude)benchmarks/**' | xargs -0 wc -l
git ls-tree -r --name-only ece41a4 | grep -E '\.(js|html|json)$' \
  | grep -vE '(^benchmarks/|\.test\.js$)' \
  | while IFS= read -r file; do git show "ece41a4:$file"; done | wc -l
```
