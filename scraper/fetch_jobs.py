"""Multi-market job scraper powered by python-jobspy.

Prints ONLY a valid JSON array to stdout. All diagnostics and per-board
errors are written to stderr so callers can parse stdout deterministically.
"""

from __future__ import annotations

import argparse
import contextlib
import json
import math
import random
import re
import sys
import time
from typing import Any

# Force UTF-8 streams on Windows to avoid cp1252 UnicodeEncodeError (e.g. ₹).
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

# Redirect any noisy import-time prints from third-party libraries to stderr.
with contextlib.redirect_stdout(sys.stderr):
    from jobspy import scrape_jobs

EMAIL_REGEX = re.compile(r"\b[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}\b")

IGNORED_EMAIL_EXTENSIONS = (
    ".png",
    ".jpg",
    ".jpeg",
    ".gif",
    ".svg",
    ".webp",
    ".css",
    ".js",
)

IGNORED_EMAIL_DOMAINS = {
    "example.com",
    "example.org",
    "example.net",
    "domain.com",
    "email.com",
    "company.com",
    "sentry.io",
    "wixpress.com",
    "googleapis.com",
}

MAX_DESCRIPTION_CHARS = 4000


def log_stderr(message: str) -> None:
    print(message, file=sys.stderr, flush=True)


def clean_str(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, float) and math.isnan(value):
        return ""
    text = str(value).strip()
    if text.lower() in {"nan", "none", "null"}:
        return ""
    return text


def extract_recruiter_email(text: str) -> str:
    if not text:
        return ""
    for match in EMAIL_REGEX.findall(text):
        candidate = match.strip().strip(".,;:()[]<>\"'").lower()
        if any(candidate.endswith(ext) for ext in IGNORED_EMAIL_EXTENSIONS):
            continue
        if "@" not in candidate:
            continue
        local_part, domain = candidate.rsplit("@", 1)
        if not local_part or "." not in domain:
            continue
        if domain in IGNORED_EMAIL_DOMAINS:
            continue
        if local_part in {"noreply", "no-reply", "donotreply", "do-not-reply"}:
            continue
        return candidate
    return ""


def build_search_plan() -> list[dict[str, Any]]:
    plan: list[dict[str, Any]] = []

    india_non_linkedin_sites = ["naukri", "indeed"]
    india_queries = ["Playwright QA", "SDET Playwright"]
    india_locations = ["Mumbai", "Pune", "Bangalore", "Remote"]

    for search_term in india_queries:
        for location in india_locations:
            is_remote = location.lower() == "remote"
            plan.append(
                {
                    "label": f"India | {search_term} | {location}",
                    "market_track": "India-Remote" if is_remote else "India-Local",
                    "uses_linkedin": False,
                    "kwargs": {
                        "site_name": india_non_linkedin_sites,
                        "search_term": search_term,
                        "location": location,
                        "country_indeed": "India",
                        "is_remote": is_remote,
                    },
                }
            )

    intl_non_linkedin_sites = ["indeed", "bayt", "seek"]
    intl_locations = [
        ("Remote", "Global-Remote", True),
        ("Dubai", "Intl-Relocation", False),
        ("Singapore", "Intl-Relocation", False),
    ]
    for location, market_track, is_remote in intl_locations:
        plan.append(
            {
                "label": f"Intl | Playwright QA Automation | {location}",
                "market_track": market_track,
                "uses_linkedin": False,
                "kwargs": {
                    "site_name": intl_non_linkedin_sites,
                    "search_term": "Playwright QA Automation",
                    "location": location,
                    "is_remote": is_remote,
                },
            }
        )

    # Restrict LinkedIn to 2 high-value searches with jittered delays to reduce 429s.
    linkedin_searches = [
        ("India | LinkedIn | Playwright QA | India", "India-Local", "Playwright QA", "India", False),
        ("Global | LinkedIn | Playwright QA Automation | Remote", "Global-Remote", "Playwright QA Automation", "Remote", True),
    ]
    for label, market_track, search_term, location, is_remote in linkedin_searches:
        plan.append(
            {
                "label": label,
                "market_track": market_track,
                "uses_linkedin": True,
                "kwargs": {
                    "site_name": ["linkedin"],
                    "search_term": search_term,
                    "location": location,
                    "is_remote": is_remote,
                },
            }
        )

    return plan


def normalize_row(row: dict[str, Any], market_track: str) -> dict[str, str] | None:
    company = clean_str(row.get("company"))
    role = clean_str(row.get("title"))
    if not company and not role:
        return None

    full_description = clean_str(row.get("description"))
    extracted_email = extract_recruiter_email(full_description)
    description = (
        full_description[:MAX_DESCRIPTION_CHARS]
        if len(full_description) > MAX_DESCRIPTION_CHARS
        else full_description
    )

    job_url = clean_str(row.get("job_url")) or clean_str(row.get("job_url_direct"))
    source = clean_str(row.get("site")) or "unknown"
    location = clean_str(row.get("location"))

    return {
        "source": source,
        "market_track": market_track,
        "company": company,
        "role": role,
        "location": location,
        "job_url": job_url,
        "description": description,
        "extracted_email": extracted_email,
    }


def run_scraper(limit: int, hours_old: int) -> list[dict[str, str]]:
    results: list[dict[str, str]] = []
    plan = build_search_plan()
    linkedin_calls_made = 0

    for item in plan:
        label = item["label"]
        market_track = item["market_track"]
        uses_linkedin = bool(item.get("uses_linkedin"))
        kwargs = {
            **item["kwargs"],
            "results_wanted": limit,
            "hours_old": hours_old,
            "verbose": 0,
        }

        if uses_linkedin and linkedin_calls_made > 0:
            delay_sec = random.uniform(2.0, 4.0)
            time.sleep(delay_sec)
        if uses_linkedin:
            linkedin_calls_made += 1

        try:
            with contextlib.redirect_stdout(sys.stderr):
                jobs = scrape_jobs(**kwargs)
        except Exception as exc:  # noqa: BLE001 - isolate per-query failures
            log_stderr(f"[scraper-error] {label}: {type(exc).__name__}: {exc}")
            continue

        if jobs is None:
            continue

        board_errors = getattr(jobs, "attrs", {}).get("errors", {})
        if board_errors:
            for board, err in board_errors.items():
                log_stderr(f"[board-error] {label} | {board}: {err}")

        if getattr(jobs, "empty", True):
            continue

        for record in jobs.to_dict(orient="records"):
            normalized = normalize_row(record, market_track)
            if normalized is not None:
                results.append(normalized)

    return results


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Fetch multi-market QA/SDET jobs.")
    parser.add_argument(
        "--limit",
        type=int,
        default=5,
        help="Maximum jobs requested per site/query (default: 5).",
    )
    parser.add_argument(
        "--hours",
        type=int,
        default=72,
        help="Only return jobs posted within the last N hours (default: 72).",
    )
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    limit = max(1, args.limit)
    hours_old = max(1, args.hours)

    jobs = run_scraper(limit=limit, hours_old=hours_old)
    sys.stdout.write(json.dumps(jobs, ensure_ascii=True, allow_nan=False))
    sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
