import { Component, inject, signal } from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { FormsModule } from '@angular/forms';
import { DatePipe } from '@angular/common';
import { catchError, forkJoin, Observable, of } from 'rxjs';
import { ApiService } from '../../core/api.service';
import { AuthService } from '../../core/auth.service';
import { MemberPhoto } from '../../shared/member-photo';
import { composeDose, DOSE_UNITS, parseDose } from '../../shared/dose';
import {
  flagLabel,
  isAdministerable,
  MEDICATION_FLAGS,
  needsRefill,
  optionalQuantity,
  stockLabel,
} from '../../shared/medication';
import { PHOTO_ACCEPT, preparePhoto } from '../../shared/prepare-photo';
import { FormStatus } from '../../shared/form-status';
import { FormAction } from '../../shared/form-action';
import { BelongingInventory } from './belonging-inventory';

type Tab = 'overview' | 'health' | 'school' | 'team' | 'records' | 'permissions';
type PermResource = { code: string; name: string; group: string; actions: string[] };

@Component({
  selector: 'hl-profile',
  imports: [FormsModule, MemberPhoto, RouterLink, DatePipe, BelongingInventory, FormStatus],
  templateUrl: './profile.html',
  styleUrl: './profile.scss',
})
export class ProfilePage {
  readonly api = inject(ApiService);
  readonly auth = inject(AuthService);
  private readonly route = inject(ActivatedRoute);
  readonly catalog = signal<PermResource[]>([]);
  readonly permSet = signal(new Set<string>());
  readonly member = signal<any>(null);
  readonly profile = signal<any>(null);
  readonly logs = signal<any[]>([]);
  readonly enrollments = signal<any[]>([]);
  readonly documents = signal<any[]>([]);
  readonly discipline = signal<any[]>([]);
  readonly tab = signal<Tab>('overview');
  readonly editing = signal(false);
  readonly adding = signal<string | null>(null);
  readonly otcCatalog = signal<any[]>([]);
  readonly medFilter = signal<'active' | 'inactive' | 'all'>('active');
  readonly editingMedId = signal<string | null>(null);
  readonly medAction = new FormAction();
  readonly photoError = signal<string | null>(null);
  readonly photoAccept = PHOTO_ACCEPT;
  readonly medFlags = MEDICATION_FLAGS;
  readonly doseUnits = DOSE_UNITS;
  draft: any = {};
  otcId = '';
  medTimes = '08:00';
  med: any = this.emptyMed();
  allergy: any = this.emptyAllergy();
  diagnosis: any = this.emptyDiagnosis();
  disability: any = this.emptyDisability();
  clinician: any = this.emptyClinician();
  pro: any = this.emptyPro();
  emergency: any = this.emptyEmergency();

  constructor() {
    this.reload(this.route.snapshot.paramMap.get('id')!);
  }

  memberId(): string {
    return this.route.snapshot.paramMap.get('id')!;
  }

  timezone(): string {
    return this.api.timezone();
  }

  displayName(): string {
    const member = this.member();
    const profile = this.profile();
    return member?.legal_name || `${profile?.first_name ?? ''} ${profile?.last_name ?? ''}`.trim();
  }

  show(value: unknown): string {
    if (value === null || value === undefined || value === '') {
      return '—';
    }
    if (typeof value === 'boolean') {
      return value ? 'Yes' : 'No';
    }
    return String(value);
  }

  startEdit(): void {
    this.draft = {
      ...this.profile(),
      household_role: this.member()?.household_role,
      email: this.member()?.email ?? '',
    };
    this.editing.set(true);
  }

  cancelEdit(): void {
    this.editing.set(false);
  }

  toggleAdd(section: string): void {
    if (section === 'medications') {
      this.editingMedId.set(null);
      this.med = this.emptyMed();
      this.medTimes = '08:00';
    }
    this.adding.update((current) => (current === section ? null : section));
  }

  reload(id: string = this.memberId()): void {
    this.refresh(id, true);
  }

  openTab(next: Tab): void {
    this.tab.set(next);
    this.ensureTab(next);
  }

  private readonly loaded = new Set<string>();
  private readonly pending = new Set<string>();
  private viewGeneration = 0;

