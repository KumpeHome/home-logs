import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { provideHttpClient } from '@angular/common/http';
import { of, Subject, take, throwError } from 'rxjs';
import { ApiService } from '../../core/api.service';
import { ProfilePage } from './profile';

const PROFILE = {
  id: 'p1',
  member_id: 'm1',
  first_name: 'Casey',
  middle_name: null,
  last_name: 'Child',
  preferred_name: 'Case',
  date_of_birth: '2014-04-02',
  sex: 'female',
  gender: null,
  pronouns: 'she/her',
  has_photo: false,
  medicaid_id: 'MD-9',
  insurance_provider: 'SoonerCare',
  insurance_policy: 'P-1',
  insurance_group: 'G-1',
  placement_start: '2024-01-15',
  placement_end: null,
  school_name: 'Lincoln',
  school_grade: '5',
  teacher: 'Ms. Reed',
  counselor: 'Mr. Hale',
  clothing_shirt: 'M',
  clothing_pants: '10',
  clothing_shoes: '3',
  notes: 'Loves soccer',
  allergies: [{ id: 'a1', allergen: 'Peanuts', severity: 'severe', reaction: 'hives' }],
  medications: [
    {
      id: 'med1',
      name: 'Cetirizine',
      dose: '5mg',
      route: 'oral',
      frequency: 'daily',
      schedule_times: ['08:00'],
      instructions: 'With breakfast',
      is_prn: false,
      is_psychotropic: false,
      prescriber: 'Dr. Lee',
      diagnosis: 'Allergies',
      start_date: '2026-01-01',
      end_date: '2026-12-31',
      hold_reason: null,
      active: true,
      flags: ['drowsy', 'take_with_food'],
      quantity_on_hand: 8,
      refill_quantity: 30,
      refill_reminder_level: 10,
      refills_remaining: 2,
      pharmacy: 'Walgreens',
      rx_number: 'RX-4412',
      last_refill_on: '2026-08-01',
      needs_refill: true,
    },
    {
      id: 'med2',
      name: 'Old Antibiotic',
      dose: '400mg',
      route: 'oral',
      frequency: 'twice daily',
      schedule_times: ['08:00', '20:00'],
      instructions: 'Finished',
      is_prn: false,
      is_psychotropic: false,
      prescriber: 'Dr. Patel',
      diagnosis: 'Ear infection',
      start_date: '2025-01-01',
      end_date: '2025-01-10',
      hold_reason: null,
      active: false,
      flags: [],
    },
  ],
  otc_medications: [
    {
      id: 'as1',
      otc_medication_id: 'o2',
      name: 'Ibuprofen',
      dose: '200mg',
      route: 'oral',
      is_otc: true,
    },
  ],
  diagnoses: [],
  disabilities: [],
  clinicians: [],
  professional_contacts: [],
  emergency_contacts: [],
};

const MEMBER = {
  id: 'm1',
  household_role: 'child',
  status: 'active',
  login_status: 'none',
  email: null,
  legal_name: 'Casey Child',
  has_photo: false,
};

const apiMock = {
  hid: () => 'h1',
  timezone: () => 'America/Chicago',
  get: (path: string) => {
    if (path.includes('/profile')) {
      return of(PROFILE);
    }
    if (path.endsWith('/members/m1')) {
      return of(MEMBER);
    }
    if (path.includes('/otc-medications')) {
      return of([
        { id: 'o1', name: 'Acetaminophen', dose: '325mg', route: 'oral' },
        { id: 'o2', name: 'Ibuprofen', dose: '200mg', route: 'oral' },
      ]);
    }
    if (path.includes('/documents')) {
      return of([
        {
          id: 'd1',
          title: 'IEP',
          category: 'school',
          filename: 'iep.pdf',
          content_type: 'application/pdf',
        },
      ]);
    }
    if (path.startsWith('/form-types')) {
      const form = {
        code: 'personal_belonging',
        schema: {
          properties: {
            item_category: { enum: ['Shoes', 'Other'] },
          },
        },
      };
      return of(path.includes('personal_belonging') ? form : [form]);
    }
    if (path.includes('form_type_code=personal_belonging')) {
      return of([
        {
          id: 'b1',
          form_type_code: 'personal_belonging',
          status: 'submitted',
          payload: {
            item_category: 'Shoes',
            description: 'Nike size 5',
            quantity: 1,
            recorded_on: '2026-08-19',
            initials: 'JK',
            disposition: '',
          },
        },
      ]);
    }
    return of([]);
  },
  post: vi.fn(() => of({})),
  patch: vi.fn(() => of(PROFILE)),
  delete: () => of(undefined),
  upload: () => of(PROFILE),
  getBlob: () => of(new Blob(['%PDF'], { type: 'application/pdf' })),
};

