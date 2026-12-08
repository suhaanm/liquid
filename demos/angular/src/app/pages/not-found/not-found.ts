import { Component } from '@angular/core';
import { RouterLink } from '@angular/router';

@Component({
  selector: 'app-not-found',
  imports: [RouterLink],
  template: `
    <section class="lost">
      <p class="lost__code">404</p>
      <h2>This page does not exist</h2>
      <p>Check the address, or head back to the orders list.</p>
      <a routerLink="/orders">Back to orders</a>
    </section>
  `,
  styles: `
    .lost {
      max-width: 420px;
      margin: 40px auto;
      padding: 32px;
      text-align: center;
      background: var(--od-surface);
      border: 1px solid var(--od-border);
      border-radius: var(--od-radius);
    }
    .lost__code { color: var(--od-primary); font-weight: 700; }
    h2 { margin: 6px 0; font-size: 18px; }
    p { color: var(--od-muted); }
    a { display: inline-block; margin-top: 16px; color: var(--od-primary); font-weight: 600; }
  `,
})
export class NotFoundPage {}
