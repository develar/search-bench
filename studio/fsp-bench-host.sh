#!/bin/zsh
# The FSP × accio benchmark (fsp-bench.mjs) on a brd-host host, from an artifact set: the scripts, the data and the
# binaries travel as files, the host only needs bun, git and a clone of the measured repository.
#
# Usage, from a checkout of a repository the host has (accio):
#   brd-host run <host> --exclusive --nice 0 --priority low --artifacts <manifest.json> --fetch out/fsp-bench \
#     -- zsh -c 'zsh $BD_HOST_ARTIFACTS/sb/studio/fsp-bench-host.sh <commit> out/fsp-bench'
# The artifact set: `sb/` (this repository's scripts: *.mjs, lib/, studio/), `data/corpus.jsonl`, `data/calls.jsonl`,
# `bin/accio`, `bin/fsp-server`. Extra flags of fsp-bench.mjs go in FSP_BENCH_ARGS (`--smoke`, `--only ...`).
#
# Two detached worktrees of $BENCH_IDEA (default ~/projects/idea-1) at <commit> under ~/.cache/fsp-bench-host/wt are
# A and B; the state is ~/.cache/fsp-bench-host/state-<name of the out dir>, one per run, as each cold build needs
# empty homes, and the data and report are kept beside it in run-<name> (a slot loses its untracked files after the
# run), then copied into <out dir> for --fetch, after a failure too. After a passing run both are removed (the state holds about 30 GiB), the worktrees kept with
# FSP_BENCH_KEEP_WORKTREES=1 (a smoke before the full run); after a failure both stay, so the same command resumes at
# the failed step.
set -eu
art=${BD_HOST_ARTIFACTS:?no artifact set: pass --artifacts}
commit=${1:?usage: fsp-bench-host.sh <commit> <out dir>}
out=${2:?usage: fsp-bench-host.sh <commit> <out dir>}
idea=${BENCH_IDEA:-$HOME/projects/idea-1}
root=$HOME/.cache/fsp-bench-host
wt=$root/wt
state=$root/state-${out:t}
sb=$root/sb

keep=$root/run-${out:t}
mkdir -p $keep/data $keep/report $out
for f in corpus.jsonl calls.jsonl; do [[ -e $keep/data/$f ]] || cp $art/data/$f $keep/data/$f; done
# The scripts run from a directory of their own: the set is read-only to them.
rm -rf $sb && cp -R $art/sb $sb
git -C $idea cat-file -e "$commit^{commit}" 2>/dev/null || git -C $idea fetch --quiet origin $commit
for w in a b; do
  if [[ -d $wt/$w ]]; then git -C $wt/$w checkout --quiet --detach $commit
  else git -C $idea worktree add --quiet --detach $wt/$w $commit
  fi
done
{ uptime; sw_vers 2>/dev/null || uname -a; sysctl -n machdep.cpu.brand_string hw.ncpu hw.memsize 2>/dev/null; bun --version; git --version; df -h $root | tail -1 } >> $keep/host.txt 2>&1
cat $keep/host.txt
code=0
bun $sb/fsp-bench.mjs --a $wt/a --b $wt/b --state $state --data $keep/data --report $keep/report \
  --accio $art/bin/accio --fsp $art/bin/fsp-server ${=FSP_BENCH_ARGS:-} || code=$?
uptime >> $keep/host.txt
cp -R $keep/ $out/
if (( code == 0 )); then
  if [[ -z ${FSP_BENCH_KEEP_WORKTREES:-} ]]; then
    for w in a b; do git -C $idea worktree remove --force $wt/$w; done
    git -C $idea worktree prune
  fi
  rm -rf $state $keep
fi
exit $code