describe('ProfilePage', () => {
  beforeEach(async () => {
    apiMock.patch.mockClear();
    apiMock.post.mockClear();
    await TestBed.configureTestingModule({
      imports: [ProfilePage],
      providers: [
        provideHttpClient(),
        provideRouter([{ path: 'people/:id', component: ProfilePage }]),
        { provide: ApiService, useValue: apiMock },
      ],
    }).compileComponents();
    await TestBed.inject(Router).navigateByUrl('/people/m1');
  });

  it('shows a read-only dossier with tabs instead of a permanent edit form', async () => {
    const fixture = TestBed.createComponent(ProfilePage);
    fixture.detectChanges();
    await fixture.whenStable();
    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('Casey Child');
    expect(text).toContain('Overview');
    expect(text).toContain('Health');
    expect(text).toContain('School');
    expect(text).toContain('Team');
    expect(text).toContain('Records');
    expect(text).toContain('she/her');
    expect(text).toContain('SoonerCare');
    expect(text).not.toContain('Add medication');
    expect(
      fixture.nativeElement.querySelector('[data-test="edit-overview"]')?.textContent,
    ).toContain('Edit');
  });

  it('reveals an add form when Add is clicked on a health section', async () => {
    const fixture = TestBed.createComponent(ProfilePage);
    fixture.detectChanges();
    await fixture.whenStable();
    const host = fixture.nativeElement as HTMLElement;
    const healthTab = Array.from(host.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Health'),
    );
    healthTab?.click();
    fixture.detectChanges();
    expect(host.textContent).toContain('Peanuts');
    const addMed = host.querySelector('[data-test="add-medications"]') as HTMLButtonElement;
    expect(addMed).toBeTruthy();
    addMed.click();
    fixture.detectChanges();
    expect(host.querySelector('[data-test="add-medications-form"]')).toBeTruthy();
  });

  it('lets a caregiver assign household OTC meds in addition to person-specific meds', async () => {
    const fixture = TestBed.createComponent(ProfilePage);
    fixture.detectChanges();
    await fixture.whenStable();
    const host = fixture.nativeElement as HTMLElement;
    const healthTab = Array.from(host.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Health'),
    );
    healthTab?.click();
    fixture.detectChanges();
    expect(host.textContent).toContain('Household OTC');
    expect(host.textContent).toContain('Ibuprofen');
    expect(host.querySelector('[data-test="assign-otc"]')).toBeTruthy();
    expect(host.textContent).toContain('Acetaminophen');
  });

  it('shows full medication details, edit, dates, flags, and active/inactive filters', async () => {
    const fixture = TestBed.createComponent(ProfilePage);
    fixture.detectChanges();
    await fixture.whenStable();
    const host = fixture.nativeElement as HTMLElement;
    const healthTab = Array.from(host.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Health'),
    );
    healthTab?.click();
    fixture.detectChanges();
    expect(host.querySelector('[data-test="med-filter"]')).toBeTruthy();
    expect(host.textContent).toContain('Cetirizine');
    expect(host.textContent).toContain('Dr. Lee');
    expect(host.textContent).toContain('Allergies');
    expect(host.textContent).toContain('2026-01-01');
    expect(host.textContent).toContain('Drowsy');
    expect(host.textContent).toContain('Take with food');
    expect(host.textContent).not.toContain('Old Antibiotic');
    const inactive = host.querySelector('[data-test="med-filter-inactive"]') as HTMLButtonElement;
    inactive.click();
    fixture.detectChanges();
    expect(host.textContent).toContain('Old Antibiotic');
    const edit = host.querySelector('[data-test="edit-medication"]') as HTMLButtonElement;
    expect(edit).toBeTruthy();
    edit.click();
    fixture.detectChanges();
    expect(host.querySelector('[data-test="edit-medications-form"]')).toBeTruthy();
    expect(host.querySelector('[data-test="med-start-date"]')).toBeTruthy();
    expect(host.querySelector('[data-test="med-end-date"]')).toBeTruthy();
    const page = fixture.componentInstance;
    expect(page.med.name).toBe('Old Antibiotic');
    page.med.name = 'Amoxicillin';
    page.med.dose_unit = 'gummy';
    (
      host.querySelector('[data-test="edit-medications-form"] button.hl-btn') as HTMLButtonElement
    ).click();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    const call = (
      apiMock.patch.mock.calls as unknown as [string, { name: string; dose: string }][]
    ).find(([path]) => path.includes('/medications/med2'));
    expect(call).toBeTruthy();
    expect(call?.[1]).toEqual(expect.objectContaining({ name: 'Amoxicillin', dose: '400gummy' }));
    expect(page.med.name).toBe('');
    expect(page.adding()).toBeNull();
    expect(host.querySelector('[data-test="edit-medications-form"]')).toBeNull();
    expect(host.querySelector('[data-test="form-success"]')?.textContent).toContain('saved');
  });

  it('asks for a dose amount and unit instead of a single dose string', async () => {
    const fixture = TestBed.createComponent(ProfilePage);
    fixture.detectChanges();
    await fixture.whenStable();
    const host = fixture.nativeElement as HTMLElement;
    const healthTab = Array.from(host.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Health'),
    );
    healthTab?.click();
    fixture.detectChanges();
    const addMed = host.querySelector('[data-test="add-medications"]') as HTMLButtonElement;
    addMed.click();
    fixture.detectChanges();
    expect(host.querySelector('[data-test="med-dose-amount"]')).toBeTruthy();
    expect(host.querySelector('[data-test="med-dose-unit"]')).toBeTruthy();
    expect(host.querySelector('input[name="mdose"]')).toBeNull();
    const units = Array.from(host.querySelectorAll('[data-test="med-dose-unit"] option')).map(
      (option) => option.textContent?.trim(),
    );
    expect(units).toContain('gummy');
  });

  it('shows pill count, refill reminder, and records a refill', async () => {
    const fixture = TestBed.createComponent(ProfilePage);
    fixture.detectChanges();
    await fixture.whenStable();
    const host = fixture.nativeElement as HTMLElement;
    const healthTab = Array.from(host.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Health'),
    );
    healthTab?.click();
    fixture.detectChanges();
    expect(host.textContent).toContain('8 on hand');
    expect(host.textContent).toContain('Refill at 10');
    expect(host.textContent).toContain('Walgreens');
    expect(host.textContent).toContain('RX-4412');
    expect(host.querySelector('[data-test="refill-needed"]')).toBeTruthy();
    const refill = host.querySelector('[data-test="record-refill"]') as HTMLButtonElement;
    expect(refill).toBeTruthy();
    refill.click();
    fixture.detectChanges();
    await fixture.whenStable();
    const call = (apiMock.post.mock.calls as unknown as [string, unknown][]).find(([path]) =>
      path.includes('/medications/med1/refill'),
    );
    expect(call).toBeTruthy();
    const addMed = host.querySelector('[data-test="add-medications"]') as HTMLButtonElement;
    addMed.click();
    fixture.detectChanges();
    expect(host.querySelector('[data-test="med-quantity-on-hand"]')).toBeTruthy();
    expect(host.querySelector('[data-test="med-refill-quantity"]')).toBeTruthy();
    expect(host.querySelector('[data-test="med-refill-level"]')).toBeTruthy();
  });

  it('lets you view and edit personal belongings on the records tab', async () => {
    const fixture = TestBed.createComponent(ProfilePage);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;
    const records = Array.from(host.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Records'),
    );
    records?.click();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(host.textContent).toContain('Personal belonging inventory');
    expect(host.textContent).toContain('Nike size 5');
    expect(host.querySelector('[data-test="add-belonging"]')).toBeTruthy();
    expect(host.querySelector('[data-test="edit-belonging"]')).toBeTruthy();
  });
});

