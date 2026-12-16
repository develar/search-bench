# search-bench

This benchmark compares the search of JetBrains MCP (through ij-proxy) with accio, by answer quality and speed.
It uses the real queries of the agents from the Claude Code session files. Bun runs every script. The scripts have no dependencies.

## Steps

| Step | Command | Output |
| --- | --- | --- |
| 1. Extract the search calls | `bun 1-extract.mjs` | `data/calls.jsonl` |
| 2. Report the history | `bun 2-history.mjs` | `report/history.md` |
| 3. Pick and translate the corpus | `bun 3-corpus.mjs --seed 7` | `data/corpus.jsonl` |
| 4. Run the corpus live | `bun 4-run.mjs` | `data/runs.jsonl`, `data/run-meta.json`, `data/snapshot/` |
| 5. Grade and report | `bun 5-grade.mjs` | `data/grades.jsonl`, `report/compare.md` |
| 6. Render the report | `bun 6-html.mjs [--pdf]` | `report/compare.html`, `report/compare-standalone.html`, `report/compare.pdf` |

Step 1 keeps a cache per session file in `data/extract-cache/`, so a second run reads only the changed files.
Step 1 leaves out the sessions in `data/exclude-sessions.txt` and the sessions that run in this folder.

## Step 4

- The IDE must have the checkout open and must not index. The checkout is `BENCH_REPO`, by default `~/projects/idea-1`.
- The run starts ij-proxy from `community/build/mcp-servers/ij-proxy/dist/` of that checkout, the way an agent does.
- The checkout must not change during the run. The run stores the files the grader reads in `data/snapshot/`, and it records the files that changed.
- Run it on a quiet machine. Each record holds the load average, and the report warns when it is high.
- Flags: `--max N`, `--kinds text,regex`, `--qid q001,q002`, `--resume` (skip the finished queries), `--reps 3`.

## FSP × accio

