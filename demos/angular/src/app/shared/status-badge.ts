import { Component, computed, input } from '@angular/core';
import { capitalize } from '../core/format';
import { DEMO_VERSION } from '../demo-config.generated';

/**
 * Order status badge.
 * v1: <span class="status-pill status-pill--paid">Paid</span>
 * v2: <em class="state-tag" data-state="paid">Paid</em>
 */
@Component({
  selector: 'app-status-badge',
  template: `
    @if (v2) {
      <em class="state-tag" [attr.data-state]="status()">{{ label() }}</em>
    } @else {
      <span class="status-pill" [class]="'status-pill--' + status()">{{ label() }}</span>
    }
  `,
  styleUrl: './status-badge.css',
})
export class StatusBadge {
  readonly status = input.required<string>();
  readonly label = computed(() => capitalize(this.status()));
  readonly v2 = DEMO_VERSION === 2;
}
