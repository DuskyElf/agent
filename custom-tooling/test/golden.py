#!/usr/bin/env python3
"""Frozen expectations for the custom-tooling suites.

    golden.py check GOLDEN.json SLUG CODE OUT_FILE ERR_FILE [EXTRA_FILE]
    golden.py record GOLDEN.json SLUG CODE OUT_FILE ERR_FILE [EXTRA_FILE]
    golden.py snap-check GOLDEN.json SLUG DIR
    golden.py snap-record GOLDEN.json SLUG DIR
    golden.py show GOLDEN.json SLUG

The suites stopped comparing the service against the Python tools it
replaced. Each case now asserts the code, stdout and stderr the service
prints, frozen in a JSON file beside the suite. The helpers normalise the
parts that move between runs (tmp dirs, ports, stamps) before they call
this; what reaches here is already the text that must not change.

`record` exists so an intentional behaviour change re-freezes its cases in
one run: CT_RECORD_GOLDEN=1 sh custom-tooling/test.sh, then read the diff
of the golden files like any other change. `show` prints one entry's out
text, for suites that compare a file body against the frozen entry.
"""

import json
import os
import sys


def load(path):
    try:
        with open(path, encoding="utf-8") as handle:
            return json.load(handle)
    except (OSError, ValueError):
        return {}


def save(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as handle:
        json.dump(data, handle, indent=1, sort_keys=True, ensure_ascii=False)
        handle.write("\n")


def read(path):
    with open(path, encoding="utf-8") as handle:
        return handle.read()


def entry(code, out_path, err_path, extra_path):
    result = {"code": int(code), "out": read(out_path), "err": read(err_path)}
    if extra_path:
        result["extra"] = json.load(open(extra_path, encoding="utf-8"))
    return result


def show_diff(want, got):
    for field in ("code", "out", "err", "extra"):
        if want.get(field) != got.get(field):
            print(f"{field}: got {got.get(field)!r}")
            print(f"{field}: want {want.get(field)!r}")
            return


def snapshot(directory):
    result = {}
    for root, _dirs, files in os.walk(directory):
        for name in sorted(files):
            path = os.path.join(root, name)
            rel = os.path.relpath(path, directory)
            with open(path, encoding="utf-8", errors="replace") as handle:
                result[rel] = handle.read()
    return result


def main(argv):
    mode, golden, slug = argv[1], argv[2], argv[3]
    data = load(golden)
    if mode == "show":
        found = data.get(slug)
        if found is None:
            print(f"no golden entry {slug}")
            return 1
        sys.stdout.write(found.get("out", ""))
        return 0
    if mode in ("snap-check", "snap-record"):
        got = snapshot(argv[4])
        if mode == "snap-record":
            data[slug] = got
            save(golden, data)
            return 0
        want = data.get(slug)
        if want is None:
            print(f"no golden entry {slug}")
            return 1
        if want == got:
            return 0
        for key in sorted(set(want) | set(got)):
            if want.get(key) != got.get(key):
                print(f"{key}: got {got.get(key)!r}")
                print(f"{key}: want {want.get(key)!r}")
                break
        return 1
    got = entry(argv[4], argv[5], argv[6], argv[7] if len(argv) > 7 else None)
    if mode == "record":
        data[slug] = got
        save(golden, data)
        return 0
    want = data.get(slug)
    if want is None:
        print(f"no golden entry {slug}")
        return 1
    if want == got:
        return 0
    show_diff(want, got)
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
