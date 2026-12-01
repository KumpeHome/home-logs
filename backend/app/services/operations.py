from __future__ import annotations

import csv
from contextlib import suppress
from datetime import UTC, date, datetime
from io import BytesIO, StringIO
from pathlib import Path

from sqlalchemy import func, select
from sqlalchemy.orm import Session, defer, joinedload

from app.core.errors import DomainError
from app.exports.pdfs import append_pdfs, paragraph_text
from app.forms.catalog import FORM_TYPES, get_form_type
from app.forms.validate import normalize_payload, validate_payload
from app.models import (
    CourseGrade,
    DisciplineRecord,
    Document,
    Household,
    HouseholdMember,
    HouseholdOtcMedication,
    LogAttachment,
    LogEntry,
    Medication,
    PdfPlaceholder,
    PdfTemplate,
    PersonProfile,
    ReportCard,
    SchoolEnrollment,
)
from app.schemas import DisciplineIn, EnrollmentIn, GradeIn, LogAmend, LogCreate
from app.services.dose import administered_dose
from app.services.households import HouseholdService, audit, legal_name
from app.services.inventory import (
    consume_administered_dose,
    needs_refill,
    prescription_fields,
)
from app.services.med_rules import is_administerable
from app.services.otc import (
    OtcService,
    resolve_administered_medication,
    serialize_assignment,
)
from app.services.timezones import (
    iso_utc,
    local_date,
    range_end_utc,
    range_start_utc,
    to_utc_naive,
)
from app.storage.documents import is_pdf, normalize_certificate
from app.storage.files import LocalFileStore
from app.storage.images import IMAGE_EXTENSIONS, normalize_image


def _now() -> datetime:
    return datetime.now(UTC).replace(tzinfo=None)


def _household_tz(db: Session, household_id: str) -> str:
    household = db.get(Household, household_id)
    return household.timezone if household and household.timezone else "America/Chicago"


def _form_type_row(item, *, include_schema: bool) -> dict:
    row = {
        "code": item.code,
        "name": item.name,
        "category": item.category,
        "scope": item.scope,
        "description": item.description,
        "allows_photos": item.allows_photos,
        "allows_certificates": item.allows_certificates,
    }
    if include_schema:
        row["schema"] = item.schema
    return row


