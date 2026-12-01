import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { firstValueFrom } from 'rxjs';
import { ApiService } from './api.service';
import { AuthService } from './auth.service';

describe('ApiService.upload', () => {
  let api: ApiService;
  let httpMock: HttpTestingController;
  const auth = {
    token: signal<string | null>('dev-bypass'),
    me: signal<{ subject: string } | null>({ subject: 'dev' }),
    householdId: () => 'h1',
    householdTimezone: () => 'America/Chicago',
  };

  beforeEach(() => {
    auth.token.set('dev-bypass');
    auth.me.set({ subject: 'dev' });
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: AuthService, useValue: auth },
      ],
    });
    api = TestBed.inject(ApiService);
    httpMock = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    httpMock.verify();
  });

  it('sends the PDF bytes with an application/pdf Content-Type instead of multipart', async () => {
    const file = new Blob(['%PDF-1.4'], { type: 'application/pdf' });
    const pending = firstValueFrom(api.uploadFile('/households/h1/members/m1/photo', file));
    const req = httpMock.expectOne('/api/households/h1/members/m1/photo');
    expect(req.request.method).toBe('POST');
    expect(req.request.body).toBe(file);
    expect(req.request.headers.get('Content-Type')).toBe('application/pdf');
    req.flush({ id: 't1' }, { status: 201, statusText: 'Created' });
    expect(await pending).toEqual({ id: 't1' });
  });

  it('posts FormData without Content-Type so the browser can add the boundary', async () => {
    const form = new FormData();
    form.append('file', new File(['png'], 'bruise.png', { type: 'image/png' }));
    const pending = firstValueFrom(api.upload('/households/h1/logs/log-9/attachments', form));
    const req = httpMock.expectOne('/api/households/h1/logs/log-9/attachments');
    expect(req.request.method).toBe('POST');
    expect(req.request.body).toBe(form);
    expect(req.request.headers.get('Content-Type')).toBeNull();
    req.flush({ id: 'a1' });
    expect(await pending).toEqual({ id: 'a1' });
  });

  it('caches static catalogs and member lists until that household is written', async () => {
    const firstTypes = firstValueFrom(api.get<unknown[]>('/form-types?summary=true'));
    httpMock.expectOne('/api/form-types?summary=true').flush([{ code: 'daily_care' }]);
    expect(await firstTypes).toEqual([{ code: 'daily_care' }]);
    const secondTypes = firstValueFrom(api.get<unknown[]>('/form-types?summary=true'));
    httpMock.expectNone('/api/form-types?summary=true');
    expect(await secondTypes).toEqual([{ code: 'daily_care' }]);

    const firstMembers = firstValueFrom(api.get<unknown[]>('/households/h1/members'));
    httpMock.expectOne('/api/households/h1/members').flush([{ id: 'm1' }]);
    expect(await firstMembers).toEqual([{ id: 'm1' }]);
    const seenMembers: unknown[] = [];
    api.get<unknown[]>('/households/h1/members').subscribe((value) => seenMembers.push(value));
    expect(seenMembers[0]).toEqual([{ id: 'm1' }]);
    httpMock.expectOne('/api/households/h1/members').flush([{ id: 'm1' }]);
    expect(seenMembers[1]).toEqual([{ id: 'm1' }]);

    const created = firstValueFrom(api.post('/households/h1/members', { household_role: 'child' }));
    httpMock.expectOne('/api/households/h1/members').flush({ id: 'm2' });
    await created;
    const refreshed = firstValueFrom(api.get<unknown[]>('/households/h1/members'));
    httpMock.expectOne('/api/households/h1/members').flush([{ id: 'm1' }, { id: 'm2' }]);
    expect(await refreshed).toHaveLength(2);

    const logs = firstValueFrom(api.get<unknown[]>('/households/h1/logs?summary=true&limit=25'));
    httpMock.expectOne('/api/households/h1/logs?summary=true&limit=25').flush([{ id: 'log-1' }]);
    expect(await logs).toEqual([{ id: 'log-1' }]);
    const logsAgain = firstValueFrom(
      api.get<unknown[]>('/households/h1/logs?summary=true&limit=25'),
    );
    httpMock.expectNone('/api/households/h1/logs?summary=true&limit=25');
    expect(await logsAgain).toEqual([{ id: 'log-1' }]);

    const memberLogs = firstValueFrom(
      api.get<unknown[]>('/households/h1/logs?member_id=m1&summary=true'),
    );
    httpMock
      .expectOne('/api/households/h1/logs?member_id=m1&summary=true')
      .flush([{ id: 'log-m' }]);
    expect(await memberLogs).toEqual([{ id: 'log-m' }]);
    const memberLogsAgain = firstValueFrom(
      api.get<unknown[]>('/households/h1/logs?member_id=m1&summary=true'),
    );
    httpMock.expectNone('/api/households/h1/logs?member_id=m1&summary=true');
    expect(await memberLogsAgain).toEqual([{ id: 'log-m' }]);

    const detail = firstValueFrom(api.get<{ id: string }>('/households/h1/logs/log-1'));
    httpMock.expectOne('/api/households/h1/logs/log-1').flush({ id: 'log-1' });
    await detail;
    const detailAgain = firstValueFrom(api.get<{ id: string }>('/households/h1/logs/log-1'));
    httpMock
      .expectOne('/api/households/h1/logs/log-1')
      .flush({ id: 'log-1', payload: { note: 'full' } });
    expect(await detailAgain).toEqual({ id: 'log-1', payload: { note: 'full' } });

    const recorded = firstValueFrom(
      api.post('/households/h1/logs', { form_type_code: 'daily_care' }),
    );
    httpMock.expectOne('/api/households/h1/logs').flush({ id: 'log-2' });
    await recorded;
    const afterWrite = firstValueFrom(
      api.get<unknown[]>('/households/h1/logs?summary=true&limit=25'),
    );
    httpMock
      .expectOne('/api/households/h1/logs?summary=true&limit=25')
      .flush([{ id: 'log-1' }, { id: 'log-2' }]);
    expect(await afterWrite).toEqual([{ id: 'log-1' }, { id: 'log-2' }]);
  });

  it('drops cached household data when a different person signs in', async () => {
    auth.token.set('ada-token');
    auth.me.set({ subject: 'ada' });
    const first = firstValueFrom(api.get<unknown[]>('/households/h1/members'));
    httpMock.expectOne('/api/households/h1/members').flush([{ id: 'ada-member' }]);
    expect(await first).toEqual([{ id: 'ada-member' }]);
    const adaLogs = firstValueFrom(api.get<unknown[]>('/households/h1/logs?summary=true&limit=25'));
    httpMock.expectOne('/api/households/h1/logs?summary=true&limit=25').flush([{ id: 'ada-log' }]);
    expect(await adaLogs).toEqual([{ id: 'ada-log' }]);

    auth.token.set(null);
    auth.me.set(null);
    auth.token.set('sam-token');
    auth.me.set({ subject: 'sam' });
    const next = firstValueFrom(api.get<unknown[]>('/households/h1/members'));
    httpMock.expectOne('/api/households/h1/members').flush([{ id: 'sam-member' }]);
    expect(await next).toEqual([{ id: 'sam-member' }]);
    const samLogs = firstValueFrom(api.get<unknown[]>('/households/h1/logs?summary=true&limit=25'));
    httpMock.expectOne('/api/households/h1/logs?summary=true&limit=25').flush([{ id: 'sam-log' }]);
    expect(await samLogs).toEqual([{ id: 'sam-log' }]);
  });

  it('ignores a household read that finishes after a newer write', async () => {
    const seen: unknown[] = [];
    api.get<unknown[]>('/households/h1/members').subscribe((value) => seen.push(value));
    const stale = httpMock.expectOne('/api/households/h1/members');
    const write = firstValueFrom(api.post('/households/h1/members', { household_role: 'child' }));
    httpMock.expectOne('/api/households/h1/members').flush({ id: 'm2' });
    await write;
    stale.flush([{ id: 'm1' }]);
    expect(seen).toEqual([]);

    const fresh = firstValueFrom(api.get<unknown[]>('/households/h1/members'));
    httpMock.expectOne('/api/households/h1/members').flush([{ id: 'm1' }, { id: 'm2' }]);
    expect(await fresh).toEqual([{ id: 'm1' }, { id: 'm2' }]);
  });

  it('revalidates cached members and clears them when another tab writes', async () => {
    const seen: unknown[] = [];
    api.get<{ id: string }[]>('/households/h1/members').subscribe((value) => seen.push(value));
    httpMock.expectOne('/api/households/h1/members').flush([{ id: 'm1' }]);
    expect(seen).toEqual([[{ id: 'm1' }]]);

    api.get<{ id: string }[]>('/households/h1/members').subscribe((value) => seen.push(value));
    expect(seen[1]).toEqual([{ id: 'm1' }]);
    httpMock.expectOne('/api/households/h1/members').flush([{ id: 'm1' }, { id: 'm3' }]);
    expect(seen[2]).toEqual([{ id: 'm1' }, { id: 'm3' }]);

    window.dispatchEvent(
      new StorageEvent('storage', {
        key: 'homelogs.household-cache',
        newValue: JSON.stringify({ householdId: 'h1' }),
      }),
    );
    const afterOtherTab = firstValueFrom(api.get<{ id: string }[]>('/households/h1/members'));
    httpMock.expectOne('/api/households/h1/members').flush([{ id: 'm9' }]);
    expect(await afterOtherTab).toEqual([{ id: 'm9' }]);
  });
});
