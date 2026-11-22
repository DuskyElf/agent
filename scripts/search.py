#!/usr/bin/env python3
"""Search the web through Tavily, Exa and TinyFish.

    search.py QUERY... [--limit 10] [--freshness day|week|month|year]
              [--provider tavily|exa|tinyfish]

Prints one JSON object:

    {"provider": "exa",
     "results": [{"title": "...", "url": "...", "content": "...",
                  "published_at": "2026-11-20T00:00:00Z"}]}

Each run picks one provider that has a key at random, so the three free tiers
are spent evenly, and moves to the next when the chosen one refuses (401, 402,
429, 5xx, timeout); a refusal also prints one line to stderr. `--provider` pins
one. The run gets 20 seconds to answer; a provider that has not answered by
then is a refusal.

Keys live in ~/.pi/user/search/keys.env, one `NAME=value` per line, and are read
on every run:

    TAVILY_API_KEY=tvly-...
    EXA_API_KEY=...
    TINYFISH_API_KEY=...

A provider with no key is never chosen. Set SEARCH_KEYS to read another file,
and see keys.example beside this script for where each key comes from.

Exit status is 0 when a provider answered and 1 when none did; a failure prints
{"error": "..."} and, when every provider refused, the reason for each.
"""

import argparse
import email.utils
import json
import os
import random
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone

KEYS_FILE = os.environ.get("SEARCH_KEYS") or os.path.expanduser(
    "~/.pi/user/search/keys.env"
)
# Per socket operation, and the budget every attempt shares: the caller waits
# for the whole run, not for each provider.
TIMEOUT = 10
BUDGET = 20
MAX_LIMIT = 20
MAX_CONTENT_CHARS = 1200

FRESHNESS_DAYS = {"day": 1, "week": 7, "month": 30, "year": 365}

TAVILY_URL = "https://api.tavily.com/search"
EXA_URL = "https://api.exa.ai/search"
TINYFISH_URL = "https://api.search.tinyfish.ai"


class ProviderError(Exception):
    def __init__(self, status, detail):
        super().__init__(detail)
        self.status = status
        self.detail = detail


class SearchFailed(Exception):
    def __init__(self, message, errors=None):
        super().__init__(message)
        self.message = message
        self.errors = errors or []


def text(value):
    """A display string, whatever a provider put in the field."""
    return "" if value is None else str(value)


def clean(value):
    return " ".join(str(value or "").split())[:MAX_CONTENT_CHARS]


def iso_date(value):
    """A published date as ISO 8601 when it can be read, else as given."""
    if not value:
        return None
    if not isinstance(value, str):
        return str(value)
    try:
        return email.utils.parsedate_to_datetime(value).astimezone(timezone.utc).strftime(
            "%Y-%m-%dT%H:%M:%SZ"
        )
    except (TypeError, ValueError):
        return str(value)


def read_keys():
    keys = {}
    try:
        with open(KEYS_FILE, encoding="utf-8") as handle:
            for line in handle:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                name, _, value = line.partition("=")
                keys[name.strip().removeprefix("export ")] = value.strip().strip("'\"")
    except (OSError, UnicodeDecodeError):
        return {}
    return {name: value for name, value in keys.items() if value}


def call(request, timeout=TIMEOUT):
    """The provider's parsed body, or a ProviderError for anything else."""
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            data = json.load(response)
    except urllib.error.HTTPError as exc:
        try:
            detail = exc.read(2048).decode("utf-8", "replace")
        except OSError:
            detail = ""
        raise ProviderError(exc.code, detail)
    except (OSError, ValueError) as exc:
        raise ProviderError(502, "%s: %s" % (type(exc).__name__, exc))
    # A 200 whose body is not an object, or whose results list is the wrong
    # shape, is a refusal like any other: the run moves to the next provider
    # instead of dying with a traceback.
    if not isinstance(data, dict):
        raise ProviderError(502, "answered %s, not an object" % type(data).__name__)
    items = data.get("results")
    if not isinstance(items, list) or not all(isinstance(item, dict) for item in items):
        raise ProviderError(502, "answered with a malformed results list")
    return data


def post_json(url, payload, headers, timeout):
    body = json.dumps(payload).encode()
    headers = dict(headers, **{"Content-Type": "application/json"})
    return call(urllib.request.Request(url, data=body, headers=headers, method="POST"), timeout)


