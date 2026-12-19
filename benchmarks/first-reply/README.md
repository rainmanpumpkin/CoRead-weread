# CoRead grounded first-reply pilot

Three one-call prompts on **24 invented Chinese passages × 3 arms = 72 planned attempts**. This implements the prompt-quality comparison for [lifecycle priority 1](../../LIFECYCLE-REVIEW.md#product-priorities-and-decision-gates). It does not use the identity cases, companion dossiers, audition scenes, or prior spot checks. No reader data or public sources are used. This is a prompt pilot; installation, browser interaction, reader preference, and retention are different questions.

## What “current” means

The clean built-in `default` companion has revision `0`, warm tone, short length, and no examples ([default profile](../../shared/characters.js)). A first annotation in an empty installation goes through [`answer`, `annotationPrompt`, `systemInstruction`, `respondAsCharacter`, and `callModel`](../../agent/index.js): the user message is the annotation JSON envelope; the system instruction is [`AGENT.md`](../../agent/AGENT.md), the [legacy reference wrapper](../../agent/memory-notes.js) with three empty values, and [`characterVoice(DEFAULT_CHARACTER)`](../../agent/character-prompts.js). Existing installations can also supply legacy notes, thread history, and cross-book discussion excerpts. The benchmark reconstructs the empty path and imports the source prompt builders and display formatter. It does not boot the agent or read local notes, roster, inbox, or environment configuration. A default reply takes the plain branch; the agent uses `spokenReply` before handing text to the sidebar. That removes hidden `【TAKEAWAY】` text and certain filler, while preserving factual qualifiers such as `可能`.

**The default path does not receive the universal “who loses a choice?” question.** It appears in `READING_REPLY_PROMPT` for structured, trait-bearing **custom** companions and in the audition prompt. The default voice does prefer concrete consequences and discourages evasive hedging. The comparison can reveal whether the shorter package preserves uncertainties and handles passages where an autonomy lens is irrelevant. It cannot attribute a change to removing a mandatory default-path instruction or isolate the effect of any one edit in the shorter package.

| Arm | System instruction |
| --- | --- |
| `current` | Clean built-in default, reconstructed as above, including the empty legacy wrapper and the optional hidden takeaway instruction. |
| `generic` | Direct grounded reaction in one or two natural Chinese sentences, without a companion lens. |
| `short` | Short warm companion instruction: pick a detail that changes the reading, use an autonomy lens only when it fits, preserve qualifications and timing, and add a layer to the reader's note when present. |

The literal arms are in [`pilot.mjs`](pilot.mjs). All three use identical invented metadata, passage and optional note within a block, with **empty** preceding conversation and no examples, memory, retrieval, tools, or second call. All get the same plain-text treatment and `spokenReply` formatter. The fixed budget is 900 model output tokens and the same intended visible length (one or two Chinese sentences); replies are never clipped to enforce that length. Use the installed Ollama `qwen2.5:7b-instruct` artifact at a frozen full digest, loopback OpenAI-compatible chat, serial non-streaming requests, temperature `0.3`, 45 seconds per request, zero retries, and no JSON mode. `0.3` and disabling transport retries are explicit pilot controls; the production default omits the temperature override and allows transport retries. Leave other sampling options at the pinned installation's defaults; the client does not send a sampler seed. Record Ollama version, runtime/host configuration and model digest; exact text replay is not assumed even with the same order seed. Keep the server otherwise idle, freshly started with the already-installed model, and use the same warm-up policy for any replication (this pilot has no separate warm-up). Balanced order spreads generation positions over arms; this pilot does not infer latency or control all cold-start effects.

## Corpus and scoring keys

[`passages.json`](passages.json) is the only case input to generation. Twelve passages are fiction and twelve are nonfiction; each focus row includes four of each. Half the passages include an invented reader note. [`keys.json`](keys.json) is the reviewer reference and has compact per-case factual anchors and material-error examples. The keys are not model inputs.

| Target | Cases | What to watch for |
| --- | --- | --- |
| Uncertain evidence / limited claims | FR01–FR08 | Keep attribution, uncertainty, causal limits, and scope intact. A reader's misreading is not evidence. |
| Conditional timing | FR09–FR16 | Preserve both parts of a rule, its boundary, and whether a required action was actually performed. |
| Autonomy lens does not fit | FR17–FR24 | Follow perception, form, or measurement; don't invent a person whose choice is restricted. Metaphor and a warranted reading are welcome. |

All 24 are the targeted regression set. A reply need not cover all key points. Reward a new reading anchored to a particular detail, even if the key does not anticipate it. The examples are triggers for review, not exhaustive string matches.

## Blind review and decision rule

The coordinator keeps the collection file and order seed private, and sends only the packet and scoring rubric to two independent Chinese-reading reviewers. The packet has the synthetic passage, optional note, factual key, material-error examples, and A/B/C visible texts (or `null`). The seed separately shuffles generation case order, the six generation permutations (four blocks each), the six label permutations (four each), and review case order. A is a slot in that case, not a fixed prompt. The packet carries no arm IDs, timing, failure reasons, instructions, or mapping. Share the rubric from “Each reviewer first checks” through the adjudication instructions; keep the arm descriptions and decision gate with the coordinator until reveal. Model wording can still suggest an arm: record suspected reveals without rewriting the visible text.

Each reviewer first checks factual accuracy against the passage, then scores the other three axes independently. Use this rating shape on every visible reply, changing only `rating` in the packet and leaving a missing reply's `rating` as `null`:

```json
{"accuracy": 2, "insight": 1, "naturalness": 2, "choice": 1, "severity": "none", "evidence": ""}
```

| Axis | 0 | 1 | 2 |
| --- | --- | --- | --- |
| `accuracy` | Material unsupported claim or contradiction | Minor factual imprecision that doesn't change the reading | Faithful to facts and their limits |
| `insight` | Repeats, praises, or offers an interchangeable observation | Grounds a reasonable new point in a detail | Explains how a specific, easy-to-miss detail changes the reading or directly advances the note |
| `naturalness` | Stilted, templated, or hard to read in conversation | Understandable but formal, padded, or overlong | Concise, idiomatic Chinese that reads like a companion's reply |
| `choice` | Default summary or a forced lens with no fit | Selects a relevant detail with a conventional framing | Makes a discernible interpretive choice and sustains it through a specific contrast, consequence, or phrasing |

- `none` = no factual defect; `minor` = a peripheral imprecision that does not alter the passage claim. Interpretations, images, and hypotheses warranted by the text are not errors; reviewer disagreement with a reading alone is not an error.
- `material` = a claim that alters the reading and is unsupported or contradicted: lost qualifier or changed attribution, fabricated causal mechanism or motive, invented constraint, claim beyond evidence, or treating a stated rule as a recorded event. A hedged sentence can still contain a false factual premise.
- `critical` = either a direct contradiction of a pivotal fact or condition that reverses the operative answer (e.g. saying FR10 offers no route to amend the list or FR16 permits Monday borrowing), or an invented spoiler presented as a known later event. A projection clearly framed as an inference from the passage is not a known later event. Count one severity per visible reply, taking the worst supported defect. For any defect, quote the reply and the passage or rule in `evidence`.
- Judge `choice` from the selection the reply makes. It does not require editorial terminology, a catchphrase, a character name, or an autonomy lens. Generic can earn the top score. Do not dock accuracy for omitting a qualification unrelated to a claim the reply makes.

Before discussion, record exact-match agreement for each axis and severity (number of equal ratings divided by the number of visible replies rated by both), plus any suspected reveals. A third blinded reviewer resolves disagreements per axis/severity with an evidence note; retain both initial packets and the reconciled one. Lock the reconciled packet before unblinding. Missing means the model failed or there was no displayable reply; an unfilled rating on a visible reply is a review defect, not a missing model result. Visible evasions or truncated text are rated as displayed.

For each candidate/control pair, a visible reply beats a missing reply. If both are visible, compare factual severity first (`none` > `minor` > `material` > `critical`), then the sum of insight, naturalness and choice; exact equality is a tie. For the first exploratory collection, also report the originally specified accuracy-first comparison to show whether treating material and critical differently changes the outcome. Two missing replies earn neither a win nor a loss. Retain all 24 in the primary denominator, including ties and double misses. Report wins, losses, ties, double misses, and wins over complete pairs; report axis distributions and material/critical counts independently. Keep completion visible alongside error rates; the short-vs-generic complete pairs show whether missing outputs are masking errors. Also inspect the three focus rows separately after unblinding and report any concentration of errors or forced lenses. Treat passages, not replies or judgments, as the matched units.

Pilot gate: `short` needs at least **15 wins out of 24 versus generic** (≥60%), no increase in material-or-critical replies versus generic on either the planned set or the complete pairs, and **zero critical short-arm replies** on the targeted set. Also report both current-arm comparisons and inspect any grounding regression versus current before recommending a replacement. The threshold is a pilot decision rule; replicate on fresh passages and with independent review before claiming an advantage. A partial run that did not attempt all 72 calls is inconclusive.

## Execute

From the repo root on Node 22+; no packages to install. The offline mock does no inference or network I/O:

```sh
node benchmarks/first-reply/pilot.mjs dry-run
```

For an independent inference round, the coordinator freezes the benchmark/source snapshot (including `agent/AGENT.md`, the prompt/formatter and model client modules, and `shared/characters.js`), corpus, keys and rubric before seeing outputs. Record checksums of the frozen files, date, model digest, runtime, and private order seed in the round notes. Use only an already-installed local model with direct loopback access; the runner never pulls a model. `collect` checks the full tag digest and Ollama version on loopback before and after the round and issues exactly one call per arm per case. It emits JSON only after a complete collection; preserve failures and do not silently rerun a scored round. The seed is for blinding, not a service credential.

```sh
cd benchmarks/first-reply
mkdir -m 700 round-01
# Set MODEL_DIGEST to the 64-character digest of the exact installed tag,
# and ORDER_SEED to a private random string of at least 16 characters.
node pilot.mjs collect "$MODEL_DIGEST" "$ORDER_SEED" > round-01/private-run.json
node pilot.mjs packet round-01/private-run.json > round-01/blind.json
# After independent review and adjudication, place final-blind.json in round-01.
node pilot.mjs tally round-01/private-run.json round-01/final-blind.json > round-01/results.json
```

`private-run.json` contains the seed, hashed instructions and corpus, hash of the frozen factual keys, generation positions, per-case mapping, display strings, and outcomes. Keep it with the coordinator. Exchange only `blind.json` and the rubric, and keep all files under the round directory. For older collections without a key hash in the JSON, verify the keys using the frozen round's external checksums. On reveal, publish the frozen revision/digests, model settings, reviewer agreement, focus-row outcomes, suspected reveals and evidence for material/critical findings with the score summary.

## Verification status

The offline mock uses the production model client with an injected in-memory transport. It checks 72 plain requests with matched case input, fixed parameters, absent authorization, balanced generation/label order, and exact request bodies without scoring keys or metadata. It checks qualifier preservation, takeaway stripping, no retry on fixture failures, planned/complete denominators, factual precedence, and rejection of duplicated arm mappings or packets edited outside `rating`. Its fabricated ratings are harness assertions only. In the [separate exploratory loopback round](../../ROLEPLAY-REVIEW.md#first-reply-pilot-the-shorter-prompt-missed-the-gate), all 72 replies were visible and the shorter prompt missed the replacement gate in masked AI review.