class LogService:
    def __init__(self, db: Session, files: LocalFileStore | None = None) -> None:
        self.db = db
        self.households = HouseholdService(db)
        self.files = files or LocalFileStore()

    def list_types(self, *, include_schema: bool = True) -> list[dict]:
        return [
            _form_type_row(item, include_schema=include_schema) for item in FORM_TYPES
        ]

    def type_detail(self, code: str) -> dict:
        try:
            item = get_form_type(code)
        except DomainError as exc:
            raise DomainError(exc.message, 404) from exc
        return _form_type_row(item, include_schema=True)

    def create(
        self, household_id: str, data: LogCreate, actor, recorder: HouseholdMember
    ) -> LogEntry:
        form = get_form_type(data.form_type_code)
        if form.scope == "member" and not data.subject_member_id:
            raise DomainError("This form requires a household member")
        payload = normalize_payload(form.schema, dict(data.payload))
        if data.subject_member_id:
            self.households.get_member(household_id, data.subject_member_id)
        self._validate(
            form.code,
            household_id,
            data.subject_member_id,
            payload,
            occurred_at=data.occurred_at,
        )
        errors = validate_payload(form.schema, payload)
        if errors:
            raise DomainError("; ".join(errors))
        entry = LogEntry(
            household_id=household_id,
            form_type_code=form.code,
            subject_member_id=data.subject_member_id,
            recorded_by_id=recorder.id,
            occurred_at=to_utc_naive(data.occurred_at),
            status="submitted" if data.submit else "draft",
            payload=payload,
        )
        self.db.add(entry)
        self.db.flush()
        consume_administered_dose(
            self.db,
            household_id,
            entry.payload,
            submitted=entry.status == "submitted",
        )
        audit(
            self.db,
            household_id=household_id,
            actor_subject=actor.subject,
            actor_email=actor.email,
            action="create",
            entity_type="log",
            entity_id=entry.id,
            summary=f"Created {form.name} log",
        )
        return entry

    def _validate(
        self,
        code: str,
        household_id: str,
        member_id: str | None,
        payload: dict,
        occurred_at: datetime | None = None,
    ) -> None:
        if code != "medication_administration":
            return
        if not member_id:
            raise DomainError("Medication log requires a member")
        member = self.households.get_member(household_id, member_id)
        on = (
            local_date(occurred_at, _household_tz(self.db, household_id))
            if occurred_at
            else date.today()
        )
        name, dose, route, _psychotropic = resolve_administered_medication(
            self.db,
            household_id,
            member.profile,
            payload.get("medication_id"),
            on=on,
        )
        payload["medication_name"] = name
        quantity = payload.get("quantity_given")
        if quantity not in (None, ""):
            payload["dose_given"] = administered_dose(dose, quantity)
        elif not payload.get("dose_given"):
            payload["dose_given"] = dose
        if not payload.get("route"):
            payload["route"] = route

    def list_logs(
        self,
        household_id: str,
        *,
        form_type_code: str | None = None,
        form_type_codes: tuple[str, ...] | list[str] | None = None,
        member_id: str | None = None,
        status: str | None = None,
        occurred_from: date | datetime | None = None,
        occurred_to: date | datetime | None = None,
        limit: int | None = None,
        summary: bool = False,
        exclude_drafts: bool = False,
    ) -> list[LogEntry]:
        if form_type_codes is not None and len(list(form_type_codes)) == 0:
            return []
        stmt = select(LogEntry).where(LogEntry.household_id == household_id)
        if form_type_codes is not None:
            stmt = stmt.where(LogEntry.form_type_code.in_(list(form_type_codes)))
        elif form_type_code:
            stmt = stmt.where(LogEntry.form_type_code == form_type_code)
        if member_id:
            stmt = stmt.where(LogEntry.subject_member_id == member_id)
        if status:
            stmt = stmt.where(LogEntry.status == status)
        if exclude_drafts:
            stmt = stmt.where(LogEntry.status != "draft")
        tz_name = _household_tz(self.db, household_id)
        start = range_start_utc(occurred_from, tz_name)
        if start is not None:
            stmt = stmt.where(LogEntry.occurred_at >= start)
        end = range_end_utc(occurred_to, tz_name)
        if end is not None:
            stmt = stmt.where(LogEntry.occurred_at < end)
        if summary:
            stmt = stmt.options(defer(LogEntry.payload))
        stmt = stmt.order_by(LogEntry.occurred_at.desc())
        if limit is not None:
            stmt = stmt.limit(limit)
        return list(self.db.scalars(stmt))

    def count_logs(self, household_id: str, *, status: str | None = None) -> int:
        stmt = (
            select(func.count())
            .select_from(LogEntry)
            .where(LogEntry.household_id == household_id)
        )
        if status:
            stmt = stmt.where(LogEntry.status == status)
        return int(self.db.scalar(stmt) or 0)

    def get(self, household_id: str, log_id: str) -> LogEntry:
        entry = self.db.get(LogEntry, log_id)
        if entry is None or entry.household_id != household_id:
            raise DomainError("Log not found", 404)
        return entry

    def update_draft(
        self, household_id: str, log_id: str, data: LogCreate, actor
    ) -> LogEntry:
        entry = self.get(household_id, log_id)
        if entry.status != "draft":
            raise DomainError("Only drafts can be edited")
        form = get_form_type(data.form_type_code or entry.form_type_code)
        payload = normalize_payload(form.schema, dict(data.payload))
        self._validate(
            form.code,
            household_id,
            data.subject_member_id or entry.subject_member_id,
            payload,
            occurred_at=data.occurred_at or entry.occurred_at,
        )
        errors = validate_payload(form.schema, payload)
        if errors:
            raise DomainError("; ".join(errors))
        entry.payload = payload
        entry.form_type_code = form.code
        if data.occurred_at:
            entry.occurred_at = to_utc_naive(data.occurred_at)
        if data.subject_member_id:
            entry.subject_member_id = data.subject_member_id
        audit(
            self.db,
            household_id=household_id,
            actor_subject=actor.subject,
            actor_email=actor.email,
            action="update",
            entity_type="log",
            entity_id=entry.id,
            summary="Updated draft log",
        )
        return entry

    def submit(self, household_id: str, log_id: str, actor) -> LogEntry:
        entry = self.get(household_id, log_id)
        already_submitted = entry.status == "submitted"
        entry.status = "submitted"
        if not already_submitted:
            consume_administered_dose(
                self.db, household_id, entry.payload, submitted=True
            )
        audit(
            self.db,
            household_id=household_id,
            actor_subject=actor.subject,
            actor_email=actor.email,
            action="submit",
            entity_type="log",
            entity_id=entry.id,
            summary="Submitted log",
        )
        return entry

    def amend(
        self, household_id: str, log_id: str, data: LogAmend, actor, recorder
    ) -> LogEntry:
        original = self.get(household_id, log_id)
        if original.status == "draft":
            raise DomainError("Submit the draft before amending")
        form = get_form_type(original.form_type_code)
        payload = normalize_payload(form.schema, dict(data.payload))
        payload["amendment_reason"] = data.reason
        self._validate(
            form.code,
            household_id,
            original.subject_member_id,
            payload,
            occurred_at=data.occurred_at or original.occurred_at,
        )
        errors = validate_payload(form.schema, payload)
        # amendment_reason is extra; allow by validating without it
        payload_for_schema = {
            k: v for k, v in payload.items() if k != "amendment_reason"
        }
        errors = validate_payload(form.schema, payload_for_schema)
        if errors:
            raise DomainError("; ".join(errors))
        original.status = "amended"
        entry = LogEntry(
            household_id=household_id,
            form_type_code=original.form_type_code,
            subject_member_id=original.subject_member_id,
            recorded_by_id=recorder.id,
            occurred_at=(
                to_utc_naive(data.occurred_at)
                if data.occurred_at
                else original.occurred_at
            ),
            status="submitted",
            payload=payload,
            amended_from_id=original.id,
        )
        self.db.add(entry)
        self.db.flush()
        audit(
            self.db,
            household_id=household_id,
            actor_subject=actor.subject,
            actor_email=actor.email,
            action="amend",
            entity_type="log",
            entity_id=entry.id,
            summary=f"Amended log {original.id}",
        )
        return entry

    def attach(
        self,
        household_id: str,
        log_id: str,
        filename: str,
        data: bytes,
    ) -> LogAttachment:
        entry = self.get(household_id, log_id)
        form = get_form_type(entry.form_type_code)
        if form.allows_certificates:
            data, media_type, stored_name = normalize_certificate(filename, data)
        elif form.allows_photos:
            data, media_type = normalize_image(data)
            stored_name = (
                f"{Path(filename).stem or 'photo'}{IMAGE_EXTENSIONS[media_type]}"
            )
        else:
            raise DomainError("This form does not accept photos")
        path = self.files.save(household_id, f"logs/{log_id}", stored_name, data)
        attachment = LogAttachment(
            log_entry_id=entry.id,
            filename=stored_name,
            content_type=media_type,
            storage_path=path,
        )
        self.db.add(attachment)
        self.db.flush()
        return attachment

    def get_attachment(
        self, household_id: str, log_id: str, attachment_id: str
    ) -> LogAttachment:
        entry = self.get(household_id, log_id)
        attachment = self.db.get(LogAttachment, attachment_id)
        if attachment is None or attachment.log_entry_id != entry.id:
            raise DomainError("Photo not found", 404)
        return attachment


