# Multi-session continuity

> **Language:** [English](CONTINUIDADE.md) | [Português](../CONTINUIDADE.md)

Deterministic experiment in `bench/continuity.ts` to validate resumption after a session interruption.

## Scenario
1. Session 1 records the decision/contract for `calculateTotal` (`priceCents/qty → totalCents/itemCount`), creates a plan/checkpoint, suspends work with a Task Snapshot, and is terminated.
2. A commit changes the project during the interruption, leaving the Task Snapshot stale.
3. A new session 2 resumes work in two arms:
   - **without continuity**: project with no memory/plan/snapshot;
   - **with continuity**: stable injection + Project Snapshot + resumption via Task Snapshot with stale detection.

## Metrics and result
- With continuity: contract recovered, checkpoint recovered, next action recovered, snapshot injected, resumption ok, stale detected, **100%** acceptance on hidden criteria, **619 tokens** of context.
- Without continuity: contract/checkpoint/next action missing, **40%** acceptance (generic/visible criteria only), **207 tokens**.
- Acceptance delta: **+0.6**.
- **PASSED** 11/11 gates.

## Limitations
It is a deterministic simulation of the resumption protocol and context availability (the "agent" implements from the recovered contract). The live test in real OpenCode sessions is documented in the following sections; results are promising on efficiency and mixed on quality, with a ceiling effect on simple tasks.


## Live pilot with OpenCode (`bench/continuity-opencode.ts --live`)

Two real runs in new OpenCode sessions (`deepseek/deepseek-flash`), with a US$ 0.30 cap:

- **without continuity** (`build`, no memd): acceptance **1.0**, 21 steps, 68,401 tokens, US$ 0.015552, 42.1 s;
- **with continuity** (`software-engineer` + memd with contract note, plan/checkpoint, stale Task Snapshot and snapshot): acceptance **1.0**, 15 steps, 26,894 tokens, US$ 0.006431, 33.9 s;
- deltas: **−41,507 tokens (−60.7%)**, **−6 steps**, **−US$ 0.009121**, **−8.2 s**;
- **PASSED 11/11 gates** (acceptance not worse, reduction in tokens/steps/cost/time, seed/snapshot ready, cost within cap).

Important limitation: acceptance was saturated at 1.0 in both arms — the conventional model also solved the contract for this specific task. Therefore this pilot proves **efficiency/resumption gain** in the modeled scenario, not quality gain; longer/more ambiguous tasks and multiple repetitions are needed to demonstrate acceptance difference and learning. Cost of the recorded run: US$ 0.021983 (pilot total including an exploratory run: ~US$ 0.042, within the US$ 0.30 cap).


## Expanded deterministic suite (`bench/continuity-suite.ts`)

3 scenarios × 2 repetitions × 2 arms, with longer hidden contracts, a requirement change during the pause, and stale snapshot:

- `cart`: `priceCents/qty -> totalCents/itemCount` — with **1.0** / without **0.4**;
- `ledger`: `reconcile(entries, openingCents) -> balanceCents/appliedCount/rejectedCount` with rejection of invalid entries — with **1.0** / without **0.33**;
- `discount_change`: requirement changes during the interruption (10% → 15% gold / 5% silver, rounding down) — with **1.0** / without **0.38**;
- average acceptance delta **+0.63**; contract, snapshot, and stale recovered in all; maximum context **650 tokens**; consistent repetitions; **PASSED 10/10 gates**.

## Live test with neural factor active in a temporary memd

`CONT_NEURAL=on bench/continuity-opencode.ts --live --mode=with_continuity`:
- acceptance 1.0, 14 steps, 29,217 tokens, US$ 0.007323, 34.6 s (single run);
- previous reference without neural factor on the same arm: acceptance 1.0, 15 steps, 26,894 tokens, US$ 0.006431, 33.9 s;
- integration/fallback of the model validated in the real flow; in this simple task there was no quality gain (ceiling effect) and cost/tokens were slightly higher in this sample. Cost within cap; report at `bench/results/continuity-opencode-neural-on.json`.


## Comparison with OpenCode's free model (no Ollama)

`CONT_MODEL=opencode/deepseek-v4.1-flash-free CONT_NEURAL=on bench/continuity-opencode.ts --live` on the `cart` task:

- **without continuity:** acceptance 1.0, 17 steps, 64,212 tokens, US$ 0, 97.6 s;
- **with continuity:** acceptance 1.0, 10 steps, 30,067 tokens, US$ 0, 80.5 s;
- deltas: **−34,145 tokens (−53.2%)**, **−7 steps**, **−17,113 ms**; zero cost in both arms (the cost-reduction gate does not apply; 10/11 gates).
- Report: `bench/results/continuity-opencode-free-cart.json`.
- Compared to paid deepseek with continuity (26,894 tokens, US$ 0.006431, 33.9 s), the free one has similar tokens and zero cost, but is slower in wall-clock time; against paid without continuity (68,401 tokens), it uses ~56% fewer tokens. Ceiling effect: both got `cart` right; there is still no quality difference in this task.

## Live ledger with neural factor active

`CONT_TASK=ledger CONT_NEURAL=on bench/continuity-opencode.ts --live`:

- without continuity: acceptance **0.33**, 9 steps, 15,916 tokens, US$ 0.004340, 21.3 s;
- with continuity: acceptance **1.0**, 12 steps, 26,403 tokens, US$ 0.006683, 38.8 s;
- quality gain **+0.67** on the longer contract, but with more tokens/time — the automatic efficiency-reduction gates failed because they were designed for tasks where the baseline finishes; the acceptance/seed/snapshot gates passed. Report: `bench/results/continuity-opencode-ledger-neural.json`.
- Note: the expanded deterministic suite (`bench/continuity-suite.ts`) covers the same scenario in a controlled way (10/10 gates) and is the reference test for quality; the live one needs more repetitions and separate quality/efficiency metrics.
