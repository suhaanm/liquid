import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { ActivityEvent, Order, OrdersResponse, Stats, User } from './models';

/** Thin client for the shared Ops Desk API (proxied from /api to localhost:5100). */
@Injectable({ providedIn: 'root' })
export class ApiService {
  private readonly http = inject(HttpClient);

  me() {
    return this.http.get<User>('/api/me');
  }

  orders(filters: { status?: string; q?: string } = {}) {
    let params = new HttpParams();
    if (filters.status) params = params.set('status', filters.status);
    if (filters.q) params = params.set('q', filters.q);
    return this.http.get<OrdersResponse>('/api/orders', { params });
  }

  order(id: string) {
    return this.http.get<Order>(`/api/orders/${encodeURIComponent(id)}`);
  }

  ship(id: string) {
    return this.http.post<Order>(`/api/orders/${encodeURIComponent(id)}/ship`, {});
  }

  stats() {
    return this.http.get<Stats>('/api/stats');
  }

  activity() {
    return this.http.get<ActivityEvent[]>('/api/activity');
  }
}