  private refresh(id: string, resetUi = false): void {
    this.viewGeneration += 1;
    const generation = this.viewGeneration;
    this.loaded.clear();
    this.pending.clear();
    const hid = this.api.hid();
    forkJoin({
      member: this.api.get<any>(`/households/${hid}/members/${id}`),
      profile: this.api.get<any>(`/households/${hid}/members/${id}/profile?sections=identity`),
    }).subscribe((bundle) => {
      if (generation !== this.viewGeneration) {
        return;
      }
      this.member.set(bundle.member);
      this.profile.update((current) => ({ ...(current ?? {}), ...bundle.profile }));
      this.otcId = '';
      if (resetUi) {
        this.editing.set(false);
        this.adding.set(null);
        this.editingMedId.set(null);
      }
      this.ensureTab(this.tab(), id);
    });
  }

  private ensureTab(next: Tab, id = this.memberId()): void {
    if (next === 'health') {
      this.loadProfileSection(id, 'health');
      this.loadOnce(
        `otc:${id}`,
        () => this.api.get<any[]>(`/households/${this.api.hid()}/otc-medications`),
        (rows) => this.otcCatalog.set(rows),
      );
    }
    if (next === 'team') {
      this.loadProfileSection(id, 'team');
    }
    if (next === 'school') {
      this.loadOnce(
        `school:${id}`,
        () =>
          this.api
            .get<any[]>(`/households/${this.api.hid()}/enrollments?member_id=${id}`)
            .pipe(catchError(() => of([]))),
        (rows) => this.enrollments.set(rows),
      );
    }
    if (next === 'records') {
      this.loadOnce(
        `records:${id}`,
        () => this.loadRecords(id),
        (bundle) => {
          this.logs.set(bundle.logs as any[]);
          this.documents.set(bundle.documents as any[]);
          this.discipline.set(bundle.discipline as any[]);
        },
      );
    }
    if (next === 'permissions') {
      this.loadPermissions(id);
    }
  }

  private loadOnce<T>(key: string, load: () => Observable<T>, apply: (value: T) => void): void {
    if (this.loaded.has(key) || this.pending.has(key)) {
      return;
    }
    const generation = this.viewGeneration;
    this.pending.add(key);
    load().subscribe({
      next: (value) => {
        if (generation !== this.viewGeneration) {
          return;
        }
        this.pending.delete(key);
        this.loaded.add(key);
        apply(value);
      },
      error: () => {
        if (generation !== this.viewGeneration) {
          return;
        }
        this.pending.delete(key);
      },
    });
  }

  private loadProfileSection(id: string, section: 'health' | 'team'): void {
    this.loadOnce(
      `profile:${section}:${id}`,
      () =>
        this.api.get<any>(
          `/households/${this.api.hid()}/members/${id}/profile?sections=${section}`,
        ),
      (profile) => {
        this.profile.update((current) => ({ ...(current ?? {}), ...profile }));
      },
    );
  }

  private loadRecords(id: string) {
    const hid = this.api.hid();
    const empty = catchError(() => of([] as any[]));
    return forkJoin({
      logs: this.api.get<any[]>(`/households/${hid}/logs?member_id=${id}&summary=true`).pipe(empty),
      documents: this.api.get<any[]>(`/households/${hid}/documents?member_id=${id}`).pipe(empty),
      discipline: this.api.get<any[]>(`/households/${hid}/discipline?member_id=${id}`).pipe(empty),
    });
  }

  recordLogs(): any[] {
    return this.logs().filter((log) => log.form_type_code !== 'personal_belonging');
  }

  canManagePermissions(): boolean {
    const member = this.member();
    return (
      this.auth.isHouseholdAdmin() &&
      Boolean(
        member?.email || member?.login_status === 'linked' || member?.login_status === 'pending',
      )
    );
  }

  hasGrant(resource: string, action: string): boolean {
    return this.permSet().has(`${resource}:${action}`);
  }

  toggleGrant(resource: string, action: string, event: Event): void {
    const checked = (event.target as HTMLInputElement).checked;
    const next = new Set(this.permSet());
    const key = `${resource}:${action}`;
    if (checked) {
      next.add(key);
    } else {
      next.delete(key);
    }
    this.permSet.set(next);
  }

