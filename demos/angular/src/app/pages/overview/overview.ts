import { Component, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Router, RouterLink } from '@angular/router';
import { catchError, EMPTY, switchMap, timer } from 'rxjs';
import { ApiService } from '../../core/api.service';
import { formatMoney, MoneyPipe, OpsDatePipe, OpsTimePipe } from '../../core/format';
import { ActivityEvent, OrderSummary, Stats } from '../../core/models';
import { StatusBadge } from '../../shared/status-badge';

const POLL_MS = 5000;

@Component({
  selector: 'app-overview',
  imports: [RouterLink, StatusBadge, MoneyPipe, OpsDatePipe, OpsTimePipe],
  templateUrl: './overview.html',
  styleUrl: './overview.css',
})
export class OverviewPage {
  private readonly api = inject(ApiService);
  private readonly router = inject(Router);

  readonly stats = signal<Stats | null>(null);
  readonly recent = signal<OrderSummary[]>([]);
  readonly events = signal<ActivityEvent[]>([]);

  readonly cards = computed(() => {
    const s = this.stats();
    return [
      { label: 'Revenue', value: s ? formatMoney(s.revenue) : '—', note: 'Excluding refunds', tone: 'teal' },
      { label: 'Pending', value: s ? String(s.pending) : '—', note: s ? `${s.paid} paid, not yet shipped` : '', tone: 'amber' },
      { label: 'Shipped', value: s ? String(s.shipped) : '—', note: s ? `${s.refunded} refunded` : '', tone: 'green' },
      { label: 'Average order', value: s ? formatMoney(s.avgOrder) : '—', note: 'Billable orders', tone: 'blue' },
    ];
  });

  constructor() {
    this.api
      .stats()
      .pipe(takeUntilDestroyed())
      .subscribe((s) => this.stats.set(s));
    this.api
      .orders()
      .pipe(takeUntilDestroyed())
      .subscribe((r) => this.recent.set(r.orders.slice(0, 5)));
    // Activity feed: load now, then poll every 5 seconds.
    timer(0, POLL_MS)
      .pipe(
        switchMap(() => this.api.activity().pipe(catchError(() => EMPTY))),
        takeUntilDestroyed(),
      )
      .subscribe((events) => this.events.set(events));
  }

  open(id: string) {
    this.router.navigate(['/orders', id]);
  }
}
