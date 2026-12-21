#!/usr/bin/env python3
"""personKey, the one identity of an administrator across the API, the GDPR
suppression list (suppress.py) and the monthly archive (archive.py,
history.py). Its own module so the archive can derive the same key without
importing the server.

The secret comes from the environment, then from the .env next to this file:
the service gets it from its EnvironmentFile, but refresh.py runs archive.py
from cron, which loads no EnvironmentFile.
"""
import hashlib
import hmac
import os
import re

BASE = os.path.dirname(os.path.realpath(__file__))


def secret():
    """PERSON_KEY_SECRET as bytes, b"" when it is set nowhere."""
    if os.environ.get("PERSON_KEY_SECRET"):
        return os.environ["PERSON_KEY_SECRET"].encode()
    try:
        with open(os.path.join(BASE, ".env"), encoding="utf-8") as f:
            for line in f:
                key, sep, value = line.strip().partition("=")
                if sep and key.strip() == "PERSON_KEY_SECRET":
                    return value.strip().strip("'\"").encode()
    except OSError:
        pass
    return b""


def person_identity(name, birth_date, birth_locality, birth_county, key_secret):
    """(personKey, dated) for one reps row. The register has no CNP for
    administrators, so a person is the sorted name words plus the birth day.
    ONRC writes one person as "IONESCU FLORIN" and "FLORIN IONESCU" and
    appends the entry time to the birth date ("01/02/1970 13:14:54"), so words
    are a sorted set and the date is cut to the day. An undated row is never
    merged into a dated one; it falls back to the birthplace. The key is an
    HMAC so the birth date cannot be recovered by trying every day."""
    words = " ".join(sorted(re.findall(r"\w+", (name or "").lower())))
    day = (birth_date or "").strip()[:10]
    parts = [words, day] if day else [words, "", (birth_locality or "").lower(), (birth_county or "").lower()]
    key = hmac.new(key_secret, "|".join(parts).encode(), hashlib.sha256).hexdigest()[:16]
    return key, bool(day)


def initials(name):
    """"M. D. E." for "MODEL DANA ELENA": what the site shows for a
    person who asked to be hidden (owner, 2026-11-02), and for everyone to a
    visitor without Pro. The website computes the second case itself from the
    name, so its initialsOf (lib/server/name-lock.js) must give the same
    answer: letters only, one per word, at most four words."""
    words = re.findall(r"[^\W\d_]+", name or "")
    return " ".join(f"{w[0].upper()}." for w in words[:4])