describe('ProfilePage permissions', () => {
  it('lets a household admin grant form and tab permissions', async () => {
    const posted: { path?: string; body?: any } = {};
    const { AuthService } = await import('../../core/auth.service');
    await TestBed.resetTestingModule();
    await TestBed.configureTestingModule({
      imports: [ProfilePage],
      providers: [
        provideHttpClient(),
        provideRouter([{ path: 'people/:id', component: ProfilePage }]),
        {
          provide: ApiService,
          useValue: {
            hid: () => 'h1',
            timezone: () => 'America/Chicago',
            get: (path: string) => {
              if (path === '/permission-catalog') {
                return of([
                  {
                    code: 'tab.school',
                    name: 'School',
                    group: 'tab',
                    actions: ['view', 'add', 'edit'],
                  },
                  {
                    code: 'form.sibling_contact',
                    name: 'Sibling Contact',
                    group: 'form',
                    actions: ['view', 'add', 'edit', 'export'],
                  },
                ]);
              }
              if (path.endsWith('/permissions')) {
                return of([{ resource: 'tab.school', action: 'view' }]);
              }
              if (path.includes('/profile')) {
                return of({ ...PROFILE, member_id: 'm2' });
              }
              if (path.includes('/members/') && !path.includes('/permissions')) {
                return of({
                  id: 'm2',
                  household_role: 'adult',
                  status: 'active',
                  login_status: 'linked',
                  email: 'sam@example.com',
                  legal_name: 'Sam Helper',
                  has_photo: false,
                });
              }
              return of([]);
            },
            put: (path: string, body: unknown) => {
              posted.path = path;
              posted.body = body;
              return of([]);
            },
            post: () => of({}),
            patch: () => of({}),
            delete: () => of(undefined),
            upload: () => of({}),
          },
        },
      ],
    }).compileComponents();
    const auth = TestBed.inject(AuthService);
    auth.householdId.set('h1');
    auth.me.set({
      subject: 'ada',
      email: 'ada@example.com',
      name: 'Ada',
      scopes: [],
      linked: true,
      pending_memberships: [],
      households: [
        {
          id: 'h1',
          name: 'Home',
          household_type: 'foster',
          timezone: 'America/Chicago',
          household_role: 'admin',
          permissions: [],
        },
      ],
    });
    await TestBed.inject(Router).navigateByUrl('/people/m2');
    const fixture = TestBed.createComponent(ProfilePage);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;
    const tab = Array.from(host.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Permissions'),
    );
    expect(tab).toBeTruthy();
    tab?.click();
    fixture.detectChanges();
    expect(host.textContent).toContain('School');
    expect(host.textContent).toContain('Sibling Contact');
    expect(host.querySelector('[data-test="perm-tab.school-view"]')).toBeTruthy();
    const addBox = host.querySelector(
      '[data-test="perm-form.sibling_contact-add"]',
    ) as HTMLInputElement;
    expect(addBox).toBeTruthy();
    addBox.click();
    fixture.detectChanges();
    const save = host.querySelector('[data-test="save-permissions"]') as HTMLButtonElement;
    save.click();
    expect(posted.path).toContain('/permissions');
    expect(posted.body.grants).toEqual(
      expect.arrayContaining([
        { resource: 'tab.school', action: 'view' },
        { resource: 'form.sibling_contact', action: 'add' },
      ]),
    );
  });
});

