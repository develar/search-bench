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

The same corpus also compares accio with [FSP](https://github.com/JetBrains/file-search-protocol) (`fsp-server`, the stdio JSON-RPC server). The report is one standalone HTML file: index cost, a second worktree, search speed, answers, the agent calls FSP has no request for, and declarations outside code. The 2026-11-27 run used fsp-server v0.0.18 and accio 0.51.2 on an Ultimate checkout.

Each step uses one checkout `A` (a second one, `B`, at the same commit, for the worktree cost) that must not change during the run, and its own state in `STATE`, so that your accio cache is not touched:

```sh
export A=<checkout> B=<second checkout, same commit> STATE=~/.cache/fsp-bench
mkdir -p $STATE/fsp-v0.0.18 && (cd $STATE/fsp-v0.0.18 && gh release download v0.0.18 -R JetBrains/file-search-protocol -p 'fsp-server-0.1.0-227921d-aarch64-apple-darwin.tar.gz' -p SHA256SUMS && shasum -a 256 -c --ignore-missing SHA256SUMS && tar -xzf fsp-server-*.tar.gz)
export FSP=$STATE/fsp-v0.0.18/fsp-server-0.1.0-227921d-aarch64-apple-darwin/fsp-server
export BENCH_REPO=$A BENCH_UNIVERSE=$PWD/data/universe-fsp.txt ACCIO_HOME=$STATE/accio-home

bun 7-build.mjs --a $A --b $B --fsp $FSP --home $STATE                                  # index cost; data/build-fsp.json
bun 7-build.mjs --a $A --b $B --fsp $FSP --home $STATE --phases fsp-resident,accio-resident
bun 4-run.mjs --tools accio,fsp --kinds text,regex,file,symbol --fsp $FSP --fsp-data $STATE/fsp-data \
  --reps 3 --out data/runs-fsp.jsonl --meta data/run-meta-fsp.json --snapshot data/snapshot-fsp
bun 5-grade.mjs --runs data/runs-fsp.jsonl --meta data/run-meta-fsp.json --snapshot data/snapshot-fsp \
  --grades data/grades-fsp.jsonl --out report/compare-fsp.md
bun 9-structure.mjs --fsp $FSP --fsp-data $STATE/fsp-data                               # data/structure-fsp.json
bun 10-coverage.mjs                                                                      # data/coverage-fsp.json, from step 1
bun 11-accio-facts.mjs                                                                   # accio start cost, library count
bun 8-html-fsp.mjs                                                                       # report/compare-fsp.html
```

| Step | What it measures |
| --- | --- |
| `7-build.mjs` | Cold build, restart with nothing changed, a second worktree (accio: the same `ACCIO_HOME`; FSP: `copyOf` names `A`), and resident memory with two worktrees. Time, CPU, peak RSS of the process tree and bytes on disk per phase. A process over `--max-rss-gib` (48) is killed. |
| `4-run.mjs --tools accio,fsp` | Each query on both tools, timed three times, then a grading pass at limit 500. `lib/fsp.mjs` holds the FSP form of a query. |
| `5-grade.mjs` | Recall and precision against the pooled oracle, as for JetBrains MCP. |
| `9-structure.mjs` | Registry keys, plugin.xml extension points and actions, Starlark functions and Bazel targets: `accio symbol`, FSP `symbolSearch`, and the length of the FSP text answer an agent would read instead. The probes name Ultimate declarations; change `PROBES` for another repository. |
| `10-coverage.mjs` | The share of accio calls in the session files (step 1) that has an FSP request. |
| `11-accio-facts.mjs` | The start cost of the accio process (`accio --version`) and the number of libraries its index covers. |

The rule of the comparison: a query is sent to FSP with its meaning kept (the case rule as `isCaseSensitive`, directory scopes as `dirs`, other scopes as `includes`/`excludes`, a bare accio glob `Foo*` as `**/Foo*`), and nothing is worked around on the client. A query FSP has no request for, or rejects, is a miss for FSP, as an accio miss is for accio.

## Not in the repository

`data/`, `report/` and `studio/queries.jsonl` hold queries from private session files and copies of the files of the checkout. Step 1 makes them again from your own session files.

## Tests

`bun test` checks the parser of accio commands and answers, the globs, the translation between the tools, and the FSP form of a query and the reading of its answer.