class ExportService:
    def __init__(self, db: Session) -> None:
        self.db = db
        self.logs = LogService(db)

    def csv_bytes(self, household_id: str, entries: list[LogEntry]) -> bytes:
        buffer = StringIO()
        writer = csv.writer(buffer)
        writer.writerow(
            [
                "id",
                "form",
                "status",
                "occurred_at",
                "member",
                "payload",
            ]
        )
        for entry in entries:
            member_name = ""
            if entry.subject_member_id:
                member = self.db.get(HouseholdMember, entry.subject_member_id)
                member_name = legal_name(member.profile) if member else ""
            writer.writerow(
                [
                    entry.id,
                    entry.form_type_code,
                    entry.status,
                    entry.occurred_at.isoformat(),
                    member_name,
                    entry.payload,
                ]
            )
        return buffer.getvalue().encode("utf-8")

    def branded_pdf(self, household_name: str, entries: list[LogEntry]) -> bytes:
        from reportlab.lib.pagesizes import letter
        from reportlab.pdfgen import canvas

        buffer = BytesIO()
        pdf = canvas.Canvas(buffer, pagesize=letter)
        width, height = letter
        y = height - 48
        pdf.setFillColorRGB(0.043, 0.239, 0.290)
        pdf.rect(0, height - 36, width, 36, fill=1, stroke=0)
        pdf.setFillColorRGB(0.965, 0.945, 0.910)
        pdf.setFont("Helvetica-Bold", 14)
        pdf.drawString(24, height - 24, f"Home Logs — {household_name}")
        pdf.setFillColorRGB(0.102, 0.122, 0.141)
        pdf.setFont("Helvetica", 10)
        y = height - 60
        if not entries:
            pdf.drawString(24, y, "No log entries in this range.")
        for entry in entries:
            form = get_form_type(entry.form_type_code)
            member_name = ""
            if entry.subject_member_id:
                member = self.db.get(HouseholdMember, entry.subject_member_id)
                member_name = legal_name(member.profile) if member else ""
            stamp = entry.occurred_at.isoformat(sep=" ", timespec="minutes")
            line = f"{stamp}  {form.name}  {member_name}  [{entry.status}]"
            pdf.drawString(24, y, line[:110])
            y -= 14
            for key, value in entry.payload.items():
                text = f"    {key}: {value}"
                pdf.drawString(24, y, text[:110])
                y -= 12
                if y < 48:
                    pdf.showPage()
                    y = height - 48
            y -= 8
            if y < 48:
                pdf.showPage()
                y = height - 48
        pdf.save()
        return buffer.getvalue()

    def entry_pdf(self, entry: LogEntry, *, include_photos: bool) -> bytes:
        from reportlab.lib.pagesizes import letter
        from reportlab.lib.styles import getSampleStyleSheet
        from reportlab.lib.units import inch
        from reportlab.platypus import (
            Image,
            Paragraph,
            SimpleDocTemplate,
            Spacer,
        )

        form = get_form_type(entry.form_type_code)
        member_name = ""
        if entry.subject_member_id:
            member = self.db.get(HouseholdMember, entry.subject_member_id)
            member_name = legal_name(member.profile) if member else ""
        styles = getSampleStyleSheet()
        stamp = entry.occurred_at.isoformat(sep=" ", timespec="minutes")
        story: list = [
            Paragraph(paragraph_text(form.name), styles["Title"]),
            Spacer(1, 8),
            Paragraph(
                " · ".join(
                    [
                        paragraph_text(stamp),
                        paragraph_text(member_name or "Household"),
                        paragraph_text(entry.status),
                    ]
                ),
                styles["Normal"],
            ),
            Spacer(1, 14),
        ]
        for key, value in entry.payload.items():
            if isinstance(value, str) and value.startswith("data:image"):
                continue
            label = str(key).replace("_", " ").title()
            story.append(
                Paragraph(
                    f"<b>{paragraph_text(label)}</b>: {paragraph_text(value)}",
                    styles["Normal"],
                ),
            )
            story.append(Spacer(1, 6))
        extra_pdfs: list[bytes] = []
        if include_photos:
            for attachment in entry.attachments:
                story.append(Spacer(1, 12))
                try:
                    data = self.logs.files.read(attachment.storage_path)
                except FileNotFoundError:
                    story.append(
                        Paragraph(
                            "<i>Photo could not be loaded:</i> "
                            + paragraph_text(attachment.filename),
                            styles["Normal"],
                        )
                    )
                    continue
                story.append(
                    Paragraph(paragraph_text(attachment.filename), styles["Normal"])
                )
                if is_pdf(data):
                    extra_pdfs.append(data)
                    continue
                story.append(
                    Image(
                        BytesIO(data),
                        width=5.5 * inch,
                        height=4 * inch,
                        kind="proportional",
                    )
                )
        buffer = BytesIO()
        doc = SimpleDocTemplate(
            buffer,
            pagesize=letter,
            leftMargin=0.7 * inch,
            rightMargin=0.7 * inch,
            topMargin=0.6 * inch,
            bottomMargin=0.6 * inch,
        )
        doc.build(story)
        built = buffer.getvalue()
        return append_pdfs(built, extra_pdfs) if extra_pdfs else built