  savePermissions(): void {
    const grants = [...this.permSet()].map((key) => {
      const [resource, action] = key.split(':');
      return { resource, action };
    });
    this.api
      .put(`/households/${this.api.hid()}/members/${this.memberId()}/permissions`, { grants })
      .subscribe();
  }

  private loadPermissions(id: string): void {
    if (!this.auth.isHouseholdAdmin()) {
      return;
    }
    forkJoin({
      catalog: this.api.get<PermResource[]>('/permission-catalog'),
      grants: this.api.get<{ resource: string; action: string }[]>(
        `/households/${this.api.hid()}/members/${id}/permissions`,
      ),
    }).subscribe((bundle) => {
      this.catalog.set(bundle.catalog);
      this.permSet.set(new Set(bundle.grants.map((item) => `${item.resource}:${item.action}`)));
    });
  }

  save(): void {
    const id = this.memberId();
    const hid = this.api.hid();
    this.api.patch(`/households/${hid}/members/${id}/profile`, this.draft).subscribe(() => {
      this.api
        .patch(`/households/${hid}/members/${id}`, {
          household_role: this.draft.household_role,
          email: this.draft.email || null,
        })
        .subscribe(() => this.reload(id));
    });
  }

  add(collection: string, payload: any): void {
    const id = this.memberId();
    const body = collection === 'medications' ? this.medPayload(payload) : payload;
    this.api
      .post(`/households/${this.api.hid()}/members/${id}/${collection}`, body)
      .subscribe(() => {
        this.resetDraft(collection);
        this.reload(id);
      });
  }

  saveMedication(): void {
    if (this.medAction.busy()) {
      return;
    }
    const id = this.memberId();
    const editId = this.editingMedId();
    const body = this.medPayload(this.med);
    const request = editId
      ? this.api.patch(`/households/${this.api.hid()}/members/${id}/medications/${editId}`, body)
      : this.api.post(`/households/${this.api.hid()}/members/${id}/medications`, body);
    this.medAction.run(request, editId ? 'Medication saved.' : 'Medication added.', () => {
      this.resetDraft('medications');
      this.refresh(id);
    });
  }

  recordRefill(med: { id: string }): void {
    if (this.medAction.busy()) {
      return;
    }
    this.medAction.run(
      this.api.post(
        `/households/${this.api.hid()}/members/${this.memberId()}/medications/${med.id}/refill`,
        {},
      ),
      'Refill recorded.',
      () => this.refresh(this.memberId()),
    );
  }

  stockText(med: { quantity_on_hand?: number | null }): string | null {
    return stockLabel(med);
  }

  lowStock(med: {
    quantity_on_hand?: number | null;
    refill_reminder_level?: number | null;
    needs_refill?: boolean;
  }): boolean {
    return med.needs_refill === true || needsRefill(med);
  }

  startEditMed(med: any): void {
    const parsed = parseDose(med.dose);
    this.med = {
      ...this.emptyMed(),
      ...med,
      dose_amount: parsed.amount ?? '',
      dose_unit: parsed.unit,
      flags: [...(med.flags ?? [])],
    };
    this.medTimes = (med.schedule_times ?? []).join(', ');
    this.editingMedId.set(med.id);
    this.adding.set('medications');
  }

  hasFlag(code: string): boolean {
    return (this.med.flags ?? []).includes(code);
  }

  toggleFlag(code: string, checked: boolean): void {
    const current = new Set(this.med.flags ?? []);
    if (checked) {
      current.add(code);
    } else {
      current.delete(code);
    }
    this.med.flags = [...current];
  }

  filteredMeds(profile: any): any[] {
    return (profile.medications ?? []).filter((med: any) => {
      const current = isAdministerable(med);
      if (this.medFilter() === 'active') {
        return current;
      }
      if (this.medFilter() === 'inactive') {
        return !current;
      }
      return true;
    });
  }

  flagName(code: string): string {
    return flagLabel(code);
  }

  remove(collection: string, itemId: string): void {
    const id = this.memberId();
    this.api
      .delete(`/households/${this.api.hid()}/members/${id}/${collection}/${itemId}`)
      .subscribe(() => this.reload(id));
  }

  availableOtc(): any[] {
    const assigned = new Set(
      (this.profile()?.otc_medications ?? []).map((item: any) => item.otc_medication_id),
    );
    return this.otcCatalog().filter((item) => item.active !== false && !assigned.has(item.id));
  }

