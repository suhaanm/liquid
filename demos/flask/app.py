"""Ops Desk - Flask + Jinja + HTMX demo (Liquid test fixture).

Server-rendered pages; the orders table body, the filters and the Overview
activity feed update through HTMX partial swaps. Also serves the shared JSON API.
State lives in memory (loaded from ../shared/orders.json at startup).
"""

from __future__ import annotations

import copy
import json
import os
import random
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlencode

from flask import Flask, abort, g, jsonify, make_response, redirect, render_template, request, url_for

HERE = Path(__file__).resolve().parent
DATA_FILE = HERE.parent / "shared" / "orders.json"
DEMO_VERSION = 2 if os.environ.get("DEMO_VERSION", "1").strip() == "2" else 1
PORT = int(os.environ.get("PORT", "5106"))
HOST = os.environ.get("HOST", "127.0.0.1")

STATUSES = ["pending", "paid", "shipped", "refunded"]
COUNTRIES = {
    "GB": "United Kingdom", "US": "United States", "IN": "India", "DE": "Germany",
    "FR": "France", "JP": "Japan", "NG": "Nigeria", "BR": "Brazil",
}
TIMEZONES = ["UTC", "Europe/London", "Europe/Berlin", "America/New_York", "America/Los_Angeles", "Asia/Kolkata", "Asia/Tokyo"]
# Sort keys accepted by the page partials (the API documents createdAt / amount / customer).
SORT_KEYS = {
    "id": lambda o: o["id"],
    "customer": lambda o: o["customer"]["name"].lower(),
    "status": lambda o: o["status"],
    "channel": lambda o: o["channel"],
    "createdAt": lambda o: o["createdAt"],
    "amount": lambda o: o["amount"],
}
DEFAULT_DIR = {"createdAt": "desc", "amount": "desc"}


# ---------------------------------------------------------------- state ----

class Store:
    """In-memory Ops Desk state shared by the API and the pages."""

    ACTIVITY_INTERVAL = 4.0

    def __init__(self, path: Path):
        raw = json.loads(path.read_text(encoding="utf-8"))
        self.orders: list[dict] = raw["orders"]
        self.users: list[dict] = raw["users"]
        self.fx: dict = raw["fx"]
        self.by_id = {o["id"]: o for o in self.orders}
        self.lock = threading.Lock()
        self.rng = random.Random(1106)
        self.events: list[dict] = []
        self.event_seq = 0
        # Seed the feed from the 8 most recent orders (oldest first).
        for o in sorted(self.orders, key=lambda o: o["createdAt"])[-8:]:
            self._push_event(self._event_text_for(o), o["createdAt"])
        self.last_event_at = time.monotonic()

    # -- users
    def user(self, user_id: str | None) -> dict | None:
        return next((u for u in self.users if u["id"] == user_id), None)

    # -- orders
    @staticmethod
    def summary(order: dict) -> dict:
        return {k: v for k, v in order.items() if k != "items"}

    def query(self, status: str = "", q: str = "", sort: str = "createdAt", direction: str = "") -> list[dict]:
        status = (status or "").strip().lower()
        q = (q or "").strip().lower()
        sort = sort if sort in SORT_KEYS else "createdAt"
        direction = direction if direction in ("asc", "desc") else DEFAULT_DIR.get(sort, "asc")
        with self.lock:
            rows = list(self.orders)
        if status and status != "all":
            rows = [o for o in rows if o["status"] == status]
        if q:
            rows = [o for o in rows if q in o["id"].lower() or q in o["customer"]["name"].lower()
                    or q in o["customer"]["company"].lower()]
        rows.sort(key=SORT_KEYS[sort], reverse=direction == "desc")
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
        return {
            "revenue": revenue,
            "pending": counts["pending"],
            "paid": counts["paid"],
            "shipped": counts["shipped"],
            "refunded": counts["refunded"],
            "avgOrder": round(revenue / len(counted), 2) if counted else 0,
        }

    # -- activity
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
        """Latest 8 events, newest first. A call made >=4s after the previous new event adds one."""
        with self.lock:
            now = time.monotonic()
            if now - self.last_event_at >= self.ACTIVITY_INTERVAL:
                stamp = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
                self._push_event(self._random_event_text(), stamp)
                self.last_event_at = now
            return copy.deepcopy(list(reversed(self.events[-8:])))


