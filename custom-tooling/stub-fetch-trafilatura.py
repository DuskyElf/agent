#!/usr/bin/env python3
"""Fake trafilatura for the fetch suite, dropped on PYTHONPATH as
`trafilatura.py`.

Both the Python tool and the service's extractor child import it, so the text
on both sides comes from this one fixture and any difference between them is
the tool's, not the extractor's. `extract` records the call it got in
`$FAKE_EXTRACT_LOG`, which is what proves the service passes the same body, URL
and flags the Python did.
"""

import json
import os

ARTICLE = """# Kernel notes

The kernel keeps its configuration in a file that the build reads once, and a change to that file rebuilds the whole image from the same sources.

## Build

Building the image takes one pass over the configuration and does not touch the network when every source is already in the store.

- alpha
- beta"""


def extract(body, url=None, output_format="txt", include_formatting=False, include_links=False):
    log = os.environ.get("FAKE_EXTRACT_LOG")
    if log:
        with open(log, "a", encoding="utf-8") as handle:
            handle.write(
                json.dumps(
                    {
                        "url": url,
                        "output_format": output_format,
                        "include_formatting": include_formatting,
                        "include_links": include_links,
                        "bytes": len(body),
                    }
                )
                + "\n"
            )
    text = body.decode("utf-8", "replace")
    if "Kernel notes" in text:
        return ARTICLE
    if "For full functionality" in text:
        return "For full functionality of this site it is necessary to enable JavaScript."
    if "Loading." in text:
        return "Loading."
    if "Hi there" in text:
        return "Hi there."
    return ""