The same corpus also compares accio with [FSP](https://github.com/JetBrains/file-search-protocol) (`fsp-server`, a stdio JSON-RPC server). One command runs it:

```sh
bun fsp-bench.mjs --a <worktree A> --b <worktree B>    # two clean worktrees of one commit, e.g. two leases of a pool
bun fsp-bench.mjs --a … --b … --smoke                  # tests the tooling: 2 queries of each kind, 1 rep, a move of 50 commits
bun fsp-bench.mjs --a … --b … --tools accio,accio-serve,fsp   # without `accio fsp`, for an accio before the command
```

The harness checks first, and stops with exit 2 when something would make the numbers wrong:

- both worktrees are clean and at one commit;
- the free disk is enough (80 GiB, 10 for `--smoke`);
- no `accio watch`, `accio serve` or `fsp-server` already serves them;
- `data/calls.jsonl` (step 1) and `data/corpus.jsonl` (step 3) exist.

It downloads the fsp-server release asset for the machine (`--fsp-release v0.0.18`) and checks its SHA-256 against `SHA256SUMS`. The repository is internal: `gh auth login` with a JetBrains account, or pass `--fsp <binary>`.

The state (the accio homes and the FSP data dir) lives in `--state`, `~/.cache/fsp-bench` by default, so your accio cache is not touched. The outputs go to `--data` and `--report`.

A finished step leaves `data/fsp-bench/<step>.done.json` with its inputs (HEAD, versions, arguments), so a rerun skips it:

- `run` resumes at the first query that has no `done` record;
- `build` runs the phases it has no record of;
- `--only run,grade`, `--from fresh` and `--force` pick or redo steps.

| Step | What it measures |
| --- | --- |
| `build` (`7-build.mjs`) | Cold build, restart with nothing changed, a second worktree (accio: the same `ACCIO_HOME`; FSP: `copyOf` names `A`), a cold build of the checkout alone (`ACCIO_NO_LIBS=1`), and resident memory with two worktrees: the accio CLI's watchers, `accio serve`, the FSP server. Time, CPU, peak RSS of the process tree and bytes on disk per phase, and what the bytes hold (`lib/disk.mjs`): accio's checkout shards (records, BM25, embeddings), its library shards (prefix `@lib`, files `_lib-*` or `_lib_<group>-*`) and the files its home shares (commit history, token tables, model); FSP's `rocks/` and `paths/`. accio's own meter, `accio stats --sizes` (from JetBrains/accio 6c719db on; an older binary leaves it out), adds the bytes of each table by tier and archive kind. Each cold phase also records the tracked files and bytes of the checkout, the measure the index is set against. A process over `--max-rss-gib` (48) is killed. |
| `run` (`4-run.mjs --tools accio,accio-serve,fsp,accio-fsp`) | Each query on the accio CLI (a process per query, as an agent runs it), on one `accio serve` process (`lib/accio-serve.mjs`), and as the same FSP request (`lib/fsp.mjs`) on fsp-server and on `accio fsp` (`lib/arms.mjs`: its own `ACCIO_HOME`, `accio-home-fsp`). Timed runs, then a grading pass at limit 500. |
| `grade` (`5-grade.mjs`) | Recall and precision against the pooled oracle, as for JetBrains MCP. |
| `structure` (`9-structure.mjs`) | Registry keys, plugin.xml extension points and actions, Starlark functions and Bazel targets: `accio symbol`, FSP `symbolSearch`, and the length of the FSP text answer an agent would read instead. The probes name Ultimate declarations; change `PROBES` for another repository. |
| `coverage` (`10-coverage.mjs`) | The share of accio calls in the session files (step 1) that has an FSP request, and the calls answered from a library. |
| `facts` (`11-accio-facts.mjs`) | The start cost of the accio process (`accio --version`) and the number of libraries its index covers. |
| `fresh` (`12-fresh.mjs`) | The time from a write to the first right answer: a function added to a file, a new file, a deleted file, for the FSP server (polled, and with `highWaterMark`), the accio CLI, `accio serve` (without and with `changed`). Then the checkout moved to `HEAD~10000` and back, one tool at a time. The step restores every file and the HEAD it found, and checks both. |
| `libs` (`13-libs.mjs`) | Names declared in the libraries of the build, from the agent calls whose first accio hit was a library: `accio symbol` against FSP. |
| `capabilities` (`14-capabilities.mjs`) | The commands FSP has no request for (`references`, `implementations`, `trace`, `impact`, `tests`, `context`, `unused`, `modules`, `diff`, `--ref`), each on a recent question of the agents that still has hits. Then what the agent does with FSP instead: on a seeded sample of the agents' `references` and `implementations` calls, FSP's text search for the name as a word against accio's answer (the lines to read, the files of accio's answer the text does not hold). |
| `html` (`8-html-fsp.mjs`) | `report/compare-fsp.html`, one standalone page to read top to bottom: Summary (each tool's leads, among them the second worktree, file changes, speed as an agent and server to server, library search; the index on disk as the same job against FSP plus what only accio keeps; what agents ask and what else accio answers), then Index on disk, Build and update, Speed (the CLI and `accio serve` on separate charts), Answers, Beyond FSP; the deep material (method, misses query by query, p50/p90 tables) in tabs under Details. The lede is written from the Summary's rows; a section is drawn only when its data exists. `report/compare-fsp.numbers.json` holds the numbers of every scorecard row. |
| `arms` (`18-arms.mjs`) | With `accio-fsp`: `report/compare-arms.{html,md,json}`, the three servers side by side. fsp against accio fsp is the engines under one protocol, accio serve against accio fsp the adapter over one engine: p50/p90 per kind warm (timed runs) and cold (each query's first request), build, restart, second worktree, resident memory, freshness after an edit, a new file, a deletion and a checkout move, recall at 500, false complete and the queries each could not run. The build phases `accio-fsp-cold`, `accio-fsp-hot`, `accio-fsp-second`, `accio-fsp-resident` (step 7) and the fresh tools `accio-fsp`, `accio-fsp-mark` (step 12) feed it. |
| `check` (`15-check.mjs`, `lib/checks.mjs`) | The self-checks, exit 1 with the list of violations. |

The self-checks of `15-check.mjs`:

- **Runs:** every query has one grading record per tool with a known outcome, and the timed runs, unless the tool could not run it.
- **Meta:** the run starts and ends at one HEAD, with no drifted file and a ready FSP index.
- **Serve:** `accio serve` answers the same hits as the CLI.
- **Build:** every phase is present, none was killed, and none lacks its bytes or memory; the parts of each index add up to what `du` counted, the cold build has library shards when `stats` lists libraries and the one under `ACCIO_NO_LIBS` has none; accio's own meter fits the files of each tier and kind, so a library shard counted as the checkout's, or a file accio does not count, shows.
- **Coverage:** the rows sum to the total.
- **Versions:** accio and fsp-server have one version across the data files.
- **Fresh:** the checkout came back clean, and every probe has a time or a stale mark.
- **Structure:** every probe has its declaration line.
- **Numbers:** the scorecard shows what the raw data says (build durations, bytes, the index of the checkout alone and its share of the source, the median of the timed runs, the counts).

The index on disk is split by what each byte is for (`lib/disk.mjs` `jobTables`): the same job as FSP (text, regex, file and symbol search over the checkout, BM25, token tables) against FSP's whole index, then what only accio keeps (embeddings, libraries, code graph, history), each a block of its own. The split comes from the tables of `accio stats --sizes` scaled to the bytes on disk; a table without a job fails step 15. The whole totals carry no winner: they do not hold the same things.

The rule of the comparison: a query is sent to FSP with its meaning kept (the case rule as `isCaseSensitive`, directory scopes as `dirs`, other scopes as `includes`/`excludes`, a bare accio glob `Foo*` as `**/Foo*`), and nothing is worked around on the client. A query FSP has no request for, or rejects, is a miss for FSP, as an accio miss is for accio.

## What accio saved

Steps 16–17 answer how many tokens and how much time accio saved the agents of the session files, against the rg each would have typed for the same question.

```sh
bun 16-savings.mjs --repo idea=<checkout> --repo accio=<checkout> --repo branch-deck=<checkout> [--per-stratum 30] [--since 2026-11-15]
bun 17-html-savings.mjs                    # report/savings/index.html and index.numbers.json
```

- **Sample:** step 1's calls by repository (the directory the command ran in) and kind, `--per-stratum` distinct calls each, seeded.
- **Both ways:** the accio call as the agent typed it (flags, scope, the pipe after it), and its rg substitute (`lib/shell.mjs` `rgPlan`): `locate` as `rg -n -S -F`, `symbol X` as a declaration of `X`, `references`/`trace`/`impact`/`tests` as `rg -w X`, `implementations` as `X` after a supertype word or in `impl X for`, `files` as `rg --files` and the name test, `context`/`semantic` as the identifiers of the question. What the agent sees is the output after its pipe and Bash's 30 000-character cap.
- **Turns rg needs more:** a narrower search when its view lacks a file of accio's answer (in those files' directories: the least the miss costs), one more when the text holds the file nowhere, a Read for source accio printed unless the agent read that file anyway, a search per level of a call tree.
- **Tokens and time:** bytes over the bytes per token of accio's tokens suite; a turn costs the median pause of the model in that repository's sessions and one more read of the context; an answer's tokens stay for the model requests after it, up to a compaction.
- **Net:** accio's rules in every model request, its failed calls and the waits for its index are taken off.
- **Scale:** each stratum's mean times its calls, a 90% bootstrap interval. It is a saving per call, not per task: only paired agent runs measure the task.

## Not in the repository

`data/`, `report/` and `studio/queries.jsonl` hold queries from private session files and copies of the files of the checkout. Step 1 makes them again from your own session files.

## Tests

`bun test` checks the parser of accio commands and answers, the globs, the translation between the tools, the FSP and `accio serve` forms of a query and the reading of their answers, the `accio serve` client (against a fake server in `test/fixtures/`), and the self-checks.