class PdfTemplateService:
    def __init__(self, db: Session, files: LocalFileStore | None = None) -> None:
        self.db = db
        self.files = files or LocalFileStore()

    def create(
        self,
        household_id: str,
        name: str,
        form_type_code: str,
        filename: str,
        data: bytes,
        actor,
    ):
        name = name.strip()
        if not name:
            raise DomainError("Template name is required")
        get_form_type(form_type_code)
        if not data.startswith(b"%PDF"):
            raise DomainError("File must be a PDF")
        path = self.files.save(household_id, "templates", filename, data)
        template = PdfTemplate(
            household_id=household_id,
            name=name,
            form_type_code=form_type_code,
            storage_path=path,
        )
        self.db.add(template)
        self.db.flush()
        audit(
            self.db,
            household_id=household_id,
            actor_subject=actor.subject,
            actor_email=actor.email,
            action="create",
            entity_type="pdf_template",
            entity_id=template.id,
            summary=f"Uploaded template {name}",
        )
        return template

    def list(self, household_id: str) -> list[PdfTemplate]:
        stmt = select(PdfTemplate).where(PdfTemplate.household_id == household_id)
        return list(self.db.scalars(stmt))

    def get(self, household_id: str, template_id: str) -> PdfTemplate:
        template = self.db.get(PdfTemplate, template_id)
        if template is None or template.household_id != household_id:
            raise DomainError("Template not found", 404)
        return template

    def replace_placeholders(
        self, household_id: str, template_id: str, placeholders, actor
    ) -> PdfTemplate:
        template = self.get(household_id, template_id)
        template.placeholders.clear()
        self.db.flush()
        for item in placeholders:
            template.placeholders.append(
                PdfPlaceholder(
                    binding=item.binding,
                    page=item.page,
                    x=item.x,
                    y=item.y,
                    width=item.width,
                    height=item.height,
                    font_size=item.font_size,
                    align=item.align,
                )
            )
        audit(
            self.db,
            household_id=household_id,
            actor_subject=actor.subject,
            actor_email=actor.email,
            action="update",
            entity_type="pdf_template",
            entity_id=template.id,
            summary="Updated PDF placeholders",
        )
        return template

    def delete(self, household_id: str, template_id: str, actor) -> None:
        template = self.get(household_id, template_id)
        path = template.storage_path
        name = template.name
        self.db.delete(template)
        audit(
            self.db,
            household_id=household_id,
            actor_subject=actor.subject,
            actor_email=actor.email,
            action="delete",
            entity_type="pdf_template",
            entity_id=template_id,
            summary=f"Deleted template {name}",
        )
        with suppress(OSError):
            Path(path).unlink(missing_ok=True)

    def resolve_value(self, binding: str, entry: LogEntry) -> str:
        member = (
            self.db.get(HouseholdMember, entry.subject_member_id)
            if entry.subject_member_id
            else None
        )
        profile = member.profile if member else None
        if binding.startswith("payload."):
            key = binding.split(".", 1)[1]
            value = entry.payload.get(key, "")
        elif binding == "member.legal_name":
            value = legal_name(profile)
        elif binding == "member.first_name":
            value = profile.first_name if profile else ""
        elif binding == "member.last_name":
            value = profile.last_name if profile else ""
        elif binding == "member.dob":
            value = (
                profile.date_of_birth.isoformat()
                if profile and profile.date_of_birth
                else ""
            )
        elif binding == "log.occurred_at":
            value = entry.occurred_at.isoformat(sep=" ", timespec="minutes")
        elif binding == "log.form_name":
            value = get_form_type(entry.form_type_code).name
        elif binding == "log.status":
            value = entry.status
        elif binding == "medication.name":
            value = entry.payload.get("medication_name", "")
        else:
            value = ""
        if isinstance(value, list):
            return ", ".join(str(item) for item in value)
        return str(value)

    def export_log(self, household_id: str, template_id: str, log_id: str) -> bytes:
        from app.services.pdf_overlay import overlay_pdf

        template = self.get(household_id, template_id)
        entry = self.db.get(LogEntry, log_id)
        if entry is None or entry.household_id != household_id:
            raise DomainError("Log not found", 404)
        values = {
            ph.binding: self.resolve_value(ph.binding, entry)
            for ph in template.placeholders
        }
        source = self.files.read(template.storage_path)
        return overlay_pdf(source, template.placeholders, values)


