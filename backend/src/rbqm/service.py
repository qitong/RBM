"""Thread-safe RBQM state machine over the fixed synthetic seed."""

from __future__ import annotations

import copy
import math
import re
import threading
from contextlib import nullcontext
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from src.rbqm.bound_threshold import resolve_bound_threshold
from src.rbqm.store import (
    atomic_write_json,
    deserialize_store_state,
    load_json_file,
    rbqm_store_path,
    serialize_store_state,
)
from src.rbqm.synthetic import DISCLAIMER, SEED, initial_state

NEXT: dict[str, set[str]] = {
    "Detected": {"Triaged", "Under_RCA"},
    "Triaged": {"Under_RCA", "Action_In_Progress", "Escalated"},
    "Under_RCA": {"Action_In_Progress", "Escalated"},
    "Action_In_Progress": {"Effectiveness_Check", "Escalated"},
    "Escalated": {"Action_In_Progress"},
    "Effectiveness_Check": {"Closed"},
    "Closed": set(),
}

CLOSE_FIELDS = ("rootCause", "assignee", "effectivenessNote")

_CLOCK_EPOCH = datetime(2026, 11, 24, 8, 0, 0, tzinfo=timezone.utc)
_SYNTHETIC_STUDY_RE = re.compile(r"^SYN-[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
_ALLOWED_SCOPES = frozenset({"site_kri", "study_qtl"})
_ALLOWED_UNITS = frozenset({"SD", "proportion", "%", "百分比", "天", "days", "count", "ratio"})
_PERCENT_UNITS = frozenset({"%", "百分比"})
_PROPORTION_UNITS = frozenset({"proportion", "ratio"})
_MAX_TEXT_LEN = 80
_MAX_DIMENSION_LEN = 120
_MAX_RATIONALE_LEN = 500


def closed_transition_block(current: str, missing: list[str]) -> str | None:
    """Return the close-gate code, or None when a Closed transition is allowed.

    Store.transition uses this for toStatus=Closed. Evidence completeness and
    the state edge stay separate: missing fields are CLOSE_GUARD, and a status
    other than the Effectiveness_Check predecessor is ILLEGAL_TRANSITION.
    """
    legal = current in NEXT and "Closed" in NEXT[current]
    if not legal:
        return "CLOSE_GUARD" if missing else "ILLEGAL_TRANSITION"
    if missing:
        return "CLOSE_GUARD"
    return None


class RbqmError(Exception):
    def __init__(
        self,
        status: int,
        code: str,
        message: str,
        *,
        missing: list[str] | None = None,
        current_status: str | None = None,
        field_errors: list[dict[str, str]] | None = None,
    ) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.missing = missing or []
        self.current_status = current_status
        self.field_errors = field_errors or []


def _text(value: object) -> str:
    return value.strip() if isinstance(value, str) else ""


def _is_valid_synthetic_study_id(value: object) -> bool:
    return isinstance(value, str) and bool(_SYNTHETIC_STUDY_RE.fullmatch(value))


def _parse_finite_number(raw: object) -> tuple[float | None, str | None]:
    if raw is None:
        return None, "REQUIRED"
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        return None, "INVALID_NUMBER"
    try:
        numeric = float(raw)
    except OverflowError:
        return None, "NUMERIC_OVERFLOW"
    if not math.isfinite(numeric):
        return None, "NON_FINITE"
    return (0.0 if numeric == 0.0 else numeric), None


class StoreRetiredError(RuntimeError):
    """Raised when a mutating or persisting call targets a retired Store instance."""


class Store:
    def __init__(self, persist_path: Path | str | None = None) -> None:
        self._lock = threading.RLock()
        self._retired: bool = False
        self._persist_path: Path | None = Path(persist_path) if persist_path is not None else None
        self._state = initial_state()
        self._tick = 0
        self._exceedance_observations: dict[str, list[dict[str, Any]]] = {}
        if self._persist_path is not None and self._persist_path.exists():
            self._load_unlocked()

    def retire(self) -> None:
        """Permanently retire this Store instance so subsequent mutations/writes fail closed."""
        with self._lock:
            self._retired = True

    @property
    def retired(self) -> bool:
        with self._lock:
            return self._retired

    def _ensure_active_unlocked(self) -> None:
        if self._retired:
            raise StoreRetiredError("Store 实例已随 reset_store() 退役，拒绝内存变更与写盘。")

    def _load_unlocked(self) -> None:
        if self._persist_path is None:
            return
        loaded = load_json_file(self._persist_path)
        if loaded is None:
            return
        state, tick, obs = deserialize_store_state(loaded)
        self._state = state
        self._tick = tick
        self._exceedance_observations = obs

    def _persist_snapshot_unlocked(
        self,
        state: dict[str, Any],
        tick: int,
        exceedance_observations: dict[str, list[dict[str, Any]]],
    ) -> None:
        self._ensure_active_unlocked()
        if self._persist_path is None:
            return
        payload = serialize_store_state(state, tick, exceedance_observations)
        atomic_write_json(self._persist_path, payload)

    def persist(self) -> Path | None:
        """Atomically persist the current store snapshot when persistence is configured."""
        with self._lock:
            self._ensure_active_unlocked()
            if self._persist_path is None:
                return None
            payload = serialize_store_state(
                self._state,
                self._tick,
                self._exceedance_observations,
            )
            return atomic_write_json(self._persist_path, payload)

    @property
    def persist_path(self) -> Path | None:
        with self._lock:
            return self._persist_path

    def clock(self) -> str:
        with self._lock:
            self._ensure_active_unlocked()
            self._tick += 1
            return (_CLOCK_EPOCH + timedelta(seconds=self._tick)).strftime("%Y-%m-%dT%H:%M:%SZ")

    @property
    def config_version(self) -> str:
        with self._lock:
            return self._state["configVersion"]

    @property
    def input_batch_hash(self) -> str:
        with self._lock:
            return self._state["inputBatchHash"]

    def metadata(self) -> tuple[str, str]:
        with self._lock:
            return self._state["configVersion"], self._state["inputBatchHash"]

    def snapshot(self) -> dict[str, Any]:
        with self._lock:
            return {
                "configVersion": self._state["configVersion"],
                "inputBatchHash": self._state["inputBatchHash"],
                "seed": self._state["seed"],
                "risks": copy.deepcopy(self._state["risks"]),
                "events": copy.deepcopy(self._state["events"]),
            }

    def study_view(self) -> dict[str, Any]:
        with self._lock:
            return {
                "study": copy.deepcopy(self._state["study"]),
                "ctqs": copy.deepcopy(self._state["ctqs"]),
                "assessments": copy.deepcopy(self._state["assessments"]),
                "configVersion": self._state["configVersion"],
                "rules": copy.deepcopy(self._state["rules"]),
                "seed": SEED,
            }

    def risks(self) -> list[dict[str, Any]]:
        with self._lock:
            versions = self._state["versions"]
            return [
                {**copy.deepcopy(risk), "boundThreshold": resolve_bound_threshold(risk, versions)}
                for risk in self._state["risks"]
            ]

    def risk_detail(self, risk_id: str) -> dict[str, Any]:
        with self._lock:
            risk = self._find_risk(risk_id)
            audits = [copy.deepcopy(event) for event in self._state["events"] if event.get("riskId") == risk_id]
            return {
                "risk": copy.deepcopy(risk),
                "audits": audits,
                "boundThreshold": resolve_bound_threshold(risk, self._state["versions"]),
            }

    def tasks(self) -> list[dict[str, Any]]:
        with self._lock:
            return copy.deepcopy(self._state["tasks"])

    def actions(self) -> list[dict[str, Any]]:
        with self._lock:
            return copy.deepcopy(self._state["actions"])

    def efficiency(self) -> dict[str, Any]:
        with self._lock:
            actions = self._state["actions"]
            closed = [item for item in actions if item["status"] == "closed" and item["cycleTimeDays"] is not None]
            cycles = sorted(item["cycleTimeDays"] for item in closed)
            avg = round(sum(cycles) / len(cycles), 1) if cycles else 0
            mid = cycles[len(cycles) // 2] if cycles else 0
            if cycles and len(cycles) % 2 == 0:
                mid = round((cycles[len(cycles) // 2 - 1] + cycles[len(cycles) // 2]) / 2, 1)
            by_site: dict[str, list[dict[str, Any]]] = {}
            by_cat: dict[str, list[dict[str, Any]]] = {}
            for item in actions:
                by_site.setdefault(item["siteId"], []).append(item)
                by_cat.setdefault(item["category"], []).append(item)

            def pack(groups: dict[str, list[dict[str, Any]]], key: str) -> list[dict[str, Any]]:
                rows = []
                for name, items in sorted(groups.items()):
                    done = [row for row in items if row["status"] == "closed" and row["cycleTimeDays"] is not None]
                    days = [row["cycleTimeDays"] for row in done]
                    rows.append({
                        key: name,
                        "avgCycleTimeDays": round(sum(days) / len(days), 1) if days else 0,
                        "count": len(items),
                        "closureRate": round(len(done) / len(items), 3) if items else 0,
                    })
                return rows

            site_rows = pack(by_site, "siteId")
            cat_rows = [
                {
                    "category": row["category"],
                    "avgCycleTimeDays": row["avgCycleTimeDays"],
                    "count": row["count"],
                }
                for row in pack(by_cat, "category")
            ]
            return {
                "avgCycleTimeDays": avg,
                "medianCycleTimeDays": mid,
                "closureRate": round(len(closed) / len(actions), 3) if actions else 0,
                "bySite": site_rows,
                "byCategory": cat_rows,
            }

    def audits(self) -> dict[str, Any]:
        with self._lock:
            events = copy.deepcopy(self._state["events"])
            return {"events": events, "logs": [self._to_log(event) for event in events]}

    def audit_source_snapshot(self) -> dict[str, Any]:
        """Deep-copied read-only snapshot for dual-store audit aggregation.

        Never advances the clock, never modifies state, and never writes back.
        """
        with getattr(self, "_lock", nullcontext()):
            return {
                "configVersion": self._state["configVersion"],
                "inputBatchHash": self._state["inputBatchHash"],
                "study": copy.deepcopy(self._state.get("study")),
                "risks": copy.deepcopy(self._state.get("risks", [])),
                "studyCandidates": copy.deepcopy(self._state.get("studyCandidates", [])),
                "events": copy.deepcopy(self._state.get("events", [])),
            }

    def comparison(self) -> dict[str, Any]:
        with self._lock:
            return copy.deepcopy(self._state["comparison"])

    def study_candidate_view(self) -> dict[str, Any]:
        from src.rbqm.study_candidate import public_view

        with self._lock:
            return copy.deepcopy(public_view(self._state["studyCandidates"], self._state["risks"]))

    def _begin_rollback_guard(self) -> tuple[dict[str, Any], int, dict[str, list[dict[str, Any]]]] | None:
        if self._persist_path is None:
            return None
        return (
            copy.deepcopy(self._state),
            self._tick,
            copy.deepcopy(self._exceedance_observations),
        )

    def _commit_or_rollback(
        self,
        backup: tuple[dict[str, Any], int, dict[str, list[dict[str, Any]]]] | None,
    ) -> None:
        if self._persist_path is None:
            return
        try:
            self._persist_snapshot_unlocked(
                self._state,
                self._tick,
                self._exceedance_observations,
            )
        except BaseException:
            if backup is not None:
                self._state, self._tick, self._exceedance_observations = backup
            raise

    def record_site_exceedances(self, operator: str, observations: list[dict[str, Any]]) -> dict[str, Any]:
        from src.rbqm.study_candidate import fold_exceedances, validate_observations

        with self._lock:
            self._ensure_active_unlocked()
            if not _text(operator):
                raise RbqmError(422, "OPERATOR_REQUIRED", "缺少操作者。未生成候选。")
            rules = self._state["rules"]
            try:
                validate_observations(rules, observations)
            except ValueError as error:
                if str(error) == "BLINDING_BLOCKED":
                    raise RbqmError(422, "BLINDING_BLOCKED", "带未授权破盲标记的行被拒绝，未生成候选。") from error
                raise
            backup = self._begin_rollback_guard()
            created = fold_exceedances(
                self._state["studyCandidates"],
                self._state["exceedanceCounts"],
                rules,
                observations,
                self._state["seenObservations"],
                self._exceedance_observations,
            )
            if created:
                stamp = self.clock()
                for item in self._state["studyCandidates"]:
                    if item["id"] in created and not item.get("generatedAt"):
                        item["generatedAt"] = stamp
                self._append_event(
                    event_type="CANDIDATE_RECORDED",
                    actor_role="central_monitor",
                    actor_name=_text(operator),
                    from_status=None,
                    to_status="pending_confirmation",
                    risk_id=None,
                    note="同一合成中心、同一指标反复越界，生成一条待人确认的研究级候选。",
                    before={},
                    after={"created": created},
                )
            self._commit_or_rollback(backup)
            view = self.study_candidate_view()
            view["createdCandidateIds"] = created
            return view

    def review_pack(self, subject_id: str) -> dict[str, Any]:
        from src.rbqm.review_pack import build_review, has_reading

        with self._lock:
            risks = self._state["risks"]
            candidates = self._state["studyCandidates"]
            versions = self._state["versions"]

            def _open(record: dict[str, Any], candidate: dict[str, Any] | None, subject_kind: str) -> dict[str, Any]:
                if not has_reading(record, candidate, subject_kind):
                    raise RbqmError(
                        422,
                        "REVIEW_NOT_OPENABLE",
                        "这条记录没有记下越界次数和生成时间，未打开复盘。",
                    )
                return build_review(
                    record,
                    versions,
                    candidate=candidate,
                    risks=risks,
                    subject_kind=subject_kind,
                    events=self._state["events"],
                )

            risk = next((item for item in risks if item["id"] == subject_id), None)
            if risk is not None:
                return _open(risk, None, "risk")
            candidate = next((item for item in candidates if item["id"] == subject_id), None)
            if candidate is not None:
                return _open(candidate, candidate, "candidate")
            matched = [item for item in risks if item.get("candidateId") == subject_id]
            if len(matched) == 1:
                return _open(matched[0], None, "risk")
            if len(matched) > 1:
                return _open({"id": subject_id, "studyId": None}, None, "risk")
            raise RbqmError(404, "REVIEW_NOT_FOUND", "没有这条合成风险或待确认候选。")

    def list_reviews(
        self,
        *,
        study_ids: list[str] | None = None,
        site_ids: list[str] | None = None,
        has_evidence_gap: bool | None = None,
        evidence_gap_code: str | None = None,
    ) -> list[dict[str, Any]]:
        from src.rbqm.review_pack import (
            EVIDENCE_GAP_CATALOG,
            collect_synthetic_review_entries,
            is_synthetic_id,
            summarize_review,
        )

        with self._lock:
            valid_gap_codes = {code for code, _label, _detail in EVIDENCE_GAP_CATALOG}
            if evidence_gap_code is not None:
                if (
                    not isinstance(evidence_gap_code, str)
                    or evidence_gap_code != evidence_gap_code.strip()
                    or evidence_gap_code not in valid_gap_codes
                ):
                    raise RbqmError(
                        422,
                        "INVALID_EVIDENCE_GAP_CODE",
                        "仅允许按已知证据缺口编码筛选，非法缺口编码已拒绝。",
                    )

            allowed_studies: set[str] | None = None
            if study_ids is not None:
                parsed_studies: list[str] = []
                seen_studies: set[str] = set()
                for raw in study_ids:
                    for part in raw.split(","):
                        if part != part.strip() or not is_synthetic_id(part):
                            raise RbqmError(
                                422,
                                "NON_SYNTHETIC_STUDY",
                                "仅允许筛选 SYN-* 完全合成研究复盘，非合成研究请求已拒绝。",
                            )
                        if part in seen_studies:
                            raise RbqmError(
                                422,
                                "DUPLICATE_STUDY_FILTER",
                                "复盘筛选不支持重复传入相同的 studyId 参数，请求已拒绝。",
                            )
                        seen_studies.add(part)
                        parsed_studies.append(part)
                if parsed_studies:
                    allowed_studies = set(parsed_studies)

            allowed_sites: set[str] | None = None
            if site_ids is not None:
                parsed_sites: list[str] = []
                seen_sites: set[str] = set()
                for raw in site_ids:
                    for part in raw.split(","):
                        if part != part.strip() or not is_synthetic_id(part):
                            raise RbqmError(
                                422,
                                "INVALID_SITE_FILTER",
                                "仅允许按有效 SYN-* 合成中心编号筛选，非法或空白中心参数已拒绝。",
                            )
                        if part in seen_sites:
                            raise RbqmError(
                                422,
                                "DUPLICATE_SITE_FILTER",
                                "复盘筛选不支持重复传入相同的 siteId 参数，请求已拒绝。",
                            )
                        seen_sites.add(part)
                        parsed_sites.append(part)
                if parsed_sites:
                    allowed_sites = set(parsed_sites)

            openable_reviews, _unopenable = collect_synthetic_review_entries(
                self._state["risks"],
                self._state["studyCandidates"],
                self._state["versions"],
                self._state["events"],
                allowed_studies=allowed_studies,
            )
            summaries = [summarize_review(review) for review in openable_reviews]

            filtered: list[dict[str, Any]] = []
            for item in summaries:
                if allowed_sites is not None and item["siteId"] not in allowed_sites:
                    continue
                if has_evidence_gap is not None and item["hasEvidenceGap"] is not has_evidence_gap:
                    continue
                if evidence_gap_code is not None and evidence_gap_code not in item["evidenceGapCodes"]:
                    continue
                filtered.append(item)
            return filtered

    def review_summary(self, *, study_id: str | None = None) -> dict[str, Any]:
        from src.rbqm.review_summary import build_review_summary

        with self._lock:
            return build_review_summary(
                study=self._state.get("study"),
                risks=self._state["risks"],
                candidates=self._state["studyCandidates"],
                versions=self._state["versions"],
                events=self._state["events"],
                study_filter=study_id,
            )

    def capa_evidence_readiness(
        self,
        *,
        study_id: str | None = None,
        readiness: str | None = None,
    ) -> dict[str, Any]:
        from src.rbqm.capa_evidence import build_capa_evidence_readiness

        with self._lock:
            return build_capa_evidence_readiness(
                study=self._state.get("study"),
                risks=self._state["risks"],
                actions=self._state["actions"],
                tasks=self._state["tasks"],
                candidates=self._state["studyCandidates"],
                assess_close=self.assess_close,
                study_filter=study_id,
                readiness_filter=readiness,
            )

    def export_review_pack(self, subject_id: str) -> dict[str, Any]:
        from src.rbqm.review_pack import (
            REVIEW_CANDIDATE_STATUSES,
            build_review,
            build_review_export,
            has_reading,
            is_synthetic_record,
        )

        with self._lock:
            risks = self._state["risks"]
            candidates = self._state["studyCandidates"]
            versions = self._state["versions"]

            def _export(record: dict[str, Any], candidate: dict[str, Any] | None, subject_kind: str) -> dict[str, Any]:
                if not is_synthetic_record(record):
                    raise RbqmError(
                        422,
                        "NON_SYNTHETIC_STUDY",
                        "仅允许导出 SYN-* 完全合成研究复盘包，非合成记录已拒绝导出。",
                    )
                if subject_kind == "candidate" and candidate is not None and candidate.get("status") not in REVIEW_CANDIDATE_STATUSES:
                    raise RbqmError(
                        422,
                        "REVIEW_NOT_OPENABLE",
                        "仅支持导出待确认研究级候选复盘包。",
                    )
                if not has_reading(record, candidate, subject_kind):
                    raise RbqmError(
                        422,
                        "REVIEW_NOT_OPENABLE",
                        "这条记录没有记下越界次数和生成时间，未导出复盘包。",
                    )
                review = build_review(
                    record,
                    versions,
                    candidate=candidate,
                    risks=risks,
                    subject_kind=subject_kind,
                    events=self._state["events"],
                )
                return build_review_export(review)

            risk = next((item for item in risks if item["id"] == subject_id), None)
            if risk is not None:
                return _export(risk, None, "risk")
            candidate = next((item for item in candidates if item["id"] == subject_id), None)
            if candidate is not None:
                return _export(candidate, candidate, "candidate")
            matched = [item for item in risks if item.get("candidateId") == subject_id]
            if len(matched) == 1:
                return _export(matched[0], None, "risk")
            if len(matched) > 1:
                raise RbqmError(
                    422,
                    "REVIEW_NOT_OPENABLE",
                    "这条记录没有记下越界次数和生成时间，未导出复盘包。",
                )
            raise RbqmError(404, "REVIEW_NOT_FOUND", "没有这条合成风险或待确认候选。")

    def confirm_study_candidate(self, candidate_id: str, operator: str) -> dict[str, Any]:
        with self._lock:
            self._ensure_active_unlocked()
            if not _text(operator):
                raise RbqmError(422, "OPERATOR_REQUIRED", "缺少操作者。研究级列表保持不变。")
            found = next((item for item in self._state["studyCandidates"] if item["id"] == candidate_id), None)
            if found is None:
                raise RbqmError(404, "CANDIDATE_NOT_FOUND", "没有这条待确认的研究级候选。")
            if found["status"] != "confirmed":
                backup = self._begin_rollback_guard()
                found["status"] = "confirmed"
                found["confirmedBy"] = _text(operator)
                self._append_event(
                    event_type="CANDIDATE_CONFIRMED",
                    actor_role="rbqm_lead",
                    actor_name=_text(operator),
                    from_status="pending_confirmation",
                    to_status="confirmed",
                    risk_id=None,
                    note="人确认了研究级候选。不生成研究级 QTL 信号。",
                    before={"status": "pending_confirmation"},
                    after={"status": "confirmed", "candidateId": candidate_id},
                )
                self._commit_or_rollback(backup)
            return self.study_candidate_view()

    def thresholds(self) -> dict[str, Any]:
        with self._lock:
            return {
                "configVersion": self._state["configVersion"],
                "versions": copy.deepcopy(self._state["versions"]),
                "rules": copy.deepcopy(self._state["rules"]),
            }

    def save_thresholds(
        self,
        operator: str,
        operator_role: str,
        rules: list[dict[str, Any]],
        *,
        study_id: str | None = None,
    ) -> dict[str, Any]:
        with self._lock:
            self._ensure_active_unlocked()
            field_errors: list[dict[str, str]] = []
            operator_clean = _text(operator)
            if not operator_clean:
                field_errors.append({"field": "operator", "code": "REQUIRED"})
            elif len(operator_clean) > _MAX_TEXT_LEN:
                field_errors.append({"field": "operator", "code": "TOO_LONG"})

            role_clean = _text(operator_role)
            if not role_clean:
                field_errors.append({"field": "operatorRole", "code": "REQUIRED"})
            elif len(role_clean) > _MAX_TEXT_LEN:
                field_errors.append({"field": "operatorRole", "code": "TOO_LONG"})

            target_study_id: object = self._state["study"]["studyId"] if study_id is None else study_id
            study_valid = _is_valid_synthetic_study_id(target_study_id)
            if not study_valid:
                field_errors.append({"field": "studyId", "code": "NON_SYNTHETIC_STUDY"})

            normalized_rules: list[dict[str, Any]] = []
            if not isinstance(rules, list) or len(rules) == 0:
                field_errors.append({"field": "rules", "code": "RULES_REQUIRED"})
            else:
                seen_rule_keys: set[tuple[str, str]] = set()
                for index, rule in enumerate(rules):
                    prefix = f"rules[{index}]"
                    if not isinstance(rule, dict):
                        field_errors.append({"field": prefix, "code": "INVALID_RULE"})
                        continue

                    if "studyId" in rule and rule["studyId"] is not None:
                        rule_study = rule["studyId"]
                        if not _is_valid_synthetic_study_id(rule_study) or (
                            study_valid and rule_study != target_study_id
                        ):
                            field_errors.append({"field": f"{prefix}.studyId", "code": "NON_SYNTHETIC_STUDY"})

                    scope_raw = rule.get("scope")
                    scope_valid = False
                    if not isinstance(scope_raw, str) or not scope_raw.strip():
                        field_errors.append({"field": f"{prefix}.scope", "code": "REQUIRED"})
                    elif scope_raw != scope_raw.strip() or scope_raw not in _ALLOWED_SCOPES:
                        field_errors.append({"field": f"{prefix}.scope", "code": "INVALID_SCOPE"})
                    else:
                        scope_valid = True

                    ctq_raw = rule.get("ctqId")
                    ctq_clean = _text(ctq_raw)
                    if not ctq_clean:
                        field_errors.append({"field": f"{prefix}.ctqId", "code": "REQUIRED"})
                    elif len(ctq_clean) > _MAX_TEXT_LEN:
                        field_errors.append({"field": f"{prefix}.ctqId", "code": "TOO_LONG"})

                    metric_raw = rule.get("metric")
                    metric_valid = False
                    if not isinstance(metric_raw, str) or not metric_raw.strip():
                        field_errors.append({"field": f"{prefix}.metric", "code": "REQUIRED"})
                    elif (
                        metric_raw != metric_raw.strip()
                        or any(ch.isspace() for ch in metric_raw)
                        or len(metric_raw) > _MAX_TEXT_LEN
                    ):
                        field_errors.append({"field": f"{prefix}.metric", "code": "INVALID_METRIC"})
                    else:
                        metric_valid = True

                    if scope_valid and metric_valid:
                        pair = (str(scope_raw), str(metric_raw))
                        if pair in seen_rule_keys:
                            field_errors.append({"field": f"{prefix}.metric", "code": "DUPLICATE_RULE"})
                        else:
                            seen_rule_keys.add(pair)

                    dimension_raw = rule.get("dimension")
                    dimension_clean = _text(dimension_raw)
                    if not dimension_clean:
                        field_errors.append({"field": f"{prefix}.dimension", "code": "REQUIRED"})
                    elif len(dimension_clean) > _MAX_DIMENSION_LEN:
                        field_errors.append({"field": f"{prefix}.dimension", "code": "TOO_LONG"})

                    unit_raw = rule.get("unit")
                    unit_valid = False
                    if not isinstance(unit_raw, str) or not unit_raw.strip():
                        field_errors.append({"field": f"{prefix}.unit", "code": "REQUIRED"})
                    elif unit_raw != unit_raw.strip() or unit_raw not in _ALLOWED_UNITS:
                        field_errors.append({"field": f"{prefix}.unit", "code": "INVALID_UNIT"})
                    else:
                        unit_valid = True

                    rationale_raw = rule.get("rationale", "")
                    if rationale_raw is None:
                        rationale_clean = ""
                    elif not isinstance(rationale_raw, str):
                        rationale_clean = ""
                        field_errors.append({"field": f"{prefix}.rationale", "code": "INVALID_RATIONALE"})
                    elif len(rationale_raw) > _MAX_RATIONALE_LEN:
                        rationale_clean = rationale_raw
                        field_errors.append({"field": f"{prefix}.rationale", "code": "TOO_LONG"})
                    else:
                        rationale_clean = rationale_raw

                    warning, warning_err = _parse_finite_number(rule.get("warningThreshold"))
                    if warning_err is not None:
                        field_errors.append({"field": f"{prefix}.warningThreshold", "code": warning_err})
                    elif warning is not None and warning <= 0:
                        field_errors.append({"field": f"{prefix}.warningThreshold", "code": "NON_POSITIVE_THRESHOLD"})

                    action, action_err = _parse_finite_number(rule.get("actionThreshold"))
                    if action_err is not None:
                        field_errors.append({"field": f"{prefix}.actionThreshold", "code": action_err})
                    elif action is not None and action <= 0:
                        field_errors.append({"field": f"{prefix}.actionThreshold", "code": "NON_POSITIVE_THRESHOLD"})

                    if warning is not None and action is not None and warning >= action:
                        field_errors.append({"field": f"{prefix}.warningThreshold", "code": "THRESHOLD_ORDER"})

                    if unit_valid:
                        if unit_raw in _PERCENT_UNITS:
                            if warning is not None and warning > 100.0:
                                field_errors.append({"field": f"{prefix}.warningThreshold", "code": "OUT_OF_RANGE"})
                            if action is not None and action > 100.0:
                                field_errors.append({"field": f"{prefix}.actionThreshold", "code": "OUT_OF_RANGE"})
                        elif unit_raw in _PROPORTION_UNITS:
                            if warning is not None and warning > 1.0:
                                field_errors.append({"field": f"{prefix}.warningThreshold", "code": "OUT_OF_RANGE"})
                            if action is not None and action > 1.0:
                                field_errors.append({"field": f"{prefix}.actionThreshold", "code": "OUT_OF_RANGE"})

                    weight, weight_err = _parse_finite_number(rule.get("weight"))
                    if weight_err is not None:
                        field_errors.append({"field": f"{prefix}.weight", "code": weight_err})
                    elif weight is not None and weight < 0:
                        field_errors.append({"field": f"{prefix}.weight", "code": "NEGATIVE_WEIGHT"})
                    elif weight is not None and weight > 1.0:
                        field_errors.append({"field": f"{prefix}.weight", "code": "OUT_OF_RANGE"})

                    if not field_errors:
                        normalized_rules.append({
                            "scope": str(scope_raw),
                            "ctqId": ctq_clean,
                            "metric": str(metric_raw),
                            "dimension": dimension_clean,
                            "unit": str(unit_raw),
                            "warningThreshold": warning,
                            "actionThreshold": action,
                            "weight": weight,
                            "rationale": rationale_clean,
                        })

            if field_errors:
                raise RbqmError(
                    422,
                    "THRESHOLD_INVALID",
                    "阈值版本未保存，当前版本保持不变。",
                    current_status=self._state["configVersion"],
                    field_errors=field_errors,
                )

            backup = self._begin_rollback_guard()
            previous = self._state["configVersion"]
            number = int(previous.lstrip("v")) + 1
            version = f"v{number}"
            stored = [
                {
                    **rule,
                    "thresholdId": f"THR-{version}-{rule['metric']}",
                    "configVersion": version,
                }
                for rule in normalized_rules
            ]
            self._state["configVersion"] = version
            self._state["rules"] = stored
            self._state["versions"].append({
                "configVersion": version,
                "studyId": str(target_study_id),
                "rules": stored,
                "operator": operator_clean,
            })
            self._append_event(
                event_type="THRESHOLD_SET",
                actor_role=role_clean,
                actor_name=operator_clean,
                from_status=None,
                to_status=None,
                risk_id=None,
                note=f"阈值版本从 {previous} 更新为 {version}。",
                before={"configVersion": previous},
                after={"configVersion": version},
            )
            self._commit_or_rollback(backup)
            return self.thresholds()

    def transition(self, risk_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            self._ensure_active_unlocked()
            risk = self._find_risk(risk_id)
            target = str(payload.get("toStatus") or "")
            operator = _text(payload.get("operator"))
            if not operator:
                raise RbqmError(422, "OPERATOR_REQUIRED", "缺少操作者。状态保持不变。", current_status=risk["status"])
            current = risk["status"]
            if target == "Closed":
                missing = self._missing_close_fields(risk, payload)
                code = closed_transition_block(current, missing)
                if code == "ILLEGAL_TRANSITION" or (code == "CLOSE_GUARD" and "Closed" not in NEXT.get(current, ())):
                    message = f"不能从 {current} 进入 {target}。"
                    if missing:
                        message += "缺少 " + "、".join(missing) + "。"
                    message += f"状态保持 {current}。"
                    raise RbqmError(422, code or "ILLEGAL_TRANSITION", message, missing=missing, current_status=current)
                if code == "CLOSE_GUARD":
                    raise RbqmError(
                        422,
                        "CLOSE_GUARD",
                        f"不能关闭：缺少 {'、'.join(missing)}。状态保持 {current}。",
                        missing=missing,
                        current_status=current,
                    )
            elif target not in NEXT[current]:
                message = f"不能从 {current} 进入 {target or '空状态'}。状态保持 {current}。"
                raise RbqmError(
                    422,
                    "ILLEGAL_TRANSITION",
                    message,
                    missing=[],
                    current_status=current,
                )
            if target == "Action_In_Progress":
                missing = []
                if not (_text(payload.get("rootCause")) or _text(risk.get("rootCause"))):
                    missing.append("rootCause")
                if not (_text(payload.get("assignee")) or _text(risk.get("assignee"))):
                    missing.append("assignee")
                if missing:
                    raise RbqmError(
                        422,
                        "ACTION_GUARD",
                        f"不能进入行动：缺少 {'、'.join(missing)}。状态保持 {current}。",
                        missing=missing,
                        current_status=current,
                    )
            backup = self._begin_rollback_guard()
            before = {"status": current}
            self._apply_fields(risk, payload)
            risk["status"] = target
            task_id = risk.get("taskId")
            capa_id = risk.get("capaId")
            if target == "Action_In_Progress" and not task_id:
                task_id = f"TASK-{risk_id}"
                capa_id = f"CAPA-{risk_id}"
                risk["taskId"] = task_id
                risk["capaId"] = capa_id
                self._state["tasks"].append({
                    "taskId": task_id,
                    "title": risk.get("actionSummary") or risk["title"],
                    "relatedAlertId": risk_id,
                    "siteId": risk.get("siteId") or STUDY_SITE_FALLBACK(risk),
                    "siteName": risk.get("siteId") or "SYN-STUDY-001",
                    "assignee": risk.get("assignee") or "",
                    "category": risk["title"],
                    "status": "In Progress",
                    "priority": "High",
                    "createdAt": self.clock(),
                    "dueDate": (risk.get("dueDate") or "2026-12-31") + "T00:00:00Z",
                })
                self._state["actions"].append({
                    "id": capa_id,
                    "riskId": risk_id,
                    "siteId": risk.get("siteId") or "SYN-STUDY-001",
                    "category": risk["title"],
                    "openDate": "2026-11-24",
                    "closeDate": None,
                    "status": "open",
                    "cycleTimeDays": None,
                    "assignee": risk.get("assignee") or "",
                    "summary": risk.get("actionSummary") or "",
                })
            if target == "Closed":
                self._close_linked(risk)
            self._append_event(
                event_type="TRANSITION",
                actor_role=_text(payload.get("operatorRole")) or "central_monitor",
                actor_name=operator,
                from_status=current,
                to_status=target,
                risk_id=risk_id,
                task_id=risk.get("taskId"),
                capa_id=risk.get("capaId"),
                note=_text(payload.get("rootCause")) or _text(payload.get("effectivenessNote")) or f"{current} → {target}",
                before=before,
                after={"status": target, "configVersion": risk["configVersion"]},
                config_version=risk["configVersion"],
            )
            self._commit_or_rollback(backup)
            return self.risk_detail(risk_id)

    def _close_linked(self, risk: dict[str, Any]) -> None:
        for task in self._state["tasks"]:
            if task["taskId"] == risk.get("taskId"):
                task["status"] = "Resolved"
        for action in self._state["actions"]:
            if action["id"] == risk.get("capaId") and action["status"] != "closed":
                action["status"] = "closed"
                action["closeDate"] = "2026-11-24"
                action["cycleTimeDays"] = 1

    def _apply_fields(self, risk: dict[str, Any], payload: dict[str, Any]) -> None:
        for key in ("rootCause", "assignee", "dueDate", "actionSummary", "effectivenessNote"):
            incoming = _text(payload.get(key))
            if incoming:
                risk[key] = incoming

    def _missing_close_fields(self, risk: dict[str, Any], payload: dict[str, Any]) -> list[str]:
        missing = []
        for key in CLOSE_FIELDS:
            if not (_text(payload.get(key)) or _text(risk.get(key))):
                missing.append(key)
        return missing

    def assess_close(self, risk: dict[str, Any], payload: dict[str, Any] | None = None) -> tuple[list[str], bool]:
        """Read-only view of the Closed gate. Does not change the risk."""
        with self._lock:
            supplied = {} if payload is None else payload
            missing = self._missing_close_fields(risk, supplied)
            current = risk.get("status")
            status = current if isinstance(current, str) else ""
            return missing, closed_transition_block(status, missing) is None

    def _find_risk(self, risk_id: str) -> dict[str, Any]:
        for risk in self._state["risks"]:
            if risk["id"] == risk_id:
                return risk
        raise RbqmError(404, "RISK_NOT_FOUND", "没有这条合成风险。")

    def _append_event(self, **kwargs: Any) -> None:
        number = len(self._state["events"]) + 1
        event = {
            "eventId": f"AUD-{number:04d}",
            "type": kwargs["event_type"],
            "at": self.clock(),
            "actorRole": kwargs["actor_role"],
            "actorName": kwargs["actor_name"],
            "fromStatus": kwargs["from_status"],
            "toStatus": kwargs["to_status"],
            "configVersion": kwargs.get("config_version") or self._state["configVersion"],
            "riskId": kwargs["risk_id"],
            "taskId": kwargs.get("task_id"),
            "capaId": kwargs.get("capa_id"),
            "inputBatchHash": self._state["inputBatchHash"],
            "note": kwargs["note"],
            "before": kwargs.get("before") or {},
            "after": kwargs.get("after") or {},
        }
        self._state["events"].append(event)

    def _to_log(self, event: dict[str, Any]) -> dict[str, Any]:
        to_status = event.get("toStatus")
        event_type = event.get("type")
        if event_type == "THRESHOLD_SET":
            action = "UPDATE_THRESHOLD"
        elif to_status == "Closed":
            action = "CLOSE_ALERT"
        elif event_type == "TRANSITION" and to_status == "Action_In_Progress":
            action = "CREATE_TASK"
        elif to_status == "Effectiveness_Check":
            action = "RESOLVE_TASK"
        else:
            action = "STATE_TRANSITION"
        return {
            "logId": event["eventId"],
            "timestamp": event["at"],
            "userId": event["actorRole"],
            "userName": event["actorName"],
            "actionType": action,
            "description": event["note"],
            "details": {
                "riskId": event.get("riskId"),
                "fromStatus": event.get("fromStatus"),
                "toStatus": event.get("toStatus"),
                "configVersion": event.get("configVersion"),
                "inputBatchHash": event.get("inputBatchHash"),
                "taskId": event.get("taskId"),
                "capaId": event.get("capaId"),
            },
        }


def STUDY_SITE_FALLBACK(risk: dict[str, Any]) -> str:
    return risk.get("siteId") or "SYN-STUDY-001"


_store_lock = threading.RLock()
_store: Store | None = None


def get_store() -> Store:
    global _store
    with _store_lock:
        if _store is None:
            _store = Store(persist_path=rbqm_store_path())
        return _store


def reset_store(*, persist_path: Path | str | None = None) -> Store:
    global _store
    # Strict lock hierarchy: always acquire _store_lock before old_store._lock.
    # Store methods never acquire _store_lock, so this ordering is deadlock-free
    # and drains any in-flight write on old_store before unlinking/replacing.
    with _store_lock:
        old_store = _store
        path = Path(persist_path) if persist_path is not None else rbqm_store_path()
        if old_store is not None:
            with old_store._lock:
                old_store._retired = True
                if path is not None and path.exists():
                    path.unlink()
                _store = Store(persist_path=path)
                return _store
        if path is not None and path.exists():
            path.unlink()
        _store = Store(persist_path=path)
        return _store


def envelope(data: Any, store: Store | None = None) -> dict[str, Any]:
    current = store or get_store()
    config_version, input_batch_hash = current.metadata()
    return {
        "ok": True,
        "dataSourceMode": "synthetic",
        "isSynthetic": True,
        "disclaimer": DISCLAIMER,
        "configVersion": config_version,
        "inputBatchHash": input_batch_hash,
        "fallbackActive": False,
        "data": data,
    }
