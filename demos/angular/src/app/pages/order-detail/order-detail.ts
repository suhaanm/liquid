import { Component, computed, effect, inject, input, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { ApiService } from '../../core/api.service';
import { capitalize, countryName, initials, MoneyPipe, OpsDatePipe, OpsTimePipe } from '../../core/format';
import { Order } from '../../core/models';
import { StatusBadge } from '../../shared/status-badge';

@Component({
  selector: 'app-order-detail',
  imports: [RouterLink, StatusBadge, MoneyPipe, OpsDatePipe, OpsTimePipe],
  templateUrl: './order-detail.html',
  styleUrl: './order-detail.css',
})
export class OrderDetailPage {
  private readonly api = inject(ApiService);

  /** Bound from the `:id` route param (withComponentInputBinding). */
  readonly id = input.required<string>();
  readonly order = signal<Order | null>(null);
  readonly notFound = signal(false);
  readonly shipping = signal(false);
  readonly error = signal('');

  readonly units = computed(() => this.order()?.items.reduce((n, it) => n + it.qty, 0) ?? 0);
  readonly channel = computed(() => capitalize(this.order()?.channel ?? ''));
  readonly country = computed(() => countryName(this.order()?.country ?? ''));
  readonly customerInitials = computed(() => initials(this.order()?.customer.name ?? ''));

  constructor() {
    effect((onCleanup) => {
      const id = this.id();
      this.order.set(null);
      this.notFound.set(false);
      const sub = this.api.order(id).subscribe({
        next: (o) => this.order.set(o),
        error: () => this.notFound.set(true),
      });
      onCleanup(() => sub.unsubscribe());
    });
  }

  markShipped() {
    const o = this.order();
    if (!o) return;
    this.shipping.set(true);
    this.error.set('');
    this.api.ship(o.id).subscribe({
      next: (updated) => {
        this.order.set(updated);
        this.shipping.set(false);
      },
      error: () => {
        this.error.set('Could not mark this order as shipped. Try again.');
        this.shipping.set(false);
      },
    });
  }
}
