#!/usr/bin/env python3
"""Build a publish:false Commons candidate from an unmatched checker failure.

The candidate is JSON for a person to review. This module does not open a
socket and does not write a file. Contact: contact@neomorphic.io
"""

from __future__ import annotations

import hashlib
import re
from datetime import datetime, timedelta, timezone
from urllib.parse import urlsplit, urlunsplit

SCHEMA_SOURCE = "https://neomorphic.io/commons/units.json"
SURFACES = {
    "x402",
    "mpp",
    "facilitator",
    "bazaar",
    "catalog",
    "mcp",
    "mcp-registry",
    "a2a",
    "openapi",
    "release",
    "irs",
    "formation",
    "banking",
    "payments-platform",
    "app-store",
}
ESCALATION = {
    "mcp": "mcp-a2a",
    "mcp-registry": "mcp-a2a",
    "a2a": "mcp-a2a",
}
SKIP_CODES = {
    "units_unavailable",
    "units_unreadable",
    "unit_id_absent",
    "transport",
    "body_too_large",
    "probe_failed",
    "spec_fetch_failed",
    "catalog_unreadable",
    "tools_call_sent",
}
PROVIDER_RE = re.compile(r"^[a-z0-9][a-z0-9.-]{1,47}$")
CODE_RE = re.compile(r"^[a-z0-9][a-z0-9_.:-]{1,95}$")
UNIT_ID_RE = re.compile(r"^ku_[0-9a-f]{32}$")
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
UNIT_KEYS = {
    "id",
    "version",
    "domains",
    "insight",
    "context",
    "evidence",
    "tier",
    "created_by",
    "flags",
    "extensions",
}


def clean(text, limit):
    value = str(text or "")
    value = value.replace("\u2014", "-").replace("\u2013", "-")
    value = " ".join(value.split())
    if len(value) > limit:
        value = value[: limit - 3].rstrip() + "..."
    return value


def candidate_id(key):
    return "ku_" + hashlib.sha256(key.encode("utf-8")).hexdigest()[:32]


def provider_for(url, fallback):
    host = ""
    if url:
        try:
            host = (urlsplit(str(url)).hostname or "").lower().rstrip(".")
        except ValueError:
            host = ""
    if PROVIDER_RE.fullmatch(host or ""):
        return host
    if PROVIDER_RE.fullmatch(fallback or ""):
        return fallback
    return "local-check"


def code_slug(code):
    slug = re.sub(r"[^a-z0-9_.:-]", "-", str(code or "").lower())
    slug = re.sub(r"-{2,}", "-", slug).strip("-")
    if not CODE_RE.fullmatch(slug or ""):
        slug = "unmatched-check"
    return slug[:96]


def index_records(records):
    if isinstance(records, dict):
        items = list(records.values())
    else:
        items = list(records or [])
    by_id = {}
    keys = set()
    for record in items:
        if not isinstance(record, dict) or not isinstance(record.get("id"), str):
            continue
        by_id[record["id"]] = record
        extensions = record.get("extensions") if isinstance(record.get("extensions"), dict) else {}
        signature = extensions.get("neomorphic:signature") if isinstance(extensions.get("neomorphic:signature"), dict) else {}
        key = signature.get("key")
        if isinstance(key, str) and key:
            keys.add(key)
    return by_id, keys


def classification(finding):
    if not isinstance(finding, dict) or finding.get("severity") != "error":
        return "ignore"
    code = str(finding.get("code") or "")
    if code in SKIP_CODES:
        return "ignore"
    note = str(finding.get("unitNote") or "")
    if "already matched" in note.lower():
        return "ignore"
    unit = finding.get("unit")
    if isinstance(unit, dict) and unit.get("id"):
        if unit.get("missing") is True or unit.get("catalogMatch") is False:
            return "known-missing"
        return "matched"
    return "unmatched"


def surface_for(code, url, default, kind_by_url):
    if str(code).startswith("openapi_"):
        return "openapi"
    kind = (kind_by_url or {}).get(url)
    if kind in {"mcp", "a2a", "x402"}:
        return kind
    if default in SURFACES:
        return default
    return "x402"


