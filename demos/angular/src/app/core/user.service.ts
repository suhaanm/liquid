import { Injectable, inject, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { ApiService } from './api.service';
import { User } from './models';

@Injectable({ providedIn: 'root' })
export class UserService {
  private readonly api = inject(ApiService);
  readonly user = signal<User | null>(null);

  /** Runs once at startup. `?as=u_2` on any page switches the demo user via the demo_user cookie. */
  async init(): Promise<void> {
    const as = new URLSearchParams(window.location.search).get('as');
    if (as) document.cookie = `demo_user=${encodeURIComponent(as)}; path=/; SameSite=Lax`;
    try {
      this.user.set(await firstValueFrom(this.api.me()));
    } catch {
      this.user.set(null);
    }
  }
}
