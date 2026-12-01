import { DatePipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { Component, inject, signal, viewChild } from '@angular/core';
import { forkJoin, of } from 'rxjs';
import { FormRenderer } from '../../shared/form-renderer';
import { ApiService } from '../../core/api.service';
import { AuthService } from '../../core/auth.service';
import { InitialsPad } from '../../shared/initials-pad';
import {
  administerableChoices,
  flagLabel,
  stockLabel,
  type AdministerableMed,
} from '../../shared/medication';
import { FormAction, formErrorMessage } from '../../shared/form-action';
import { FormStatus } from '../../shared/form-status';
import { PHOTO_ACCEPT, preparePhoto } from '../../shared/prepare-photo';
import { DocumentInput } from '../../shared/document-input';

@Component({
  selector: 'hl-logs',
  imports: [
    DatePipe,
    FormsModule,
    FormRenderer,
    FormStatus,
    InitialsPad,
    RouterLink,
    DocumentInput,
  ],
  template: `
    <header class="page-head">
      <div>
        <p class="eyebrow">Care</p>
        <h1>Add a record</h1>
        <p class="lede">A few calm notes now make the rest of the day easier to look back on.</p>
      </div>
    </header>
    <div class="hl-card">
      <form class="hl-form" (ngSubmit)="start()">
        <label
          >What happened
          <select [(ngModel)]="formCode" name="form" [disabled]="formAction.busy()">
            @for (form of forms(); track form.code) {
              <option [value]="form.code">{{ form.name }}</option>
            }
          </select>
        </label>
        <label
          >Who is this for
          <select [(ngModel)]="memberId" name="member" [disabled]="formAction.busy()">
            <option value="">Whole household</option>
            @for (member of members(); track member.id) {
              <option [value]="member.id">{{ member.legal_name }}</option>
            }
          </select>
        </label>
        <button
          class="hl-btn"
          type="submit"
          data-test="log-continue"
          [disabled]="formAction.busy()"
        >
          Continue
        </button>
      </form>
    </div>
    @if (selected(); as form) {
      <section class="hl-card">
        <h2>{{ form.name }}</h2>
        <p class="muted">{{ form.description }}</p>
        @if (form.code === 'medication_administration') {
          <form class="hl-form" (ngSubmit)="saveMar()">
            <label
              >Medication
              <select [(ngModel)]="mar.medication_id" name="med" [disabled]="formAction.busy()">
                <option value="">Select a medication</option>
                @for (med of meds(); track med.id) {
                  <option [value]="med.id">
                    {{ med.name }} {{ med.dose }}
                    @if (med.is_otc) {
                      (OTC)
                    }
                    @if (stockText(med); as stock) {
                      — {{ stock }}
                    }
                  </option>
                }
              </select>
            </label>
            @for (med of meds(); track med.id) {
              @if (med.id === mar.medication_id) {
                <div class="flag-row" data-test="med-flags">
                  @for (code of med.flags ?? []; track code) {
                    <span class="hl-pill pending">{{ flagName(code) }}</span>
                  }
                </div>
              }
            }
            <label
              >Date and time
              <input
                type="datetime-local"
                [(ngModel)]="mar.occurred_at"
                name="when"
                data-test="mar-occurred"
              />
            </label>
            <label
              >Outcome
              <select [(ngModel)]="mar.outcome" name="out">
                <option>given</option>
                <option>refused</option>
                <option>missed</option>
                <option>held</option>
              </select>
            </label>
            <label
              >Number given
              <input
                type="number"
                min="1"
                step="1"
                [(ngModel)]="mar.quantity_given"
                name="qty"
                data-test="quantity-given"
              />
            </label>
            <div class="field">
              <span>Your initials</span>
              <hl-initials-pad [(value)]="mar.fp_initials" testId="fp-initials" />
            </div>
            <div class="field">
              <span>Child initials (optional)</span>
              <hl-initials-pad [(value)]="mar.fc_initials" testId="fc-initials" />
            </div>
            <label>Notes <textarea [(ngModel)]="mar.notes" name="notes"></textarea></label>
            <hl-form-status
              [busy]="formAction.busy()"
              [success]="formAction.success()"
              [error]="formAction.error()"
            />
            <button class="hl-btn" data-test="save-mar" [disabled]="formAction.busy()">
              {{ formAction.busy() ? 'Saving…' : 'Record administration' }}
            </button>
          </form>
        } @else {
          @if (form.allows_photos) {
            <label
              >Photos
              <input
                type="file"
                [accept]="photoAccept"
                multiple
                data-test="log-photos"
                [disabled]="formAction.busy()"
                (change)="onPhotos($event)"
              />
            </label>
            <p class="muted">
              JPEG, PNG, GIF, WebP, or HEIC. HEIC photos from iPhone are converted automatically.
              Photos stay with this record. They are not included on official reports.
            </p>
          }
          @if (form.allows_certificates) {
            <div class="field" data-test="log-certificate">
              <span>Certificate</span>
              <hl-document-input
                hint="Upload a PDF or scan the paper certificate with the camera."
                (fileChange)="onCertificate($event)"
              />
            </div>
          }
          <hl-form-status
            [busy]="formAction.busy()"
            [success]="formAction.success()"
            [error]="formAction.error()"
          />
          <hl-form-renderer
            [schema]="form.schema"
            [members]="members()"
            [busy]="formAction.busy()"
            (saved)="save($event)"
          />
        }
      </section>
    }
    <section class="hl-card">
      <div class="head">
        <h2>Recent history</h2>
        <a class="hl-btn secondary" routerLink="/forms">View submitted</a>
        <a class="hl-btn secondary" [href]="exportUrl('pdf')">Export PDF</a>
        <a class="hl-btn secondary" [href]="exportUrl('csv')">Export CSV</a>
      </div>
      @if (logs().length) {
        <div class="table-wrap">
          <table>
            <tr>
              <th>When</th>
              <th>Form</th>
              <th>Who</th>
              <th>Status</th>
              <th></th>
            </tr>
            @for (log of logs(); track log.id) {
              <tr>
                <td>{{ log.occurred_at | date: 'short' : timezone() }}</td>
                <td>{{ log.form_name }}</td>
                <td>{{ log.subject_name || 'Household' }}</td>
                <td>
                  <span class="hl-pill pending">{{ log.status }}</span>
                </td>
                <td><a class="hl-btn secondary" [routerLink]="['/forms', log.id]">View</a></td>
              </tr>
            }
          </table>
        </div>
      } @else {
        <div class="empty">
          <strong>No records yet</strong>
          <span>When you save a form, it will show up here.</span>
        </div>
      }
    </section>
  `,
})
export class LogsPage {
  private readonly api = inject(ApiService);
  private readonly auth = inject(AuthService);
  private readonly formRenderer = viewChild(FormRenderer);
  readonly forms = signal<any[]>([]);
  readonly members = signal<any[]>([]);
  readonly logs = signal<any[]>([]);
  readonly meds = signal<any[]>([]);
  readonly selected = signal<any>(null);
  readonly formAction = new FormAction();
  formCode = 'daily_care';
  memberId = '';
  mar: any = this.emptyMar();
  photos: File[] = [];
  certificate: File | null = null;
  readonly photoAccept = PHOTO_ACCEPT;

  constructor() {
    this.api.get<any[]>('/form-types?summary=true').subscribe((rows) => {
      const allowed = rows.filter((row) => this.auth.can(`form.${row.code}`, 'add'));
      this.forms.set(allowed);
      this.formCode = allowed[0]?.code ?? 'daily_care';
    });
    this.loadMembers();
    this.refresh();
  }

  loadMembers(): void {
    const householdId = this.api.hid();
    if (!householdId) {
      return;
    }
    this.api
      .get<any[]>(`/households/${householdId}/members`)
      .subscribe((rows) => this.members.set(rows));
  }

  start(): void {
    if (this.formAction.busy()) {
      return;
    }
    this.formAction.clear();
    this.photos = [];
    this.certificate = null;
    this.loadMembers();
    const form = this.forms().find((item) => item.code === this.formCode);
    if (!form) {
      this.selected.set(null);
      return;
    }
    if (form.schema) {
      this.openForm(form);
      return;
    }
    const requested = form.code;
    this.api.get<any>(`/form-types/${requested}`).subscribe((full) => {
      this.forms.update((rows) =>
        rows.map((row) => (row.code === full.code ? { ...row, ...full } : row)),
      );
      if (full.code !== this.formCode) {
        return;
      }
      this.openForm(full);
    });
  }

  private openForm(form: any): void {
    this.selected.set(form);
    if (form?.code !== 'medication_administration') {
      return;
    }
    this.mar = this.emptyMar();
    this.meds.set([]);
    if (!this.memberId) {
      return;
    }
    const householdId = this.api.hid();
    forkJoin({
      profile: this.api.get<{
        medications?: AdministerableMed[];
        otc_medications?: AdministerableMed[];
      }>(`/households/${householdId}/members/${this.memberId}/profile?sections=health`),
      catalog: this.api.get<AdministerableMed[]>(`/households/${householdId}/otc-medications`),
    }).subscribe(({ profile, catalog }) => {
      const rows = administerableChoices(profile, catalog);
      this.meds.set(rows);
      this.mar.medication_id = rows[0]?.id ?? '';
    });
  }

  async onPhotos(event: Event): Promise<void> {
    if (this.formAction.busy()) {
      return;
    }
    const input = event.target as HTMLInputElement;
    this.formAction.clear();
    try {
      this.photos = await Promise.all(
        Array.from(input.files ?? []).map((file) => preparePhoto(file)),
      );
    } catch (err) {
      this.photos = [];
      input.value = '';
      this.formAction.fail(err instanceof Error ? err.message : 'Could not read that photo.');
    }
  }

  onCertificate(file: File | null): void {
    this.certificate = file;
  }

  save(payload: Record<string, unknown>, occurredAt?: string): void {
    if (this.formAction.busy()) {
      return;
    }
    this.formAction.begin();
    if (this.selected()?.scope === 'member' && !this.memberId) {
      this.formAction.fail('Select a household member before saving this form.');
      return;
    }
    this.api
      .post<{ id: string }>(`/households/${this.api.hid()}/logs`, {
        form_type_code: this.formCode,
        subject_member_id: this.memberId || null,
        occurred_at: occurredAt ? new Date(occurredAt).toISOString() : new Date().toISOString(),
        submit: true,
        payload,
      })
      .subscribe({
        next: (entry) => this.afterSave(entry.id),
        error: (err: { error?: { detail?: unknown } }) => {
          this.formAction.fail(formErrorMessage(err, 'Could not save this form.'));
        },
      });
  }

  private afterSave(logId: string): void {
    const files = [...this.photos];
    if (this.certificate) {
      files.push(this.certificate);
    }
    const uploads = files.map((file) => {
      const form = new FormData();
      form.append('file', file, file.name);
      return this.api.upload(`/households/${this.api.hid()}/logs/${logId}/attachments`, form);
    });
    const requests = uploads.length ? forkJoin(uploads) : of<unknown>(null);
    requests.subscribe({
      next: () => {
        this.photos = [];
        this.certificate = null;
        this.resetSavedForm();
        this.formAction.succeed('Record saved.');
        this.refresh();
      },
      error: (err: { error?: { detail?: unknown } }) => {
        const detail = err.error?.detail;
        this.formAction.fail(
          typeof detail === 'string' && detail.trim()
            ? `Saved the record, but ${detail}`
            : this.certificate
              ? 'Saved the record, but the certificate could not be uploaded.'
              : 'Saved the record, but photos could not be uploaded.',
        );
      },
    });
  }

  private resetSavedForm(): void {
    this.formRenderer()?.reset();
    if (this.selected()?.code === 'medication_administration') {
      const fp = String(this.mar.fp_initials || '');
      const fc = String(this.mar.fc_initials || '');
      this.mar = this.emptyMar();
      this.mar.medication_id = this.meds()[0]?.id ?? '';
      this.mar.fp_initials = fp;
      this.mar.fc_initials = fc;
    }
  }

  saveMar(): void {
    if (this.formAction.busy()) {
      return;
    }
    const med = this.meds().find((item) => item.id === this.mar.medication_id);
    const { occurred_at: occurredAt, ...fields } = this.mar;
    this.save(
      {
        ...fields,
        medication_name: med?.name ?? '',
        quantity_given: Number(this.mar.quantity_given) || 1,
        dose_given: med?.dose ?? '',
      },
      occurredAt,
    );
  }

  private emptyMar(): Record<string, unknown> {
    return {
      medication_id: '',
      outcome: 'given',
      quantity_given: 1,
      fp_initials: '',
      fc_initials: '',
      notes: '',
      occurred_at: this.nowLocal(),
    };
  }

  private nowLocal(): string {
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}`;
  }

  refresh(): void {
    this.api
      .get<any[]>(`/households/${this.api.hid()}/logs?summary=true&limit=25`)
      .subscribe((rows) => this.logs.set(rows));
  }

  exportUrl(format: string): string {
    return `/api/households/${this.api.hid()}/logs-export?format=${format}`;
  }

  flagName(code: string): string {
    return flagLabel(code);
  }

  stockText(med: AdministerableMed): string | null {
    return stockLabel(med);
  }

  timezone(): string {
    return this.api.timezone();
  }

  saveError(): string | null {
    return this.formAction.error();
  }
}
