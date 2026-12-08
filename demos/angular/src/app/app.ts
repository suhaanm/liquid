import { Component, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRouteSnapshot, NavigationEnd, Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { filter } from 'rxjs';
import { initials } from './core/format';
import { UserService } from './core/user.service';
import { DEMO_VERSION } from './demo-config.generated';

@Component({
  selector: 'app-root',
  imports: [RouterOutlet, RouterLink, RouterLinkActive],
  templateUrl: './app.html',
  styleUrl: './app.css',
})
export class App {
  private readonly router = inject(Router);
  readonly user = inject(UserService).user;
  readonly initials = computed(() => initials(this.user()?.name ?? '?'));
  readonly heading = signal('Ops Desk');
  /** Version 2 renames the Orders nav item. */
  readonly ordersLabel = DEMO_VERSION === 2 ? 'Sales orders' : 'Orders';

  constructor() {
    this.router.events
      .pipe(
        filter((e) => e instanceof NavigationEnd),
        takeUntilDestroyed(),
      )
      .subscribe(() => {
        let snap: ActivatedRouteSnapshot = this.router.routerState.snapshot.root;
        while (snap.firstChild) snap = snap.firstChild;
        this.heading.set(snap.data['heading'] ?? 'Ops Desk');
      });
  }
}
