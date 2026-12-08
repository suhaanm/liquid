import { NgTemplateOutlet } from '@angular/common';
import { Component, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router } from '@angular/router';
import { catchError, debounceTime, merge, of, Subject, switchMap, tap } from 'rxjs';
import { ApiService } from '../../core/api.service';
import { CapitalizePipe, MoneyPipe, OpsDatePipe } from '../../core/format';
import { OrderSummary } from '../../core/models';
import { DEMO_VERSION } from '../../demo-config.generated';
import { StatusBadge } from '../../shared/status-badge';

type SortKey = 'id' | 'customer' | 'status' | 'channel' | 'createdAt' | 'amount';
interface Column {
  key: SortKey;
  label: string;
}
interface Filters {
  q: string;
  status: string;
}

const V1_COLUMNS: Column[] = [
  { key: 'id', label: 'Order' },
  { key: 'customer', label: 'Customer' },
  { key: 'status', label: 'Status' },
  { key: 'channel', label: 'Channel' },
  { key: 'createdAt', label: 'Date' },
  { key: 'amount', label: 'Amount' },
];

// Version 2: "Amount" becomes "Total" and moves to the 3rd column.
const V2_COLUMNS: Column[] = [
  { key: 'id', label: 'Order' },
  { key: 'customer', label: 'Customer' },
  { key: 'amount', label: 'Total' },
  { key: 'status', label: 'Status' },
  { key: 'channel', label: 'Channel' },
  { key: 'createdAt', label: 'Date' },
];

@Component({
  selector: 'app-orders',
  imports: [NgTemplateOutlet, StatusBadge, MoneyPipe, OpsDatePipe, CapitalizePipe],
  templateUrl: './orders.html',
  styleUrl: './orders.css',
})
export class OrdersPage {
  private readonly api = inject(ApiService);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly changes = new Subject<Filters>();

  readonly v2 = DEMO_VERSION === 2;
  readonly columns = this.v2 ? V2_COLUMNS : V1_COLUMNS;
  readonly statuses = [
    { value: '', label: 'All' },
    { value: 'pending', label: 'Pending' },
    { value: 'paid', label: 'Paid' },
    { value: 'shipped', label: 'Shipped' },
    { value: 'refunded', label: 'Refunded' },
  ];

  readonly q = signal(this.route.snapshot.queryParamMap.get('q') ?? '');
  readonly status = signal(this.route.snapshot.queryParamMap.get('status') ?? '');
  readonly orders = signal<OrderSummary[]>([]);
  readonly loading = signal(true);
  readonly sort = signal<{ key: SortKey; dir: 'asc' | 'desc' }>({ key: 'createdAt', dir: 'desc' });

  readonly rows = computed(() => {
    const { key, dir } = this.sort();
    const value = (o: OrderSummary) => (key === 'customer' ? o.customer.name : o[key]);
    return [...this.orders()].sort((a, b) => {
      const va = value(a);
      const vb = value(b);
      const c = typeof va === 'number' && typeof vb === 'number' ? va - vb : String(va).localeCompare(String(vb));
      return dir === 'asc' ? c : -c;
    });
  });

  readonly countLabel = computed(() => {
    const n = this.orders().length;
    return `${n} ${n === 1 ? 'order' : 'orders'}`;
  });

  constructor() {
    // Fetch on load, then whenever the filters change (debounced while typing).
    merge(of(this.filters()), this.changes.pipe(debounceTime(200)))
      .pipe(
        tap(() => this.loading.set(true)),
        switchMap((f) => this.api.orders(f).pipe(catchError(() => of({ orders: [], total: 0 })))),
        takeUntilDestroyed(),
      )
      .subscribe((res) => {
        this.orders.set(res.orders);
        this.loading.set(false);
      });
  }

  private filters(): Filters {
    return { q: this.q().trim(), status: this.status() };
  }

  onSearch(value: string) {
    this.q.set(value);
    this.filtersChanged();
  }

  onStatus(value: string) {
    this.status.set(value);
    this.filtersChanged();
  }

  private filtersChanged() {
    const f = this.filters();
    this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { q: f.q || null, status: f.status || null },
      replaceUrl: true,
    });
    this.changes.next(f);
  }

  sortBy(key: SortKey) {
    this.sort.update((s) => (s.key === key ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'asc' }));
  }

  ariaSort(key: SortKey) {
    const s = this.sort();
    return s.key !== key ? 'none' : s.dir === 'asc' ? 'ascending' : 'descending';
  }

  open(id: string) {
    this.router.navigate(['/orders', id]);
  }
}
