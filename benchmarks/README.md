# CoRead storage benchmark

`compare.mjs` compares the receiver and agent as shipped: baseline `ece41a4`, the candidate’s default JSONL path, and the same candidate with `COREAD_STORAGE=sqlite`. It archives baseline source from Git into a temporary directory, copies only candidate source, and gives each phase and backend fresh copies of the same synthetic data. It does not read receiver data, local profiles, or credentials. Provider traffic stays on loopback and the mock model answers immediately.

See [RESULTS.md](RESULTS.md) for the recorded comparison and its exact command.

Run from the repository root:

```sh
node benchmarks/compare.mjs > benchmark.json
```

- `--candidate <directory>` selects the candidate source. `--baseline <ref>` changes the Git baseline; `--baseline-repo <directory>` supplies its Git repository when the candidate is a source-only snapshot. The JSON names the resolved baseline commit and hashes the staged receiver, agent and shared source. That hash does not cover the extension or any private profile files. In a shared checkout, pass a frozen source directory to reproduce a specific hash.
- `--rows 1000,100000 --profiles spread,skew --books 32` sets rows **per stream**, across three streams. `spread` distributes rows evenly; `skew` puts 95% in book 0 and spreads the rest. The JSON includes actual bytes and counts by book.
- `--samples 20 --restarts 5` sets warm samples per path and process starts per phase. The first launch is one sample; the remaining starts are reported separately as restarts.
- `--source-books 24 --sources-per-book 8` sets the number of other books and takeaway rows per book scanned by annotation recall. Chat pickup does not include cross-book recall. Use `--source-books 24,0` to compare with a no-source control on the same source snapshot.
- `--variants baseline,jsonl,sqlite` can select a subset. `--sqlite-flag` passes `--experimental-sqlite` when needed. SQLite runs require a candidate with the offline `receiver/scripts/storage.js import` hook and a Node version that supports its API.
- `--sqlite-queue-trace` preloads instrumentation into the SQLite queue-phase children only. It records sender write transaction boundaries and statements, the agent's first nonempty queue-head read and its wake source, and the model fetch start. It relies on this version's SQLite statements and watch/timer entry points; keep it off for comparison figures. It does not change the stored data format, polling interval, or SQLite durability settings.
- `--launch-timing` records receiver and agent spawn-through-result intervals. It skips ready-time RSS probes for both processes so synchronous `ps` does not delay the first request; receiver RSS is still sampled after first history, and both processes are sampled at phase end.
- `--temp-root <directory>` puts the source archive and synthetic data under an existing scratch directory. The harness deletes its own working directory. Progress goes to stderr; stdout contains one JSON report on success.

The earlier `node benchmarks/history.mjs [checkout] [rows per log]` and `node benchmarks/queue.mjs [checkout] [rows per log]` commands still work as before. They time different entry points and should not be mixed into the matched series.

## Reading the report

| Path | What it measures |
| --- | --- |
| `receiverStart`, `receiverRestart`, `agentStart`, `agentRestart` | Process spawn to the service's ready log. First `/state` and first queue receipt are separate. |
| `receiver{Start,Restart}ToFirstState` | With `--launch-timing`, receiver spawn to receipt of the completed first `/state` response, including the `/settings` connection warm-up. |
| `agent{Start,Restart}ToFirstChatReceipt` | With `--launch-timing`, agent spawn through the first chat POST to mock receipt, with the receiver already listening and `/settings` connection warm-up complete. The initial launch has a fresh receiver; restarts reuse it. |
| `agent{Start,Restart}ToFirstChatVisible` | Same start as the receipt interval, ending when an HTTP `/state` probe finds the matching assistant reply and the agent is ready. The first launch also includes the receiver's first history read; queue visibility is probed every 10 ms after each unsuccessful response. |
| `stateFirst`, `stateFirstAfterRestart` | First authenticated history read after opening the connection with `/settings`. The filesystem page cache is not flushed. |
| `stateWarmFull`, `stateWarmConditional`, `settingsWarm` | Warm full history, repeated history revision, and a non-history HTTP control. Since baseline has no conditional contract, it returns its full payload; check `unchanged` and `bytes` before comparing. |
| `stateSwitchOther`, `stateSwitchHot` | Alternates a different book and book 0. Includes revisits; the default has more books than the candidate history cache can hold. |
| `chatPostFirst`, `chatPostWarm`, `chatPostDuplicate` | New chat submission and replay over the same HTTP endpoint. |
| `stateAfterVisiblePost`, `stateAfterOtherBookPost` | Read after an HTTP write, first to the visible book and then to a different book. Asserts that other-book writes do not change visible messages. |
| `queueChat*`, `queueAnnotation*` | Start of HTTP POST to mock provider receipt of the complete request body. `*AfterAck` excludes HTTP submission time and can be negative if the provider receives work first. `*Visible` includes the mock response, persistence, and the next successful HTTP visibility probe. First/restart annotation follows the first chat and includes any first-use recall work. |
| `sqliteQueueTrace` | Optional queue diagnosis. `wakes` counts the source of the first nonempty head read for each queue label. Intervals and statement durations are in `paths`; `events` contains child timestamps on the same host monotonic clock as the harness. A read can see a transaction just before the receiver's `COMMIT` call returns, so `CommitToHead` can be negative. |
| `historyOfflineImport`, `queueOfflineImport` | SQLite import and resulting main DB bytes. Import is outside the other measured paths. |
| RSS | `ps` samples resident memory in MiB at ready (unless `--launch-timing`), after the first history read, and at phase end. These are snapshots, not peaks. |

Each timed path reports individual samples and nearest-rank median/p95/min/max. Response `bytes` counts the JSON body, without headers. The harness checks seeded history hashes across backends and restarts, duplicate visibility, and that every queued request reaches the mock provider and has a visible result. In queue tests, it alternates chat and annotation and waits for the agent to return to `ready` before submitting more work; JSONL also verifies cursor advancement. Wall-clock values include OS scheduling; these are local, single-client results. JSONL and SQLite have different durability guarantees, and queue pickup includes file-watch and polling behavior as well as storage lookup. Variants run sequentially in the given order; for an ordering sensitivity check, reverse `--variants` in a separate run.