describe('ProfilePage visible data', () => {
  it('loads overview fields first and fetches other sections when their tab opens', async () => {
    const paths: string[] = [];
    await TestBed.resetTestingModule();
    await TestBed.configureTestingModule({
      imports: [ProfilePage],
      providers: [
        provideHttpClient(),
        provideRouter([{ path: 'people/:id', component: ProfilePage }]),
        {
          provide: ApiService,
          useValue: {
            hid: () => 'h1',
            timezone: () => 'America/Chicago',
            get: (path: string) => {
              paths.push(path);
              if (path.includes('/profile')) {
                return of(PROFILE);
              }
              if (path.includes('/members/')) {
                return of(MEMBER);
              }
              if (path.includes('/otc-medications')) {
                return of([{ id: 'o1', name: 'Acetaminophen', dose: '325mg', route: 'oral' }]);
              }
              return of([]);
            },
            post: () => of({}),
            patch: () => of({}),
            delete: () => of(undefined),
            upload: () => of({}),
          },
        },
      ],
    }).compileComponents();
    await TestBed.inject(Router).navigateByUrl('/people/m1');
    const fixture = TestBed.createComponent(ProfilePage);
    fixture.detectChanges();
    await fixture.whenStable();
    expect(paths.some((path) => path.includes('sections=identity'))).toBe(true);
    expect(paths.some((path) => path.includes('/logs'))).toBe(false);
    expect(paths.some((path) => path.includes('/documents'))).toBe(false);
    expect(paths.some((path) => path.includes('/discipline'))).toBe(false);
    expect(paths.some((path) => path.includes('/enrollments'))).toBe(false);
    expect(paths.some((path) => path.includes('/otc-medications'))).toBe(false);

    const host = fixture.nativeElement as HTMLElement;
    const health = Array.from(host.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Health'),
    );
    health?.click();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(paths.some((path) => path.includes('sections=health'))).toBe(true);
    expect(paths.some((path) => path.includes('/otc-medications'))).toBe(true);
    expect(paths.some((path) => path.includes('/logs'))).toBe(false);

    const records = Array.from(host.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Records'),
    );
    records?.click();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(paths.some((path) => path.includes('/logs?') && path.includes('summary=true'))).toBe(
      true,
    );
    expect(paths.some((path) => path.includes('/documents'))).toBe(true);
    expect(paths.some((path) => path.includes('/discipline'))).toBe(true);
  });

  it('retries a tab whose first request failed', async () => {
    let healthFails = true;
    await TestBed.resetTestingModule();
    await TestBed.configureTestingModule({
      imports: [ProfilePage],
      providers: [
        provideHttpClient(),
        provideRouter([{ path: 'people/:id', component: ProfilePage }]),
        {
          provide: ApiService,
          useValue: {
            hid: () => 'h1',
            timezone: () => 'America/Chicago',
            get: (path: string) => {
              if (path.includes('sections=health')) {
                return healthFails
                  ? throwError(() => new Error('down'))
                  : of({
                      allergies: [
                        { id: 'a1', allergen: 'Peanuts', severity: 'severe', reaction: 'hives' },
                      ],
                      medications: [],
                    });
              }
              if (path.includes('/profile')) {
                return of({ first_name: 'Casey', last_name: 'Child', member_id: 'm1' });
              }
              if (path.includes('/members/')) {
                return of(MEMBER);
              }
              return of([]);
            },
            post: () => of({}),
            patch: () => of({}),
            delete: () => of(undefined),
            upload: () => of({}),
          },
        },
      ],
    }).compileComponents();
    await TestBed.inject(Router).navigateByUrl('/people/m1');
    const fixture = TestBed.createComponent(ProfilePage);
    fixture.detectChanges();
    await fixture.whenStable();
    const host = fixture.nativeElement as HTMLElement;
    const health = () =>
      Array.from(host.querySelectorAll('button')).find((btn) =>
        btn.textContent?.includes('Health'),
      );
    health()?.click();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(host.textContent).not.toContain('Peanuts');
    health()?.click();
    fixture.detectChanges();
    await fixture.whenStable();
    healthFails = false;
    const overview = Array.from(host.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Overview'),
    );
    overview?.click();
    health()?.click();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(host.textContent).toContain('Peanuts');
  });

  it('keeps a section that arrived before the overview profile', async () => {
    const identity = new Subject<Record<string, unknown>>();
    const health = new Subject<Record<string, unknown>>();
    await TestBed.resetTestingModule();
    await TestBed.configureTestingModule({
      imports: [ProfilePage],
      providers: [
        provideHttpClient(),
        provideRouter([{ path: 'people/:id', component: ProfilePage }]),
        {
          provide: ApiService,
          useValue: {
            hid: () => 'h1',
            timezone: () => 'America/Chicago',
            get: (path: string) => {
              if (path.includes('sections=health')) {
                return health.asObservable();
              }
              if (path.includes('sections=identity')) {
                return identity.asObservable().pipe(take(1));
              }
              if (path.includes('/members/')) {
                return of(MEMBER);
              }
              return of([]);
            },
            post: () => of({}),
            patch: () => of({}),
            delete: () => of(undefined),
            upload: () => of({}),
          },
        },
      ],
    }).compileComponents();
    await TestBed.inject(Router).navigateByUrl('/people/m1');
    const fixture = TestBed.createComponent(ProfilePage);
    fixture.detectChanges();
    identity.next({ first_name: 'Casey', last_name: 'Child', member_id: 'm1' });
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.componentInstance.reload();
    const host = fixture.nativeElement as HTMLElement;
    const healthTab = Array.from(host.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Health'),
    );
    healthTab?.click();
    health.next({
      allergies: [{ id: 'a1', allergen: 'Peanuts', severity: 'severe', reaction: 'hives' }],
      medications: [],
    });
    identity.next({ first_name: 'Casey', last_name: 'Child', member_id: 'm1' });
    fixture.detectChanges();
    await fixture.whenStable();
    expect(host.textContent).toContain('Peanuts');
  });
});