  assignOtc(): void {
    if (!this.otcId) {
      return;
    }
    const id = this.memberId();
    this.api
      .post(`/households/${this.api.hid()}/members/${id}/otc-medications`, {
        otc_medication_id: this.otcId,
      })
      .subscribe(() => this.reload(id));
  }

  removeOtc(assignmentId: string): void {
    const id = this.memberId();
    this.api
      .delete(`/households/${this.api.hid()}/members/${id}/otc-medications/${assignmentId}`)
      .subscribe(() => this.reload(id));
  }

  onPhoto(event: Event): void {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) {
      return;
    }
    this.photoError.set(null);
    const id = this.memberId();
    void preparePhoto(file)
      .then((photo) => {
        const form = new FormData();
        form.append('file', photo, photo.name);
        this.api.upload(`/households/${this.api.hid()}/members/${id}/photo`, form).subscribe({
          next: () => {
            this.reload(id);
            input.value = '';
          },
          error: (err: { error?: { detail?: unknown } }) => {
            const detail = err.error?.detail;
            this.photoError.set(
              typeof detail === 'string' && detail.trim() ? detail : 'Could not upload that photo.',
            );
          },
        });
      })
      .catch((err: unknown) => {
        input.value = '';
        this.photoError.set(err instanceof Error ? err.message : 'Could not read that photo.');
      });
  }

  private resetDraft(collection: string): void {
    if (collection === 'medications') {
      this.med = this.emptyMed();
      this.medTimes = '08:00';
      this.editingMedId.set(null);
      this.adding.set(null);
    }
    if (collection === 'allergies') this.allergy = this.emptyAllergy();
    if (collection === 'diagnoses') this.diagnosis = this.emptyDiagnosis();
    if (collection === 'disabilities') this.disability = this.emptyDisability();
    if (collection === 'clinicians') this.clinician = this.emptyClinician();
    if (collection === 'professional_contacts') this.pro = this.emptyPro();
    if (collection === 'emergency_contacts') this.emergency = this.emptyEmergency();
  }

  private medPayload(payload: any): any {
    const { dose_amount, dose_unit, id: _id, needs_refill: _needs, ...rest } = payload;
    return {
      ...rest,
      dose: composeDose(dose_amount, dose_unit),
      schedule_times: this.medTimes
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean),
      start_date: payload.start_date || null,
      end_date: payload.end_date || null,
      hold_reason: payload.hold_reason || null,
      diagnosis: payload.diagnosis || null,
      instructions: payload.instructions || null,
      prescriber: payload.prescriber || null,
      quantity_on_hand: optionalQuantity(payload.quantity_on_hand),
      refill_quantity: optionalQuantity(payload.refill_quantity),
      refill_reminder_level: optionalQuantity(payload.refill_reminder_level),
      refills_remaining: optionalQuantity(payload.refills_remaining),
      pharmacy: payload.pharmacy || null,
      rx_number: payload.rx_number || null,
      last_refill_on: payload.last_refill_on || null,
    };
  }

  private emptyMed() {
    return {
      name: '',
      dose_amount: '1',
      dose_unit: 'mg',
      route: 'oral',
      frequency: 'daily',
      instructions: '',
      is_psychotropic: false,
      is_prn: false,
      prescriber: '',
      diagnosis: '',
      start_date: '',
      end_date: '',
      hold_reason: '',
      active: true,
      flags: [] as string[],
      quantity_on_hand: '',
      refill_quantity: '',
      refill_reminder_level: '',
      refills_remaining: '',
      pharmacy: '',
      rx_number: '',
      last_refill_on: '',
    };
  }
  private emptyAllergy() {
    return { allergen: '', severity: 'moderate', reaction: '' };
  }
  private emptyDiagnosis() {
    return { name: '', code: '' };
  }
  private emptyDisability() {
    return { name: '', accommodations: '' };
  }
  private emptyClinician() {
    return { role: 'pcp', name: '', phone: '', clinic: '' };
  }
  private emptyPro() {
    return { role: 'case_worker', name: '', agency: '', phone: '' };
  }
  private emptyEmergency() {
    return { name: '', relationship: '', phone: '', is_primary: false };
  }
}