def search_tavily(key, query, limit, freshness, timeout):
    payload = {
        "query": query,
        "max_results": limit,
        "search_depth": "basic",
        "include_answer": False,
        "include_published_date": True,
    }
    if freshness:
        payload["time_range"] = freshness
    data = post_json(TAVILY_URL, payload, {"Authorization": f"Bearer {key}"}, timeout)
    return [
        {
            "title": text(item.get("title")),
            "url": text(item.get("url")),
            "content": clean(item.get("content")),
            "published_at": iso_date(item.get("published_date")),
        }
        for item in data.get("results") or []
    ][:limit]


def search_exa(key, query, limit, freshness, timeout):
    payload = {
        "query": query,
        "type": "lite",
        "numResults": limit,
        "contents": {"text": {"maxCharacters": MAX_CONTENT_CHARS}},
    }
    if freshness:
        start = datetime.now(timezone.utc) - timedelta(days=FRESHNESS_DAYS[freshness])
        payload["startPublishedDate"] = start.strftime("%Y-%m-%dT%H:%M:%S.000Z")
    data = post_json(EXA_URL, payload, {"Authorization": f"Bearer {key}"}, timeout)
    return [
        {
            "title": text(item.get("title")),
            "url": text(item.get("url")),
            "content": clean(item.get("text") or item.get("summary")),
            "published_at": iso_date(item.get("publishedDate")),
        }
        for item in data.get("results") or []
    ][:limit]


def search_tinyfish(key, query, limit, freshness, timeout):
    params = {"query": query, "language": "en", "page": 0}
    if freshness:
        params["recency_minutes"] = FRESHNESS_DAYS[freshness] * 24 * 60
    url = TINYFISH_URL + "?" + urllib.parse.urlencode(params)
    data = call(urllib.request.Request(url, headers={"X-API-Key": key}), timeout)
    return [
        {
            "title": text(item.get("title")),
            "url": text(item.get("url")),
            "content": clean(item.get("snippet")),
            "published_at": iso_date(item.get("date")),
        }
        for item in data.get("results") or []
    ][:limit]


# name -> (function, environment name in the keys file)
PROVIDERS = {
    "tavily": (search_tavily, "TAVILY_API_KEY"),
    "exa": (search_exa, "EXA_API_KEY"),
    "tinyfish": (search_tinyfish, "TINYFISH_API_KEY"),
}


def search(query, limit, freshness, forced):
    if not os.path.exists(KEYS_FILE):
        raise SearchFailed(f"no keys file at {KEYS_FILE}")
    keys = read_keys()
    available = [name for name in PROVIDERS if keys.get(PROVIDERS[name][1])]
    if forced:
        if forced not in available:
            missing = PROVIDERS[forced][1]
            raise SearchFailed(
                f"provider {forced} has no {missing} in {KEYS_FILE}"
            )
        order = [forced]
    else:
        if not available:
            raise SearchFailed(f"no provider key in {KEYS_FILE}")
        order = random.SystemRandom().sample(available, len(available))

    deadline = time.monotonic() + BUDGET
    errors = []
    for name in order:
        func, env_name = PROVIDERS[name]
        left = deadline - time.monotonic()
        if left <= 0:
            errors.append(
                {"provider": name, "status": 504, "error": "no time left in the budget"}
            )
            continue
        try:
            results = func(keys[env_name], query, limit, freshness, min(TIMEOUT, left))
        except ProviderError as exc:
            print(
                "%s: %s %s" % (name, exc.status, exc.detail[:200]),
                file=sys.stderr,
            )
            errors.append({"provider": name, "status": exc.status, "error": exc.detail[:300]})
            continue
        return {"provider": name, "results": results}
    raise SearchFailed("every provider failed", errors)


def limit_of(value):
    try:
        number = int(value)
    except ValueError:
        raise argparse.ArgumentTypeError("must be a whole number")
    if not 1 <= number <= MAX_LIMIT:
        raise argparse.ArgumentTypeError(f"must be 1 to {MAX_LIMIT}")
    return number


def main(argv):
    parser = argparse.ArgumentParser(
        prog="search.py", description="Search the web through Tavily, Exa and TinyFish."
    )
    parser.add_argument("query", nargs="+", metavar="QUERY", help="words to search for")
    parser.add_argument(
        "--limit", type=limit_of, default=10, help=f"results wanted, 1 to {MAX_LIMIT} (default 10)"
    )
    parser.add_argument("--freshness", choices=FRESHNESS_DAYS, help="only this recent")
    parser.add_argument("--provider", choices=PROVIDERS, help="pin one provider")
    args = parser.parse_args(argv)

    try:
        answer = search(" ".join(args.query), args.limit, args.freshness, args.provider)
    except SearchFailed as exc:
        failure = {"error": exc.message}
        if exc.errors:
            failure["errors"] = exc.errors
        print(json.dumps(failure, indent=1))
        return 1
    print(json.dumps(answer, indent=1))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