def serialize_discipline(record: DisciplineRecord) -> dict:
    return {
        "id": record.id,
        "member_id": record.member_id,
        "occurred_at": iso_utc(record.occurred_at),
        "location": record.location,
        "antecedent": record.antecedent,
        "behavior": record.behavior,
        "intervention": record.intervention,
        "consequence": record.consequence,
        "duration_minutes": record.duration_minutes,
        "follow_up": record.follow_up,
        "notified": record.notified,
        "log_entry_id": record.log_entry_id,
    }


class DisciplineService:
    def __init__(self, db: Session) -> None:
        self.db = db
        self.households = HouseholdService(db)
        self.logs = LogService(db)

    def _payload(self, data: DisciplineIn) -> dict:
        payload: dict = {
            "location": data.location or "Home",
            "antecedent": data.antecedent,
            "behavior": data.behavior,
            "intervention": data.intervention,
            "consequence": data.consequence,
            "follow_up": data.follow_up or "",
            "notified": list(data.notified),
        }
        if data.duration_minutes is not None:
            payload["duration_minutes"] = data.duration_minutes
        return payload

    def _apply(self, record: DisciplineRecord, data: DisciplineIn) -> None:
        self.households.get_member(record.household_id, data.member_id)
        record.member_id = data.member_id
        record.occurred_at = to_utc_naive(data.occurred_at)
        record.location = data.location
        record.antecedent = data.antecedent
        record.behavior = data.behavior
        record.intervention = data.intervention
        record.consequence = data.consequence
        record.duration_minutes = data.duration_minutes
        record.follow_up = data.follow_up
        record.notified = list(data.notified)

    def _notified_values(self, value: object) -> list:
        if isinstance(value, list):
            return list(value)
        if isinstance(value, str):
            return [part.strip() for part in value.split(",") if part.strip()]
        return []

    def _record_from_log(self, household_id: str, entry: LogEntry) -> DisciplineRecord:
        payload = entry.payload or {}
        return DisciplineRecord(
            household_id=household_id,
            member_id=entry.subject_member_id,
            occurred_at=entry.occurred_at,
            location=payload.get("location"),
            antecedent=str(payload.get("antecedent") or ""),
            behavior=str(payload.get("behavior") or ""),
            intervention=str(payload.get("intervention") or ""),
            consequence=str(payload.get("consequence") or ""),
            duration_minutes=payload.get("duration_minutes"),
            follow_up=payload.get("follow_up"),
            notified=self._notified_values(payload.get("notified")),
            log_entry_id=entry.id,
        )

    def create(
        self, household_id: str, data: DisciplineIn, actor, recorder
    ) -> DisciplineRecord:
        self.households.get_member(household_id, data.member_id)
        log = self.logs.create(
            household_id,
            LogCreate(
                form_type_code="behavior",
                subject_member_id=data.member_id,
                occurred_at=data.occurred_at,
                payload=self._payload(data),
                submit=True,
            ),
            actor,
            recorder,
        )
        record = DisciplineRecord(
            household_id=household_id,
            member_id=data.member_id,
            occurred_at=to_utc_naive(data.occurred_at),
            location=data.location,
            antecedent=data.antecedent,
            behavior=data.behavior,
            intervention=data.intervention,
            consequence=data.consequence,
            duration_minutes=data.duration_minutes,
            follow_up=data.follow_up,
            notified=data.notified,
            log_entry_id=log.id,
        )
        self.db.add(record)
        self.db.flush()
        return record

    def get(self, household_id: str, record_id: str) -> DisciplineRecord:
        record = self.db.get(DisciplineRecord, record_id)
        if record is None or record.household_id != household_id:
            raise DomainError("Behavior note not found", 404)
        return record

    def update(
        self, household_id: str, record_id: str, data: DisciplineIn, actor, recorder
    ) -> DisciplineRecord:
        record = self.get(household_id, record_id)
        self._apply(record, data)
        if record.log_entry_id:
            entry = self.logs.get(household_id, record.log_entry_id)
            payload = self._payload(data)
            if entry.status == "draft":
                self.logs.update_draft(
                    household_id,
                    entry.id,
                    LogCreate(
                        form_type_code="behavior",
                        subject_member_id=data.member_id,
                        occurred_at=data.occurred_at,
                        payload=payload,
                    ),
                    actor,
                )
            else:
                entry.form_type_code = "behavior"
                amended = self.logs.amend(
                    household_id,
                    entry.id,
                    LogAmend(
                        payload=payload,
                        occurred_at=data.occurred_at,
                        reason="Updated behavior note",
                    ),
                    actor,
                    recorder,
                )
                record.log_entry_id = amended.id
        audit(
            self.db,
            household_id=household_id,
            actor_subject=actor.subject,
            actor_email=actor.email,
            action="update",
            entity_type="discipline",
            entity_id=record.id,
            summary="Updated behavior note",
        )
        return record

    def list(
        self, household_id: str, member_id: str | None = None
    ) -> list[DisciplineRecord]:
        stmt = select(DisciplineRecord).where(
            DisciplineRecord.household_id == household_id
        )
        if member_id:
            stmt = stmt.where(DisciplineRecord.member_id == member_id)
        stmt = stmt.order_by(DisciplineRecord.occurred_at.desc())
        return list(self.db.scalars(stmt))

    def attach_from_log(
        self, household_id: str, entry: LogEntry
    ) -> DisciplineRecord | None:
        if entry.form_type_code != "behavior" or not entry.subject_member_id:
            return None
        existing = self.db.scalar(
            select(DisciplineRecord).where(DisciplineRecord.log_entry_id == entry.id)
        )
        if existing:
            return existing
        record = self._record_from_log(household_id, entry)
        self.db.add(record)
        self.db.flush()
        return record


