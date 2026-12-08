import { Routes } from '@angular/router';
import { NotFoundPage } from './pages/not-found/not-found';
import { OrderDetailPage } from './pages/order-detail/order-detail';
import { OrdersPage } from './pages/orders/orders';
import { OverviewPage } from './pages/overview/overview';
import { SettingsPage } from './pages/settings/settings';

export const routes: Routes = [
  { path: '', component: OverviewPage, title: 'Overview · Ops Desk', data: { heading: 'Overview' } },
  { path: 'orders', component: OrdersPage, title: 'Orders · Ops Desk', data: { heading: 'Orders' } },
  { path: 'orders/:id', component: OrderDetailPage, title: 'Order details · Ops Desk', data: { heading: 'Order details' } },
  { path: 'settings', component: SettingsPage, title: 'Settings · Ops Desk', data: { heading: 'Settings' } },
  { path: '**', component: NotFoundPage, title: 'Not found · Ops Desk', data: { heading: 'Not found' } },
];
