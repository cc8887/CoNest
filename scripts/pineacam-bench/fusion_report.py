"""Summarize an intact digital run, including misses and controls with soft dips."""
import argparse
import json
from math import ceil
from pathlib import Path
from statistics import median


def summarize(rows):
    if len(rows) < 2 or [r["turn"] for r in rows] != list(range(1, len(rows)+1)):
        raise ValueError("Expected contiguous turns starting at one")
    requests = rows[::2]
    controls = rows[1::2]
    cuts = [r["cut_ms"] for r in requests if r["cut_ms"] is not None and r["cut_ms"] >= 0]
    dips = [r["duck_ms"] for r in requests if r["duck_ms"] is not None and r["duck_ms"] >= 0]
    false = sum(r["cut_ms"] is not None for r in controls)
    early = sum(r["cut_ms"] is not None and r["cut_ms"] < 0 for r in requests)
    max_soft = max(r["soft_ms"] for r in controls)

    def times(x):
        return dict(n=len(x), median_ms=median(x) if x else None,
                    p95_ms=sorted(x)[ceil(.95*len(x))-1] if x else None)

    pressure = {k: max(r[k] for r in rows) for k in ("dropped", "skipped", "expired")}
    # These are sample targets only. Zero false cuts among 25 controls cannot
    # establish a population false-interruption rate of one percent.
    targets = dict(rounds=len(rows) >= 50, hit_rate=len(cuts) >= .95*len(requests),
                   false_stops=not early and false <= .01*len(controls),
                   dip_latency=bool(dips and median(dips) <= 150),
                   confirmation=bool(cuts and median(cuts) <= 350),
                   control_soft_ms=max_soft <= 800, stable=not any(pressure.values()))
    return dict(rounds=len(rows), requests=len(requests), hits=len(cuts), early_cuts=early,
                controls=len(controls), false_cuts=false,
                controls_softened=sum(bool(r["soft_ms"]) for r in controls),
                max_control_soft_ms=max_soft, dip=times(dips), cut=times(cuts), **pressure,
                sample_targets=targets, all_met=all(targets.values()))


if __name__ == "__main__":
    cli = argparse.ArgumentParser()
    cli.add_argument("log", type=Path)
    cli.add_argument("--check", action="store_true")
    args = cli.parse_args()
    lines = args.log.read_text(encoding="utf-8-sig").splitlines()
    if not any(line.startswith("result ") for line in lines):
        raise SystemExit("Incomplete run")
    result = summarize([json.loads(line) for line in lines if line.startswith('{"turn":')])
    print(json.dumps(result, indent=2))
    if args.check and not result["all_met"]:
        raise SystemExit(1)