store = Store(DATA_FILE)
app = Flask(__name__, static_folder="static", template_folder="templates")
app.json.sort_keys = False
app.json.ensure_ascii = False


# ------------------------------------------------------------- helpers ----

def parse_iso(value: str) -> datetime:
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


@app.template_filter("money")
def money(value) -> str:
    return f"${float(value):,.2f}"


@app.template_filter("date")
def fmt_date(value: str) -> str:
    d = parse_iso(value)
    return f"{d.day} {d.strftime('%b %Y')}"


@app.template_filter("datetime")
def fmt_datetime(value: str) -> str:
    d = parse_iso(value)
    return f"{d.day} {d.strftime('%b %Y, %H:%M')} UTC"


@app.template_filter("ago")
def fmt_ago(value: str) -> str:
    secs = (datetime.now(timezone.utc) - parse_iso(value)).total_seconds()
    if secs < 45:
        return "Just now"
    if secs < 3600:
        return f"{max(1, round(secs / 60))} min ago"
    if secs < 86400:
        return f"{round(secs / 3600)} h ago"
    return fmt_date(value)


@app.template_filter("country")
def fmt_country(code: str) -> str:
    return f"{COUNTRIES.get(code, code)} ({code})"


@app.template_filter("initials")
def initials(name: str) -> str:
    return "".join(p[0] for p in name.split()[:2]).upper()


def list_state(args) -> dict:
    """Normalised filter + sort state for the orders list."""
    sort = args.get("sort", "createdAt")
    sort = sort if sort in SORT_KEYS else "createdAt"
    direction = args.get("dir", "")
    direction = direction if direction in ("asc", "desc") else DEFAULT_DIR.get(sort, "asc")
    status = (args.get("status") or "").strip().lower()
    status = status if status in STATUSES else ""
    return {"q": (args.get("q") or "").strip(), "status": status, "sort": sort, "dir": direction}


def list_url(state: dict) -> str:
    params = {}
    if state["q"]:
        params["q"] = state["q"]
    if state["status"]:
        params["status"] = state["status"]
    if state["sort"] != "createdAt" or state["dir"] != "desc":
        params["sort"], params["dir"] = state["sort"], state["dir"]
    return "/orders" + (f"?{urlencode(params)}" if params else "")


def columns() -> list[dict]:
    cols = [
        {"key": "id", "label": "Order"},
        {"key": "customer", "label": "Customer"},
        {"key": "status", "label": "Status"},
        {"key": "channel", "label": "Channel"},
        {"key": "createdAt", "label": "Date"},
        {"key": "amount", "label": "Amount", "num": True},
    ]
    if DEMO_VERSION == 2:
        amount = cols.pop()
        amount["label"] = "Total"
        cols.insert(2, amount)
    return cols


def ui() -> dict:
    """Markup names that change between release 1 and release 2."""
    if DEMO_VERSION == 2:
        return {
            "orders_label": "Sales orders",
            "search_placeholder": "Find an order",
            "search_id": "order-find",
            "body_id": "sales-body",
            "count_id": "sales-count",
            "head_id": "sales-head",
            "table_id": "sales-table",
            "filters_id": "sales-filters",
        }
    return {
        "orders_label": "Orders",
        "search_placeholder": "Search orders",
        "search_id": "order-search",
        "body_id": "orders-body",
        "count_id": "orders-count",
        "head_id": "orders-head",
        "table_id": "orders-table",
        "filters_id": "orders-filters",
    }


def wants_partial() -> bool:
    return request.headers.get("HX-Request") == "true" and request.headers.get("HX-History-Restore-Request") != "true"


# ------------------------------------------------------- request hooks ----

@app.before_request
def resolve_user():
    as_id = request.args.get("as")
    g.set_user_cookie = None
    if as_id and store.user(as_id):
        g.user = store.user(as_id)
        g.set_user_cookie = as_id
    else:
        g.user = store.user(request.cookies.get("demo_user")) or store.users[0]


@app.after_request
def persist_user(response):
    if getattr(g, "set_user_cookie", None):
        response.set_cookie("demo_user", g.set_user_cookie, max_age=60 * 60 * 24 * 365, path="/", samesite="Lax")
    return response


@app.context_processor
def inject_globals():
    return {
        "demo_version": DEMO_VERSION,
        "v2": DEMO_VERSION == 2,
        "ui": ui(),
        "current_user": getattr(g, "user", store.users[0]),
    }


