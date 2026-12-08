export type OrderStatus = 'pending' | 'paid' | 'shipped' | 'refunded';

export interface OrderItem {
  sku: string;
  name: string;
  qty: number;
  price: number;
}

export interface Customer {
  name: string;
  email: string;
  company: string;
}

export interface Order {
  id: string;
  customer: Customer;
  amount: number;
  currency: string;
  status: OrderStatus;
  createdAt: string;
  items: OrderItem[];
  country: string;
  channel: string;
}

export type OrderSummary = Omit<Order, 'items'>;

export interface User {
  id: string;
  name: string;
  email: string;
  role: string;
}

export interface Fx {
  base: string;
  rates: Record<string, number>;
  at: string;
}

export interface Stats {
  revenue: number;
  pending: number;
  paid: number;
  shipped: number;
  refunded: number;
  avgOrder: number;
}

export interface ActivityEvent {
  id: string;
  at: string;
  text: string;
}
