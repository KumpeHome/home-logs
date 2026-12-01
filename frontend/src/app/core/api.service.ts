import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { concat, filter, Observable, of, tap } from 'rxjs';
import { environment } from './environment';
import { AuthService } from './auth.service';

const CACHE_NOTICE = 'homelogs.household-cache';

@Injectable({ providedIn: 'root' })
export class ApiService {
  private readonly http = inject(HttpClient);
  private readonly auth = inject(AuthService);
  private readonly getCache = new Map<string, unknown>();
  private generation = 0;
  private identitySeen: string | null = null;

  constructor() {
    globalThis.addEventListener?.('storage', (event: Event) => {
      const notice = event as StorageEvent;
      if (notice.key !== CACHE_NOTICE || !notice.newValue) {
        return;
      }
      try {
        const body = JSON.parse(notice.newValue) as { householdId?: string };
        if (body.householdId) {
          this.dropHousehold(body.householdId, false);
        }
      } catch {
        /* ignore malformed notices from other tabs */
      }
    });
  }

  get<T>(path: string): Observable<T> {
    this.noteIdentity();
    const started = this.generation;
    const request = this.http.get<T>(`${environment.apiUrl}${path}`).pipe(
      filter(() => started === this.generation),
      tap((value) => {
        if (started === this.generation && this.isCacheable(path)) {
          this.getCache.set(path, value);
        }
      }),
    );
    if (this.isCacheable(path) && this.getCache.has(path)) {
      const cached = this.getCache.get(path) as T;
      if (this.isPrivate(path)) {
        return concat(of(cached), request);
      }
      return of(cached);
    }
    return request;
  }

  post<T>(path: string, body: unknown): Observable<T> {
    this.invalidate(path);
    return this.http.post<T>(`${environment.apiUrl}${path}`, body);
  }

  put<T>(path: string, body: unknown): Observable<T> {
    this.invalidate(path);
    return this.http.put<T>(`${environment.apiUrl}${path}`, body);
  }

  patch<T>(path: string, body: unknown): Observable<T> {
    this.invalidate(path);
    return this.http.patch<T>(`${environment.apiUrl}${path}`, body);
  }

  delete(path: string): Observable<void> {
    this.invalidate(path);
    return this.http.delete<void>(`${environment.apiUrl}${path}`);
  }

  upload<T>(path: string, form: FormData): Observable<T> {
    return this.post<T>(path, form);
  }

  uploadFile<T>(path: string, file: Blob): Observable<T> {
    this.invalidate(path);
    return this.http.post<T>(`${environment.apiUrl}${path}`, file, {
      headers: { 'Content-Type': file.type || 'application/pdf' },
    });
  }

  private isCacheable(path: string): boolean {
    if (
      path.startsWith('/form-types') ||
      path === '/permission-catalog' ||
      path === '/export-forms'
    ) {
      return true;
    }
    return this.isPrivate(path) || this.isSummaryLogList(path);
  }

  private isPrivate(path: string): boolean {
    const bare = path.split('?')[0];
    return (
      /^\/households\/[^/]+\/members$/.test(bare) ||
      /^\/households\/[^/]+\/members\/[^/]+\/profile$/.test(bare)
    );
  }

  private isSummaryLogList(path: string): boolean {
    const [bare, query = ''] = path.split('?');
    return (
      /^\/households\/[^/]+\/logs$/.test(bare) &&
      new URLSearchParams(query).get('summary') === 'true'
    );
  }

  private currentIdentity(): string {
    const me = this.auth.me?.();
    return me?.subject || this.auth.token() || '';
  }

  private noteIdentity(): void {
    const current = this.currentIdentity();
    if (this.identitySeen !== null && current !== this.identitySeen) {
      this.generation += 1;
      for (const key of this.getCache.keys()) {
        if (this.isPrivate(key) || this.isSummaryLogList(key)) {
          this.getCache.delete(key);
        }
      }
    }
    this.identitySeen = current;
  }

  private invalidate(path: string): void {
    this.noteIdentity();
    const match = path.match(/^\/households\/([^/]+)/);
    if (!match) {
      return;
    }
    this.dropHousehold(match[1], true);
  }

  private dropHousehold(householdId: string, publish: boolean): void {
    this.generation += 1;
    const prefix = `/households/${householdId}`;
    for (const key of this.getCache.keys()) {
      if (key.startsWith(prefix)) {
        this.getCache.delete(key);
      }
    }
    if (!publish) {
      return;
    }
    try {
      localStorage.setItem(CACHE_NOTICE, JSON.stringify({ householdId, at: Date.now() }));
    } catch {
      /* storage unavailable */
    }
  }

  hid(): string {
    return this.auth.householdId() ?? '';
  }

  timezone(): string {
    return this.auth.householdTimezone();
  }

  getBlob(path: string): Observable<Blob> {
    return this.http.get(`${environment.apiUrl}${path}`, { responseType: 'blob' });
  }

  postBlob(path: string, body: unknown): Observable<Blob> {
    return this.http.post(`${environment.apiUrl}${path}`, body, { responseType: 'blob' });
  }
}