def https_urls(values):
    found = []
    for value in values or []:
        text = str(value or "")
        try:
            parts = urlsplit(text)
            if parts.scheme != "https" or not parts.hostname or parts.username is not None:
                continue
        except ValueError:
            continue
        safe = urlunsplit(("https", parts.netloc, parts.path, "", ""))
        if len(safe) <= 600 and safe not in found:
            found.append(safe)
    return found


def clock(now):
    moment = now or datetime.now(timezone.utc)
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    moment = moment.astimezone(timezone.utc).replace(microsecond=0)
    day = moment.date()
    return {
        "day": day.isoformat(),
        "stamp": moment.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "stale": (day + timedelta(days=14)).isoformat(),
    }


def iter_findings(report):
    if isinstance(report.get("findings"), list):
        fallback = report.get("url") or ""
        for item in report["findings"]:
            if isinstance(item, dict):
                yield item, item.get("url") or fallback
    for result in report.get("results") or []:
        if not isinstance(result, dict):
            continue
        target = result.get("target") or ""
        for item in result.get("findings") or []:
            if isinstance(item, dict):
                yield item, target


def status_of(finding):
    for key in ("status", "http"):
        value = finding.get(key)
        if isinstance(value, bool):
            continue
        if isinstance(value, int) and 100 <= value <= 599:
            return value
    http = finding.get("http")
    if isinstance(http, dict):
        value = http.get("status")
        if isinstance(value, int) and not isinstance(value, bool) and 100 <= value <= 599:
            return value
    return None


def build_unit(group, checker, when):
    surface = group["surface"]
    provider = group["provider"]
    code = group["code"]
    key = f"{surface}/{provider}/{code}"
    messages = group["messages"]
    summary = clean(messages[0], 500) or clean(f"Unmatched {code.replace('_', ' ')}", 500)
    detail_bits = list(messages)
    detail_bits.append(
        f"Loaded catalog had no matching unit for {key}. "
        f"Emitted by {checker} as a dry run. publish is false. No network write."
    )
    detail = clean(" ".join(detail_bits), 8000)
    action = clean(
        f"Correct the {code.replace('_', ' ')} failure. The checker reported: {messages[0]}",
        2000,
    )
    title = clean(f"Unmatched {code.replace('_', ' ')}", 120)
    if len(title) < 8:
        title = "Unmatched check failure"
    fix_summary = clean(action, 600)
    if len(fix_summary) < 8:
        fix_summary = "Correct the unmatched check failure."
    steps = []
    for message in messages[:12]:
        step = clean(message, 400)
        if step:
            steps.append(step)
    if not steps:
        steps = [fix_summary[:400]]
    sources = []
    observed = https_urls([group["url"]])
    if observed:
        sources.append({
            "kind": "observation",
            "url": observed[0],
            "observed_at": when["day"],
            "note": clean(messages[0], 400) or "Unpaid check observation.",
        })
    else:
        sources.append({
            "kind": "observation",
            "observed_at": when["day"],
            "note": clean(f"Target {group['url']}. {messages[0]}", 400) or "Unpaid check observation.",
        })
    for spec in https_urls(group["specs"])[:4]:
        sources.append({
            "kind": "doc",
            "url": spec,
            "observed_at": when["day"],
            "note": clean(f"Spec cited by {checker} for {code}.", 400),
        })
    signature = {
        "surface": surface,
        "provider": provider,
        "code": code,
        "key": key,
        "versions": clean(f"{checker} dry-run", 120),
        "environment": "unpaid read-only check",
    }
    http = group["http"]
    if http is not None:
        signature["http"] = http
    return {
        "id": candidate_id(key),
        "version": 1,
        "domains": [surface],
        "insight": {"summary": summary, "detail": detail, "action": action},
        "context": {"pattern": clean(code, 200) or "unmatched"},
        "evidence": {
            "confidence": 1.0,
            "confirmations": 1,
            "first_observed": when["stamp"],
            "last_confirmed": when["stamp"],
        },
        "tier": "public",
        "created_by": clean(f"dry-run:{checker}", 256) or "dry-run:checker",
        "flags": [],
        "extensions": {
            "neomorphic:title": title,
            "neomorphic:signature": signature,
            "neomorphic:status": "open",
            "neomorphic:fix": {"summary": fix_summary, "steps": steps},
            "neomorphic:sources": sources[:12],
            "neomorphic:author": {"kind": "unsigned"},
            "neomorphic:escalation": ESCALATION.get(surface, "seller"),
            "neomorphic:observed_at": when["day"],
            "neomorphic:updated_at": when["day"],
            "neomorphic:stale_after": when["stale"],
        },
    }


