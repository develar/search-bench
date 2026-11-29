# Agents: how to run and change search-bench

Two benchmarks share the scripts here. Both draw on the real search calls agents made, taken from the Claude Code session files:
- JetBrains MCP (ij-proxy) against accio, steps 1–6;
- FSP (`fsp-server`) against accio, run by `fsp-bench.mjs`;
- what accio saved the agents against the rg they would have typed, steps 16–17.

Bun runs every script. There are no dependencies to install. `README.md` describes each step in full; this file is what an agent needs to run them and to change them safely.

## Run

```sh
bun test                                               # parsers, translation, the accio serve client, the self-checks
bun 1-extract.mjs                                      # data/calls.jsonl from ~/.claude/projects session files
bun 3-corpus.mjs --seed 7                              # data/corpus.jsonl: the queries both benchmarks run
bun fsp-bench.mjs --a <worktree A> --b <worktree B>    # FSP × accio: every step, then the self-checks
bun fsp-bench.mjs --a … --b … --smoke                  # the same, small: tests the tooling in minutes
bun 16-savings.mjs --repo idea=<checkout> --repo accio=<checkout> --repo branch-deck=<checkout>  # accio × rg on sampled calls
bun 17-html-savings.mjs                                # report/savings/index.html: tokens and time saved, net of accio's costs
```

`16-savings.mjs` needs a clean checkout per repository, at any commit, with a warm accio index; calls whose names left the checkout are passed over. `--per-stratum 2` is its smoke.

### What `fsp-bench.mjs` needs

- **Worktrees:** two clean worktrees of the IntelliJ monorepo at one commit, `--a` and `--b`. Nothing else may serve them: no `accio watch`, `accio serve` or `fsp-server`.
- **Disk:** 80 GiB free, 10 GiB for `--smoke`.
- **A quiet machine:** each record carries the load average, and the report says when it was high.
- **accio** on `PATH` or `--accio <binary>`. Its `stats --sizes` gives the split of the index by table. A binary without the flag still runs, but the page cannot separate the code graph from search.
- **fsp-server.** It is downloaded from the internal JetBrains/file-search-protocol releases with `gh` (`--fsp-release v0.0.18`) and checked against `SHA256SUMS`. Otherwise pass `--fsp <binary>`.
- **Inputs:** `data/calls.jsonl` (step 1) and `data/corpus.jsonl` (step 3).

The preflight checks all of this and exits 2 with the reason.

### Where things go

- **State:** the accio homes and the FSP data dir live in `--state` (`~/.cache/fsp-bench`), so your own accio cache stays untouched.
- **Outputs:** `--data` and `--report`.
- **Markers:** a finished step leaves `data/fsp-bench/<step>.done.json` with its inputs: HEAD, versions, arguments and a hash of the scripts. A rerun skips that step until one of them changes.
- **Partial runs:** `--only a,b`, `--from step` and `--force` choose or redo steps. `--dry-run` prints the plan.
- **Report:** `report/compare-fsp.html` is one standalone page. `report/compare-fsp.numbers.json` holds every scorecard number, and step 15 checks them.

To render or check without running the tools:

```sh
bun 8-html-fsp.mjs [--build … --fresh … --out …]       # the page from existing data
bun 15-check.mjs --data data --report report --reps 3  # the self-checks; --require <sections> turns missing data into a violation
```

### Run the scripts in place

The harness runs the step scripts in order: 7 → 4 → 5 → 9 → 10 → 11 → 12 → 13 → 14 → 8 → 15. Run them through `fsp-bench.mjs` rather than by hand, so that every step gets its environment (`BENCH_REPO`, `BENCH_UNIVERSE`, `ACCIO_HOME`) and its marker.

The ij-proxy run (step 4 without `--tools`) needs an IDE that has the checkout open and has finished indexing (`README.md`, Step 4).

## Rules

- **Never work around a tool on the client.**
  - A query goes to each tool with its meaning kept. `lib/translate.mjs` and `lib/fsp.mjs` define the translation.
  - When a tool cannot answer, or answers wrong, that is its miss in the report. The rule applies to both tools alike.
  - Do not filter, retry or rewrite an answer to make it pass.
- **No private data in the repository.** `data/`, `report/` and `studio/queries.jsonl` hold queries from session files and copies of checkout files; `.gitignore` keeps them out. Commit scripts, tests and fixtures only.
- **The page's numbers are checked.** When you add or rename a scorecard row in `8-html-fsp.mjs`, keep its `label` in step with `checkNumbers` in `lib/checks.mjs`.
- **Every byte of the index has a job.** The split of accio's index (`lib/disk.mjs`, `JOBS`, `SEARCH`, `STRUCTURE`) gives each table of `accio stats --sizes` a job. A new table without one fails step 15. Place it by what reads it:
  - search FSP also does → `SEARCH`;
  - references, call graph, types → `STRUCTURE`.
- **A changed check or translation comes with a test** in `test/`, beside the existing cases.
- **No measurement on a busy or shared checkout.** Use worktrees nobody else is editing. The steps restore the files and HEAD they found and check that they did.

## Check a change to the page

1. Render it from existing data. The smoke data of `--smoke` is enough.
2. Look at it in both themes and at phone width. Headless Chrome cannot lay out narrower than 500 px and leaves a scrolled hash blank, so load the page in an iframe:
   ```sh
   C="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
   printf '<body style="margin:0"><iframe src="compare-fsp.html" style="width:400px;height:9000px;border:0"></iframe>' > report/phone.html
   "$C" --headless=new --hide-scrollbars --window-size=500,4000 --screenshot=/tmp/phone.png "file://$PWD/report/phone.html"
   ```
   For a lower part of the page, shift the iframe up with `margin-top:-<px>`. For the dark theme, add `data-theme="dark"` to `<html>` in a copy.
3. Run `bun test` and `bun 15-check.mjs`.

## Layout

| Path | What it holds |
| --- | --- |
| `1-extract.mjs` … `6-html.mjs` | JetBrains MCP × accio: extract, history, corpus, live run, grade, report |
| `fsp-bench.mjs` | FSP × accio harness: preflight, fsp-server download, steps, markers |
| `4-run.mjs --tools accio,accio-serve,fsp` | The live run: the accio CLI, one `accio serve`, fsp-server |
| `7-build.mjs` | Index cost per phase, with the index on disk by part and by table |
| `9`–`14` | Declarations outside code, coverage of agent calls, accio facts, freshness, libraries, what else accio answers |
| `8-html-fsp.mjs` | The FSP × accio page |
| `15-check.mjs`, `lib/checks.mjs` | Self-checks of the data and of the page's numbers |
| `16-savings.mjs`, `17-html-savings.mjs`, `lib/shell.mjs` | accio × rg on the agents' own calls: the rg substitute of each command, the turns it needs more, the savings page |
| `lib/` | Shared code: the accio and FSP clients, translation, globs, process and disk helpers |
| `test/` | `bun test`; `test/fixtures/` holds a fake `accio serve` |