class EducationService:
    def __init__(self, db: Session, files: LocalFileStore | None = None) -> None:
        self.db = db
        self.households = HouseholdService(db)
        self.files = files or LocalFileStore()

    def add_enrollment(
        self, household_id: str, data: EnrollmentIn, actor
    ) -> SchoolEnrollment:
        self.households.get_member(household_id, data.member_id)
        enrollment = SchoolEnrollment(household_id=household_id, **data.model_dump())
        self.db.add(enrollment)
        self.db.flush()
        audit(
            self.db,
            household_id=household_id,
            actor_subject=actor.subject,
            actor_email=actor.email,
            action="create",
            entity_type="enrollment",
            entity_id=enrollment.id,
            summary=f"Enrolled at {data.school_name}",
        )
        return enrollment

    def list_enrollments(self, household_id: str, member_id: str | None = None):
        stmt = select(SchoolEnrollment).where(
            SchoolEnrollment.household_id == household_id
        )
        if member_id:
            stmt = stmt.where(SchoolEnrollment.member_id == member_id)
        return list(self.db.scalars(stmt))

    def add_grade(
        self, household_id: str, enrollment_id: str, data: GradeIn, actor
    ) -> CourseGrade:
        enrollment = self.db.get(SchoolEnrollment, enrollment_id)
        if enrollment is None or enrollment.household_id != household_id:
            raise DomainError("Enrollment not found", 404)
        grade = CourseGrade(enrollment_id=enrollment.id, **data.model_dump())
        self.db.add(grade)
        self.db.flush()
        audit(
            self.db,
            household_id=household_id,
            actor_subject=actor.subject,
            actor_email=actor.email,
            action="create",
            entity_type="grade",
            entity_id=grade.id,
            summary=f"{data.course} {data.term}",
        )
        return grade

    def add_report_card(
        self,
        household_id: str,
        enrollment_id: str,
        term: str,
        filename: str,
        data: bytes,
        actor,
        issued_on=None,
        notes=None,
    ) -> ReportCard:
        enrollment = self.db.get(SchoolEnrollment, enrollment_id)
        if enrollment is None or enrollment.household_id != household_id:
            raise DomainError("Enrollment not found", 404)
        path = self.files.save(
            household_id, f"report-cards/{enrollment_id}", filename, data
        )
        card = ReportCard(
            enrollment_id=enrollment.id,
            term=term,
            issued_on=issued_on,
            storage_path=path,
            filename=filename,
            notes=notes,
        )
        self.db.add(card)
        self.db.flush()
        audit(
            self.db,
            household_id=household_id,
            actor_subject=actor.subject,
            actor_email=actor.email,
            action="create",
            entity_type="report_card",
            entity_id=card.id,
            summary=f"Report card {term}",
        )
        return card

    def get_report_card(
        self, household_id: str, enrollment_id: str, card_id: str
    ) -> ReportCard:
        enrollment = self.db.get(SchoolEnrollment, enrollment_id)
        if enrollment is None or enrollment.household_id != household_id:
            raise DomainError("Enrollment not found", 404)
        card = self.db.get(ReportCard, card_id)
        if card is None or card.enrollment_id != enrollment.id:
            raise DomainError("Report card not found", 404)
        return card


class DocumentService:
    def __init__(self, db: Session, files: LocalFileStore | None = None) -> None:
        self.db = db
        self.files = files or LocalFileStore()

    def create(
        self,
        household_id: str,
        *,
        member_id: str | None,
        category: str,
        title: str,
        filename: str,
        content_type: str,
        data: bytes,
        notes: str | None,
        actor,
    ) -> Document:
        path = self.files.save(household_id, f"documents/{category}", filename, data)
        doc = Document(
            household_id=household_id,
            member_id=member_id,
            category=category,
            title=title,
            filename=filename,
            content_type=content_type,
            storage_path=path,
            notes=notes,
        )
        self.db.add(doc)
        self.db.flush()
        audit(
            self.db,
            household_id=household_id,
            actor_subject=actor.subject,
            actor_email=actor.email,
            action="create",
            entity_type="document",
            entity_id=doc.id,
            summary=title,
        )
        return doc

    def get(self, household_id: str, document_id: str) -> Document:
        doc = self.db.get(Document, document_id)
        if doc is None or doc.household_id != household_id:
            raise DomainError("Document not found", 404)
        return doc

    def list(self, household_id: str, member_id: str | None = None) -> list[Document]:
        stmt = select(Document).where(Document.household_id == household_id)
        if member_id:
            stmt = stmt.where(Document.member_id == member_id)
        stmt = stmt.order_by(Document.created_at.desc())
        return list(self.db.scalars(stmt))