def build_envelope(report, checker, surface, records, now=None, kind_by_url=None, spec_urls=None):
    by_id, live_keys = index_records(records)
    when = clock(now)
    groups = {}
    skipped = []
    for finding, url in iter_findings(report):
        kind = classification(finding)
        if kind == "ignore" or kind == "matched":
            continue
        code = code_slug(finding.get("code"))
        if kind == "known-missing":
            skipped.append({
                "code": code,
                "reason": "known-unit-not-in-catalog",
                "id": finding.get("unit", {}).get("id"),
            })
            continue
        use_surface = surface_for(finding.get("code"), url, surface, kind_by_url)
        provider = provider_for(url, checker)
        key = f"{use_surface}/{provider}/{code}"
        if key in live_keys or candidate_id(key) in by_id:
            skipped.append({"code": code, "reason": "signature-already-in-catalog", "key": key})
            continue
        bucket = groups.get(key)
        message = f"The checker flagged {code}. Review the local finding for details."
        specs = list(finding.get("spec") or []) + list(spec_urls or [])
        if bucket is None:
            groups[key] = {
                "surface": use_surface,
                "provider": provider,
                "code": code,
                "url": next(iter(https_urls([url])), ""),
                "messages": [message],
                "specs": specs,
                "http": status_of(finding),
            }
        elif message not in bucket["messages"] and len(bucket["messages"]) < 12:
            bucket["messages"].append(message)
            bucket["specs"].extend(specs)
    units = [build_unit(groups[key], checker, when) for key in sorted(groups)]
    envelope = {
        "publish": False,
        "schema_source": SCHEMA_SOURCE,
        "network_write": False,
        "submission": "human-reviewed pull request only",
        "contact": "contact@neomorphic.io",
        "checker": checker,
        "units": units,
    }
    if skipped:
        envelope["skipped"] = skipped
    return envelope


def attach_report(report, checker, surface, records, now=None, kind_by_url=None, spec_urls=None):
    report["commonsCandidates"] = build_envelope(
        report,
        checker=checker,
        surface=surface,
        records=records,
        now=now,
        kind_by_url=kind_by_url,
        spec_urls=spec_urls,
    )
    return report["commonsCandidates"]


