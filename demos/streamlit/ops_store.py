"""In-memory Ops Desk data, loaded once from ../shared/orders.json.

Shared by every Streamlit session (the app wraps it in st.cache_resource), so shipping an order
in one browser tab is visible in the others. Nothing is written back to disk.
"""

from __future__ import annotations

import copy
import json
import random
import threading
import time
from datetime import datetime, timezone
from pathlib import Path

DATA_FILE = Path(__file__).resolve().parent.parent / "shared" / "orders.json"
STATUSES = ["pending", "paid", "shipped", "refunded"]
COUNTRIES = {
    "GB": "United Kingdom", "US": "United States", "IN": "India", "DE": "Germany",
    "FR": "France", "JP": "Japan", "NG": "Nigeria", "BR": "Brazil",
}


class Store:
    ACTIVITY_INTERVAL = 4.0  # seconds between generated activity events

    def __init__(self, path: Path = DATA_FILE):
        raw = json.loads(path.read_text(encoding="utf-8"))
        self.orders: list[dict] = raw["orders"]
        self.users: list[dict] = raw["users"]
        self.fx: dict = raw["fx"]
        self.by_id = {o["id"]: o for o in self.orders}
        self.lock = threading.Lock()
        self.rng = random.Random(1110)
        self.events: list[dict] = []
        self.event_seq = 0
        for o in sorted(self.orders, key=lambda o: o["createdAt"])[-8:]:
            self._push_event(self._event_text_for(o), o["createdAt"])
        self.last_event_at = time.monotonic()

    # ---- users
    def user(self, user_id: str | None) -> dict | None:
        return next((u for u in self.users if u["id"] == user_id), None)

    # ---- orders
    def query(self, status: str = "", q: str = "") -> list[dict]:
        """Orders (newest first) filtered like GET /api/orders?status=&q=."""
        status = (status or "").strip().lower()
        q = (q or "").strip().lower()
        with self.lock:
            rows = sorted(self.orders, key=lambda o: o["createdAt"], reverse=True)
        if status and status != "all":
            rows = [o for o in rows if o["status"] == status]
        if q:
            rows = [o for o in rows if q in o["id"].lower() or q in o["customer"]["name"].lower()
                    or q in o["customer"]["company"].lower()]
        return rows

    def get(self, order_id: str) -> dict | None:
        return self.by_id.get(order_id)

    def ship(self, order_id: str) -> dict | None:
        with self.lock:
            order = self.by_id.get(order_id)
            if order is not None:
                order["status"] = "shipped"
            return order

    def stats(self) -> dict:
        with self.lock:
            orders = list(self.orders)
        counted = [o for o in orders if o["status"] != "refunded"]
        revenue = round(sum(o["amount"] for o in counted), 2)
        counts = {s: sum(1 for o in orders if o["status"] == s) for s in STATUSES}
        return {**counts, "revenue": revenue,
                "avgOrder": round(revenue / len(counted), 2) if counted else 0}

    # ---- activity (same rules as GET /api/activity)
    @staticmethod
    def _event_text_for(order: dict) -> str:
        return {
            "pending": f"New order from {order['customer']['company']}",
            "paid": f"{order['id']} marked paid",
            "shipped": f"{order['id']} shipped",
            "refunded": f"{order['id']} refunded",
        }[order["status"]]

    def _push_event(self, text: str, at: str) -> None:
        self.event_seq += 1
        self.events.append({"id": f"evt_{self.event_seq}", "at": at, "text": text})
        del self.events[:-50]

    def _random_event_text(self) -> str:
        order = self.rng.choice(self.orders)
        company = order["customer"]["company"]
        first = order["customer"]["name"].split(" ")[0]
        return self.rng.choice([
            f"New order from {company}",
            f"{order['id']} marked paid",
            f"{order['id']} shipped",
            f"Refund requested for {order['id']}",
            f"{first} at {company} updated the delivery address on {order['id']}",
            f"Payment failed for {order['id']}, retrying",
            f"New order from {company}",
            f"{order['id']} picked and packed",
        ])

    def activity(self) -> list[dict]:
        """Latest 8 events, newest first; a call >=4s after the previous new event adds one."""
        with self.lock:
            now = time.monotonic()
            if now - self.last_event_at >= self.ACTIVITY_INTERVAL:
                stamp = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
                self._push_event(self._random_event_text(), stamp)
                self.last_event_at = now
            return copy.deepcopy(list(reversed(self.events[-8:])))


# ---- formatting helpers

def parse_iso(value: str) -> datetime:
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def money(value: float) -> str:
    return f"${float(value):,.2f}"


def fmt_date(value: str) -> str:
    d = parse_iso(value)
    return f"{d.day} {d.strftime('%b %Y')}"


def fmt_ago(value: str) -> str:
    secs = (datetime.now(timezone.utc) - parse_iso(value)).total_seconds()
    if secs < 45:
        return "Just now"
    if secs < 3600:
        return f"{max(1, round(secs / 60))} min ago"
    if secs < 86400:
        return f"{round(secs / 3600)} h ago"
    return fmt_date(value)