class DashboardService:
    def __init__(self, db: Session) -> None:
        self.db = db
        self.households = HouseholdService(db)
        self.logs = LogService(db)

    def snapshot(self, household_id: str) -> dict:
        members = self.households.list_members(
            household_id, include_inactive=True, include_medications=True
        )
        active = [m for m in members if m.status == "active"]
        inactive = [m for m in members if m.status != "active"]
        drafts = self.logs.count_logs(household_id, status="draft")
        recent = self.logs.list_logs(household_id, limit=10, summary=True)
        tz_name = _household_tz(self.db, household_id)
        today = local_date(datetime.now(UTC), tz_name)
        given_today = {
            (entry.subject_member_id, (entry.payload or {}).get("medication_id"))
            for entry in self.logs.list_logs(
                household_id,
                form_type_code="medication_administration",
                occurred_from=today,
                occurred_to=today,
                exclude_drafts=True,
            )
            if entry.subject_member_id and (entry.payload or {}).get("medication_id")
        }
        meds_due = []
        now = datetime.now().strftime("%H:%M")
        for member in active:
            profile = member.profile
            if not profile:
                continue
            for med in profile.medications:
                if med.is_prn or not is_administerable(
                    active=med.active,
                    start_date=med.start_date,
                    end_date=med.end_date,
                    on=date.today(),
                ):
                    continue
                if (member.id, med.id) in given_today:
                    continue
                for when in med.schedule_times or []:
                    meds_due.append(
                        {
                            "member_id": member.id,
                            "member_name": legal_name(profile),
                            "medication_id": med.id,
                            "medication_name": med.name,
                            "dose": med.dose,
                            "scheduled_time": when,
                            "is_overdue": when <= now,
                        }
                    )
        visits = self.logs.list_logs(
            household_id,
            form_type_codes=(
                "case_worker_visit",
                "court_hearing",
                "family_visit",
            ),
            limit=8,
            summary=True,
        )
        return {
            "active_members": len(active),
            "inactive_members": len(inactive),
            "drafts": drafts,
            "meds_due": meds_due,
            "refills_needed": _refills_needed(self.db, household_id, active),
            "recent_logs": serialize_logs(recent, self.db, summary=True),
            "upcoming": serialize_logs(visits, self.db, summary=True),
            "members": [serialize_member(m) for m in active],
        }


def _refills_needed(
    db: Session, household_id: str, active: list[HouseholdMember]
) -> list[dict]:
    rows: list[dict] = []
    for member in active:
        profile = member.profile
        if not profile:
            continue
        for med in profile.medications:
            if med.active and needs_refill(
                quantity_on_hand=med.quantity_on_hand,
                refill_reminder_level=med.refill_reminder_level,
            ):
                rows.append(
                    _refill_alert(
                        member_id=member.id,
                        member_name=legal_name(profile),
                        item=med,
                        is_otc=False,
                    )
                )
    for otc in OtcService(db).list_catalog(household_id):
        if otc.active and needs_refill(
            quantity_on_hand=otc.quantity_on_hand,
            refill_reminder_level=otc.refill_reminder_level,
        ):
            rows.append(
                _refill_alert(
                    member_id=None,
                    member_name="Household",
                    item=otc,
                    is_otc=True,
                )
            )
    return rows


def _refill_alert(
    *,
    member_id: str | None,
    member_name: str,
    item: Medication | HouseholdOtcMedication,
    is_otc: bool,
) -> dict:
    return {
        "member_id": member_id,
        "member_name": member_name,
        "medication_id": item.id,
        "medication_name": item.name,
        "quantity_on_hand": item.quantity_on_hand,
        "refill_reminder_level": item.refill_reminder_level,
        "refills_remaining": getattr(item, "refills_remaining", None),
        "pharmacy": getattr(item, "pharmacy", None),
        "is_otc": is_otc,
    }


def serialize_medication(item: Medication) -> dict:
    return {
        "id": item.id,
        "name": item.name,
        "dose": item.dose,
        "route": item.route,
        "frequency": item.frequency,
        "schedule_times": item.schedule_times or [],
        "instructions": item.instructions,
        "is_prn": item.is_prn,
        "is_psychotropic": item.is_psychotropic,
        "prescriber": item.prescriber,
        "diagnosis": item.diagnosis,
        "start_date": item.start_date.isoformat() if item.start_date else None,
        "end_date": item.end_date.isoformat() if item.end_date else None,
        "hold_reason": item.hold_reason,
        "active": item.active,
        "flags": list(item.flags or []),
        **prescription_fields(item),
    }


