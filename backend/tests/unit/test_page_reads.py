from datetime import UTC, datetime, timedelta

from sqlalchemy import event

from app.forms.catalog import FORM_TYPES


def _household(client) -> str:
    return client.post(
        "/api/households", json={"name": "Home", "household_type": "family"}
    ).json()["id"]


def _child(
    client, household_id: str, first_name: str = "Sam", last_name: str = "Kid"
) -> str:
    return client.post(
        f"/api/households/{household_id}/members",
        json={
            "household_role": "child",
            "first_name": first_name,
            "last_name": last_name,
        },
    ).json()["id"]


def _capture(engine):
    statements: list[str] = []

    def before(_conn, _cursor, statement, _parameters, _context, _executemany):
        statements.append(statement)

    event.listen(engine, "before_cursor_execute", before)
    return statements, before


def test_summary_log_list_skips_payloads_and_per_row_member_lookups(
    client, sqlite_engine
) -> None:
    household_id = _household(client)
    members = [
        _child(client, household_id, "Ann", "One"),
        _child(client, household_id, "Bea", "Two"),
        _child(client, household_id, "Cy", "Three"),
    ]
    for index, member_id in enumerate(members):
        created = client.post(
            f"/api/households/{household_id}/logs",
            json={
                "form_type_code": "daily_care",
                "subject_member_id": member_id,
                "occurred_at": (
                    datetime(2026, 8, 1, tzinfo=UTC) + timedelta(hours=index)
                ).isoformat(),
                "submit": True,
                "payload": {"mood": "good", "activities": "park", "notes": "x" * 400},
            },
        )
        assert created.status_code == 201, created.text

    statements, hook = _capture(sqlite_engine)
    try:
        response = client.get(f"/api/households/{household_id}/logs?summary=true")
    finally:
        event.remove(sqlite_engine, "before_cursor_execute", hook)

    assert response.status_code == 200, response.text
    rows = response.json()
    assert len(rows) == 3
    assert {row["subject_name"] for row in rows} == {"Ann One", "Bea Two", "Cy Three"}
    assert "payload" not in rows[0]
    assert "attachments" not in rows[0]
    lowered = [statement.lower() for statement in statements]
    assert "payload" not in "\n".join(lowered)
    batched_names = [
        statement
        for statement in lowered
        if "household_members" in statement and " in " in statement
    ]
    assert len(batched_names) == 1


def test_log_list_limit_returns_the_newest_rows_only(client) -> None:
    household_id = _household(client)
    member_id = _child(client, household_id)
    for index in range(3):
        client.post(
            f"/api/households/{household_id}/logs",
            json={
                "form_type_code": "daily_care",
                "subject_member_id": member_id,
                "occurred_at": (
                    datetime(2026, 8, 1, tzinfo=UTC) + timedelta(hours=index)
                ).isoformat(),
                "submit": True,
                "payload": {"mood": "good", "activities": "park"},
            },
        )
    response = client.get(f"/api/households/{household_id}/logs?summary=true&limit=1")
    assert response.status_code == 200, response.text
    rows = response.json()
    assert len(rows) == 1
    assert rows[0]["occurred_at"].startswith("2026-08-01T02:")


def test_profile_identity_skips_hidden_collections(client, sqlite_engine) -> None:
    household_id = _household(client)
    member_id = _child(client, household_id)
    added = client.post(
        f"/api/households/{household_id}/members/{member_id}/allergies",
        json={"allergen": "Peanuts", "severity": "severe"},
    )
    assert added.status_code == 200, added.text

    statements, hook = _capture(sqlite_engine)
    try:
        response = client.get(
            f"/api/households/{household_id}/members/{member_id}/profile?sections=identity"
        )
    finally:
        event.remove(sqlite_engine, "before_cursor_execute", hook)

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["first_name"] == "Sam"
    assert "allergies" not in body
    assert "medications" not in body
    assert "clinicians" not in body
    sql = "\n".join(statements).lower()
    assert "allergies" not in sql
    assert "medications" not in sql

    health = client.get(
        f"/api/households/{household_id}/members/{member_id}/profile?sections=health"
    )
    assert health.status_code == 200, health.text
    assert health.json()["allergies"][0]["allergen"] == "Peanuts"
    assert "clinicians" not in health.json()


def test_dashboard_limits_recent_logs_and_uses_today_doses(client) -> None:
    household_id = _household(client)
    member_id = _child(client, household_id)
    med_id = client.post(
        f"/api/households/{household_id}/members/{member_id}/medications",
        json={
            "name": "Cetirizine",
            "dose": "5mg",
            "route": "oral",
            "frequency": "daily",
            "schedule_times": ["08:00"],
        },
    ).json()["id"]
    client.post(
        f"/api/households/{household_id}/members/{member_id}/medications",
        json={
            "name": "Ibuprofen",
            "dose": "200mg",
            "route": "oral",
            "frequency": "daily",
            "schedule_times": ["20:00"],
        },
    )
    given = client.post(
        f"/api/households/{household_id}/logs",
        json={
            "form_type_code": "medication_administration",
            "subject_member_id": member_id,
            "occurred_at": datetime.now(UTC).isoformat(),
            "submit": True,
            "payload": {
                "medication_id": med_id,
                "quantity_given": 1,
                "outcome": "given",
            },
        },
    )
    assert given.status_code == 201, given.text
    later = datetime.now(UTC) + timedelta(minutes=5)
    for index in range(11):
        created = client.post(
            f"/api/households/{household_id}/logs",
            json={
                "form_type_code": "daily_care",
                "subject_member_id": member_id,
                "occurred_at": (later + timedelta(minutes=index)).isoformat(),
                "submit": True,
                "payload": {"mood": "good", "activities": "park"},
            },
        )
        assert created.status_code == 201, created.text

    dash = client.get(f"/api/households/{household_id}/dashboard")
    assert dash.status_code == 200, dash.text
    body = dash.json()
    assert len(body["recent_logs"]) == 10
    assert "payload" not in body["recent_logs"][0]
    due = {item["medication_name"] for item in body["meds_due"]}
    assert "Cetirizine" not in due
    assert "Ibuprofen" in due


def test_static_catalogs_can_be_cached_and_summarized(client) -> None:
    summary = client.get("/api/form-types?summary=true")
    assert summary.status_code == 200, summary.text
    assert summary.headers["cache-control"] == "private, max-age=86400"
    assert len(summary.json()) == len(FORM_TYPES)
    assert "schema" not in summary.json()[0]
    assert "name" in summary.json()[0]

    missing = client.get("/api/form-types/retired_form")
    assert missing.status_code == 404

    one = client.get("/api/form-types/daily_care")
    assert one.status_code == 200, one.text
    assert one.headers["cache-control"] == "private, max-age=86400"
    assert one.json()["code"] == "daily_care"
    assert "mood" in one.json()["schema"]["properties"]

    catalog = client.get("/api/permission-catalog")
    assert catalog.headers["cache-control"] == "private, max-age=86400"
    exports = client.get("/api/export-forms")
    assert exports.headers["cache-control"] == "private, max-age=86400"
