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

export interface OrderSummary {
  id: string;
  customer: Customer;
  amount: number;
  currency: string;
  status: OrderStatus;
  createdAt: string;
  country: string;
  channel: string;
}

export interface Order extends OrderSummary {
  items: OrderItem[];
}

export interface User {
  id: string;
  name: string;
  email: string;
  role: string;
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

export interface OrdersResponse {
  orders: OrderSummary[];
  total: number;
}