# ---------------------------------------------------------------- API ----

@app.get("/api/me")
def api_me():
    return jsonify(g.user)


@app.get("/api/orders")
def api_orders():
    rows = store.query(request.args.get("status", ""), request.args.get("q", ""),
                       request.args.get("sort", "createdAt"), request.args.get("dir", ""))
    return jsonify({"orders": [store.summary(o) for o in rows], "total": len(rows)})


@app.get("/api/orders/<order_id>")
def api_order(order_id):
    order = store.get(order_id)
    if order is None:
        return jsonify({"error": f"Order {order_id} not found"}), 404
    return jsonify(order)


@app.post("/api/orders/<order_id>/ship")
def api_ship(order_id):
    order = store.ship(order_id)
    if order is None:
        return jsonify({"error": f"Order {order_id} not found"}), 404
    return jsonify(order)


@app.get("/api/stats")
def api_stats():
    return jsonify(store.stats())


@app.get("/api/activity")
def api_activity():
    return jsonify(store.activity())


@app.get("/api/fx")
def api_fx():
    return jsonify(store.fx)


@app.route("/api/<path:_rest>", methods=["GET", "POST", "PUT", "PATCH", "DELETE"])
def api_not_found(_rest):
    return jsonify({"error": "Not found"}), 404


# -------------------------------------------------------------- pages ----

@app.get("/")
def overview():
    orders = store.query()
    return render_template(
        "overview.html", title="Overview", nav="overview",
        stats=store.stats(), events=store.activity(), recent=orders[:5],
    )


@app.get("/orders")
def orders_page():
    state = list_state(request.args)
    rows = store.query(state["status"], state["q"], state["sort"], state["dir"])
    return render_template("orders.html", title="Orders", nav="orders", orders=rows, state=state,
                           columns=columns(), statuses=STATUSES)


@app.get("/orders/<order_id>")
def order_page(order_id):
    order = store.get(order_id)
    if order is None:
        return render_template("not_found.html", title="Order not found", nav="orders",
                               message=f"There is no order with id {order_id}."), 404
    return render_template("order_detail.html", title=f"Order {order['id']}", nav="orders", order=order)


@app.route("/settings", methods=["GET", "POST"])
def settings_page():
    if request.method == "POST":
        if wants_partial():
            return render_template("partials/settings_status.html")
        return render_template("settings.html", title="Settings", nav="settings", timezones=TIMEZONES,
                               saved=True, form=request.form)
    return render_template("settings.html", title="Settings", nav="settings", timezones=TIMEZONES,
                           saved=False, form=None)


# ------------------------------------------------------ HTMX partials ----

@app.get("/orders/rows")
def orders_rows():
    """Table-row partial for the orders list (+ out-of-band head, sort state and count)."""
    state = list_state(request.args)
    rows = store.query(state["status"], state["q"], state["sort"], state["dir"])
    resp = make_response(render_template("partials/order_rows.html", orders=rows, state=state,
                                         columns=columns(), oob=True))
    resp.headers["HX-Push-Url"] = list_url(state)
    return resp


@app.get("/partials/activity")
def activity_partial():
    return render_template("partials/activity.html", events=store.activity())


@app.post("/orders/<order_id>/ship")
def ship_order(order_id):
    order = store.ship(order_id)
    if order is None:
        abort(404)
    if wants_partial():
        return render_template("partials/order_header.html", order=order, just_shipped=True)
    return redirect(url_for("order_page", order_id=order_id))


# ------------------------------------------------------------- errors ----

@app.errorhandler(404)
def not_found(_e):
    if request.path.startswith("/api/"):
        return jsonify({"error": "Not found"}), 404
    return render_template("not_found.html", title="Not found", nav="",
                           message="The page you were looking for does not exist."), 404


@app.errorhandler(405)
def not_allowed(_e):
    if request.path.startswith("/api/"):
        return jsonify({"error": "Method not allowed"}), 405
    return render_template("not_found.html", title="Not allowed", nav="",
                           message="That action is not allowed here."), 405


if __name__ == "__main__":
    print(f" * Ops Desk (Flask + HTMX) release {DEMO_VERSION} on http://localhost:{PORT}", flush=True)
    app.run(host=HOST, port=PORT, debug=False, threaded=True, use_reloader=False)