def serialize_member(member: HouseholdMember) -> dict:
    profile = member.profile
    return {
        "id": member.id,
        "household_id": member.household_id,
        "household_role": member.household_role,
        "status": member.status,
        "activated_on": (
            member.activated_on.isoformat() if member.activated_on else None
        ),
        "deactivated_on": (
            member.deactivated_on.isoformat() if member.deactivated_on else None
        ),
        "inactive_reason": member.inactive_reason,
        "login_status": member.login_status,
        "email": member.email,
        "auth_subject": member.auth_subject,
        "idp_role": member.idp_role,
        "invited_at": member.invited_at.isoformat() if member.invited_at else None,
        "first_login_at": (
            member.first_login_at.isoformat() if member.first_login_at else None
        ),
        "legal_name": legal_name(profile),
        "first_name": profile.first_name if profile else None,
        "last_name": profile.last_name if profile else None,
        "preferred_name": profile.preferred_name if profile else None,
        "has_photo": bool(profile and profile.photo_path),
        "date_of_birth": (
            profile.date_of_birth.isoformat()
            if profile and profile.date_of_birth
            else None
        ),
    }


def serialize_profile(profile: PersonProfile, sections: set[str] | None = None) -> dict:
    def dump(items, fields):
        rows = []
        for item in items:
            rows.append({"id": item.id, **{f: getattr(item, f) for f in fields}})
        return rows

    data = {
        "id": profile.id,
        "member_id": profile.member_id,
        "first_name": profile.first_name,
        "middle_name": profile.middle_name,
        "last_name": profile.last_name,
        "preferred_name": profile.preferred_name,
        "date_of_birth": (
            profile.date_of_birth.isoformat() if profile.date_of_birth else None
        ),
        "sex": profile.sex,
        "gender": profile.gender,
        "pronouns": profile.pronouns,
        "has_photo": bool(profile.photo_path),
        "medicaid_id": profile.medicaid_id,
        "insurance_provider": profile.insurance_provider,
        "insurance_policy": profile.insurance_policy,
        "insurance_group": profile.insurance_group,
        "placement_start": (
            profile.placement_start.isoformat() if profile.placement_start else None
        ),
        "placement_end": (
            profile.placement_end.isoformat() if profile.placement_end else None
        ),
        "school_name": profile.school_name,
        "school_grade": profile.school_grade,
        "teacher": profile.teacher,
        "counselor": profile.counselor,
        "clothing_shirt": profile.clothing_shirt,
        "clothing_pants": profile.clothing_pants,
        "clothing_shoes": profile.clothing_shoes,
        "notes": profile.notes,
    }
    wants_all = sections is None

    def wants(name: str) -> bool:
        return wants_all or name in sections

    if wants("health"):
        data["allergies"] = dump(
            profile.allergies, ["allergen", "severity", "reaction", "verified_on"]
        )
        data["medications"] = [
            serialize_medication(item) for item in profile.medications
        ]
        data["diagnoses"] = dump(
            profile.diagnoses, ["name", "code", "onset", "status", "notes"]
        )
        data["disabilities"] = dump(
            profile.disabilities, ["name", "accommodations", "notes"]
        )
        data["otc_medications"] = [
            serialize_assignment(item) for item in profile.otc_assignments
        ]
    if wants("team"):
        data["clinicians"] = dump(
            profile.clinicians, ["role", "name", "clinic", "phone", "fax", "address"]
        )
        data["professional_contacts"] = dump(
            profile.professional_contacts,
            ["role", "name", "agency", "phone", "email", "visit_cadence"],
        )
        data["emergency_contacts"] = dump(
            profile.emergency_contacts,
            ["name", "relationship", "phone", "email", "address", "is_primary"],
        )
    return data


def serialize_logs(
    entries: list[LogEntry], db: Session, *, summary: bool = False
) -> list[dict]:
    names = _subject_names(db, entries)
    return [serialize_log(entry, db, summary=summary, names=names) for entry in entries]


def _subject_names(db: Session, entries: list[LogEntry]) -> dict[str, str]:
    member_ids = {
        entry.subject_member_id for entry in entries if entry.subject_member_id
    }
    if not member_ids:
        return {}
    rows = db.scalars(
        select(HouseholdMember)
        .options(joinedload(HouseholdMember.profile))
        .where(HouseholdMember.id.in_(member_ids))
    ).unique()
    return {row.id: legal_name(row.profile) for row in rows}


def serialize_log(
    entry: LogEntry,
    db: Session,
    *,
    summary: bool = False,
    names: dict[str, str] | None = None,
) -> dict:
    member_name = None
    if entry.subject_member_id:
        if names is not None:
            member_name = names.get(entry.subject_member_id)
        else:
            member = db.get(HouseholdMember, entry.subject_member_id)
            member_name = legal_name(member.profile) if member else None
    row = {
        "id": entry.id,
        "household_id": entry.household_id,
        "form_type_code": entry.form_type_code,
        "form_name": get_form_type(entry.form_type_code).name,
        "subject_member_id": entry.subject_member_id,
        "subject_name": member_name,
        "recorded_by_id": entry.recorded_by_id,
        "occurred_at": iso_utc(entry.occurred_at),
        "status": entry.status,
        "amended_from_id": entry.amended_from_id,
    }
    if summary:
        return row
    row["payload"] = entry.payload
    row["attachments"] = [
        {"id": item.id, "filename": item.filename, "content_type": item.content_type}
        for item in entry.attachments
    ]
    return row