def validate_unit(unit):
    errors = []
    if not isinstance(unit, dict):
        return ["unit is not an object"]
    extra = set(unit) - UNIT_KEYS
    if extra:
        errors.append(f"unexpected unit keys: {sorted(extra)}")
    if "publish" in unit:
        errors.append("publish belongs on the envelope, not the unit")
    if not UNIT_ID_RE.fullmatch(str(unit.get("id") or "")):
        errors.append("id")
    if unit.get("version") != 1:
        errors.append("version")
    domains = unit.get("domains")
    if not isinstance(domains, list) or not domains or any(not isinstance(item, str) or len(item) > 64 for item in domains):
        errors.append("domains")
    insight = unit.get("insight") if isinstance(unit.get("insight"), dict) else {}
    if set(insight) != {"summary", "detail", "action"}:
        errors.append("insight keys")
    for name, limit in (("summary", 500), ("detail", 8000), ("action", 2000)):
        if not isinstance(insight.get(name), str) or len(insight.get(name)) > limit or not insight.get(name):
            errors.append(f"insight.{name}")
    evidence = unit.get("evidence") if isinstance(unit.get("evidence"), dict) else {}
    if not isinstance(evidence.get("confidence"), (int, float)) or not 0 <= evidence.get("confidence", -1) <= 1:
        errors.append("confidence")
    if evidence.get("confirmations") != 1:
        errors.append("confirmations")
    if unit.get("tier") != "public":
        errors.append("tier")
    if not isinstance(unit.get("created_by"), str) or len(unit["created_by"]) > 256:
        errors.append("created_by")
    if unit.get("flags") != []:
        errors.append("flags")
    extensions = unit.get("extensions") if isinstance(unit.get("extensions"), dict) else {}
    required = {
        "neomorphic:title",
        "neomorphic:signature",
        "neomorphic:status",
        "neomorphic:author",
        "neomorphic:observed_at",
        "neomorphic:updated_at",
        "neomorphic:escalation",
        "neomorphic:fix",
        "neomorphic:sources",
        "neomorphic:stale_after",
    }
    if not required <= set(extensions):
        errors.append("extensions required")
    title = extensions.get("neomorphic:title")
    if not isinstance(title, str) or not 8 <= len(title) <= 120:
        errors.append("title")
    signature = extensions.get("neomorphic:signature") if isinstance(extensions.get("neomorphic:signature"), dict) else {}
    if signature.get("surface") not in SURFACES:
        errors.append("surface")
    if not PROVIDER_RE.fullmatch(str(signature.get("provider") or "")):
        errors.append("provider")
    if not CODE_RE.fullmatch(str(signature.get("code") or "")):
        errors.append("code")
    key = signature.get("key")
    if key != f"{signature.get('surface')}/{signature.get('provider')}/{signature.get('code')}":
        errors.append("key")
    if extensions.get("neomorphic:status") != "open":
        errors.append("status")
    if extensions.get("neomorphic:author") != {"kind": "unsigned"}:
        errors.append("author")
    if extensions.get("neomorphic:escalation") not in {"seller", "buyer", "mcp-a2a", "company", "sell"}:
        errors.append("escalation")
    for field in ("neomorphic:observed_at", "neomorphic:updated_at", "neomorphic:stale_after"):
        if not DATE_RE.fullmatch(str(extensions.get(field) or "")):
            errors.append(field)
    fix = extensions.get("neomorphic:fix") if isinstance(extensions.get("neomorphic:fix"), dict) else {}
    summary = fix.get("summary")
    if not isinstance(summary, str) or not 8 <= len(summary) <= 600:
        errors.append("fix.summary")
    steps = fix.get("steps")
    if not isinstance(steps, list) or not steps or any(not isinstance(step, str) or not 1 <= len(step) <= 400 for step in steps):
        errors.append("fix.steps")
    sources = extensions.get("neomorphic:sources")
    if not isinstance(sources, list) or not sources:
        errors.append("sources")
    else:
        for source in sources:
            if not isinstance(source, dict):
                errors.append("source")
                continue
            if source.get("kind") not in {"observation", "issue", "pull-request", "release", "doc", "transaction", "unit"}:
                errors.append("source.kind")
            if not DATE_RE.fullmatch(str(source.get("observed_at") or "")):
                errors.append("source.observed_at")
            note = source.get("note")
            if not isinstance(note, str) or not 1 <= len(note) <= 400:
                errors.append("source.note")
            if "url" in source and not str(source["url"]).startswith("https://"):
                errors.append("source.url")
    blob = str(unit)
    if "\u2014" in blob or "\u2013" in blob:
        errors.append("forbidden mark")
    return errors


def validate_envelope(envelope):
    errors = []
    if not isinstance(envelope, dict):
        return ["envelope is not an object"]
    if envelope.get("publish") is not False:
        errors.append("publish")
    if envelope.get("network_write") is not False:
        errors.append("network_write")
    if envelope.get("schema_source") != SCHEMA_SOURCE:
        errors.append("schema_source")
    units = envelope.get("units")
    if not isinstance(units, list):
        errors.append("units")
        return errors
    for unit in units:
        errors.extend(validate_unit(unit))
    return errors
