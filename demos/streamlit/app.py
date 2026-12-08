"""Ops Desk - Streamlit data app (Liquid test fixture, port 5110).

Same product as the other Ops Desk demos (see ../SPEC.md): overview metrics with a live activity
feed, an orders table with search + status filter, an order detail view and a settings form.
Data comes straight from ../shared/orders.json (in memory, shared by all sessions).

Routes: /  (Overview), /orders, /orders?id=ORD-1036 (order detail), /settings.  ?as=u_2 on any page
switches the current user (and sets the demo_user cookie, like the other stacks).

DEMO_VERSION=2 ships "release 2": the Amount column becomes "Total" and moves to 3rd place, the
table/toolbar containers get different keys (so different st-key-* classes), the status badge is
rendered differently, the search placeholder becomes "Find an order", and the nav label "Orders"
becomes "Sales orders".
"""

from __future__ import annotations

import html
import os
import time
from functools import partial

import pandas as pd
import streamlit as st

from ops_store import COUNTRIES, STATUSES, Store, fmt_ago, fmt_date, money

DEMO_VERSION = 2 if os.environ.get("DEMO_VERSION", "1").strip() == "2" else 1
V2 = DEMO_VERSION == 2
ORDERS_LABEL = "Sales orders" if V2 else "Orders"
TIMEZONES = ["UTC", "Europe/London", "Europe/Berlin", "America/New_York", "America/Los_Angeles", "Asia/Kolkata", "Asia/Tokyo"]
STATUS_OPTIONS = ["All", "Pending", "Paid", "Shipped", "Refunded"]
# Badge colours: st.badge colour names (release 1) and hex pairs (release 2 pills / table chips).
BADGE_COLOR = {"pending": "orange", "paid": "blue", "shipped": "green", "refunded": "gray"}
CHIP_HEX = {"Pending": "#f79009", "Paid": "#2e90fa", "Shipped": "#17b26a", "Refunded": "#98a2b3"}
CHIP_BG = {"Pending": "#fedf89", "Paid": "#b2ddff", "Shipped": "#abefc6", "Refunded": "#e4e7ec"}
TEXT_HEX = {"Pending": "#b54708", "Paid": "#175cd3", "Shipped": "#067647", "Refunded": "#475467"}

st.set_page_config(page_title="Ops Desk", page_icon=":material/stacks:", layout="wide",
                   initial_sidebar_state="expanded")


@st.cache_resource
def get_store() -> Store:
    return Store()


store = get_store()

CSS = """
<style>
  [data-testid="stMainBlockContainer"] { padding-top: 1.6rem; padding-bottom: 3rem; max-width: 1280px; }
  [data-testid="stSidebarHeader"] { display: none; }
  [data-testid="stSidebarUserContent"] { padding-top: 1.4rem; }
  .od-brand { display: flex; align-items: center; gap: 10px; color: #fff; font-weight: 650;
              font-size: 17px; letter-spacing: -.01em; padding: 0 4px 12px; }
  .od-brand__mark { display: grid; place-items: center; width: 30px; height: 30px; border-radius: 8px;
                    background: linear-gradient(135deg, #6366f1, #4f46e5); color: #fff; font-size: 12px;
                    font-weight: 800; letter-spacing: .02em; }
  .od-release { color: #64748b; font-size: 12px; padding: 18px 6px 0; }
  .od-user { display: flex; align-items: center; justify-content: flex-end; gap: 10px; font-weight: 600; color: #101828; }
  .od-user__avatar { display: grid; place-items: center; width: 32px; height: 32px; border-radius: 50%;
                     background: #eef2ff; color: #4f46e5; font-size: 12px; font-weight: 700; }
  .st-key-od_topbar { border-bottom: 1px solid #e4e7ec; padding-bottom: .4rem; margin-bottom: .6rem; }
  .st-key-od_topbar h1 { font-size: 1.6rem; font-weight: 700; padding: .2rem 0; }
  .od-card-title { display: flex; align-items: center; justify-content: space-between; font-weight: 650;
                   font-size: 15px; color: #101828; margin: 0 0 4px; }
  .od-live { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; font-weight: 600; color: #067647; }
  .od-live::before { content: ""; width: 7px; height: 7px; border-radius: 50%; background: #17b26a; }
  .od-activity { list-style: none; margin: 0 !important; padding: 0 !important; font-size: 14px; }
  .od-activity__item { display: flex; gap: 12px; padding: 8px 0; margin: 0 !important; list-style: none; }
  .od-activity__item::marker { content: none; }
  .od-activity__item + .od-activity__item { border-top: 1px dashed #e4e7ec; }
  .od-activity__dot { width: 8px; height: 8px; margin-top: 8px; border-radius: 50%; background: #4f46e5;
                      box-shadow: 0 0 0 3px #eef2ff; flex: none; }
  .od-activity__text { margin: 0 !important; padding: 0 !important; font-weight: 500; color: #101828; line-height: 1.4; }
  .od-activity__time { font-size: 12px; color: #98a2b3; }
  .od-order-id { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 24px; font-weight: 700;
                 margin: 0; padding: 0; letter-spacing: -.02em; color: #101828; }
  .od-meta { color: #667085; font-size: 13px; margin-top: 2px; }
  .od-fields { margin: 0 !important; padding: 0 !important; font-size: 14px; }
  .od-fields__row { display: grid; grid-template-columns: 80px 1fr; gap: 12px; padding: 8px 0; margin: 0 !important; }
  .od-fields__row + .od-fields__row { border-top: 1px solid #eef0f3; }
  .od-fields dt { color: #667085; font-size: 13px; }
  .od-fields dt, .od-fields dd { margin: 0 !important; padding: 0 !important; }
  .od-fields dd { font-weight: 500; color: #101828; overflow-wrap: anywhere; }
  .od-count { color: #667085; font-size: 13px; padding: 2px 4px; }
  .od-total { text-align: right; font-weight: 700; padding: 4px 6px 0; color: #101828; }
  /* release 2 status pill */
  .od-pill { display: inline-flex; align-items: center; padding: 2px 9px; border-radius: 6px; border: 1px solid;
             font-size: 12px; font-weight: 600; line-height: 18px; }
  .od-pill--pending  { background: #fff6e5; color: #b54708; border-color: #fedf89; }
  .od-pill--paid     { background: #eff8ff; color: #175cd3; border-color: #b2ddff; }
  .od-pill--shipped  { background: #ecfdf3; color: #067647; border-color: #abefc6; }
  .od-pill--refunded { background: #f2f4f7; color: #475467; border-color: #d0d5dd; }
</style>
"""
st.html(CSS)


# ------------------------------------------------------------------ user ----

def current_user() -> dict:
    as_id = st.query_params.get("as")
    if as_id and store.user(as_id):
        st.session_state["user_id"] = as_id
        st.session_state["_set_cookie"] = as_id
    if "user_id" not in st.session_state:
        cookie = st.context.cookies.get("demo_user")
        st.session_state["user_id"] = cookie if store.user(cookie) else store.users[0]["id"]
    return store.user(st.session_state["user_id"]) or store.users[0]


def initials(name: str) -> str:
    return "".join(p[0] for p in name.split()[:2]).upper()


# ------------------------------------------------------------- helpers ----

def status_badge(status: str) -> None:
    """Detail-page status badge. Release 1: st.badge; release 2: an HTML <mark> pill."""
    label = status.capitalize()
    if V2:
        st.html(f'<mark class="od-pill od-pill--{status}" data-status="{status}">{label}</mark>', width="content")
    else:
        st.badge(label, color=BADGE_COLOR[status], width="content")


def orders_frame(rows: list[dict], amount_label: str = "Amount") -> pd.DataFrame:
    return pd.DataFrame({
        "Order": [o["id"] for o in rows],
        "Customer": [o["customer"]["name"] for o in rows],
        "Status": [o["status"].capitalize() for o in rows],
        "Channel": [o["channel"].capitalize() for o in rows],
        "Date": pd.to_datetime([o["createdAt"] for o in rows], utc=True),
        amount_label: [float(o["amount"]) for o in rows],
    })


def styled_status(df: pd.DataFrame):
    """Release 2 renders Status as coloured text (pandas Styler) instead of chip badges."""
    return df.style.map(lambda v: f"color: {TEXT_HEX.get(v, '#101828')}; font-weight: 600", subset=["Status"])


def table_config(amount_label: str) -> dict:
    status_col = (
        st.column_config.TextColumn("Status")
        if V2 else
        st.column_config.MultiselectColumn("Status", options=list(CHIP_HEX), color=list(CHIP_BG.values()))
    )
    return {
        "Order": st.column_config.TextColumn("Order"),
        "Customer": st.column_config.TextColumn("Customer"),
        "Status": status_col,
        "Channel": st.column_config.TextColumn("Channel"),
        "Date": st.column_config.DateColumn("Date", format="D MMM YYYY"),
        amount_label: st.column_config.NumberColumn(amount_label, format="dollar"),
    }


def frame_for_display(df: pd.DataFrame):
    if V2:
        return styled_status(df)
    out = df.copy()
    out["Status"] = [[s] for s in out["Status"]]  # MultiselectColumn renders list values as coloured chips
    return out


# --------------------------------------------------------------- pages ----

def overview_page() -> None:
    s = store.stats()
    cols = st.columns(4)
    cols[0].metric("Revenue", money(s["revenue"]), border=True, help="Excludes refunded orders")
    cols[1].metric("Pending", s["pending"], border=True)
    cols[2].metric("Shipped", s["shipped"], border=True)
    cols[3].metric("Average order", money(s["avgOrder"]), border=True)

    left, right = st.columns([1, 2])
    with left:
        with st.container(border=True, key="activity_card"):
            st.html('<div class="od-card-title"><span>Activity</span><span class="od-live">Live</span></div>')
            activity_feed()
    with right:
        with st.container(border=True, key="recent_card"):
            st.html('<div class="od-card-title"><span>Recent orders</span></div>')
            recent = orders_frame(store.query()[:5])
            st.dataframe(frame_for_display(recent), hide_index=True, column_config=table_config("Amount"),
                         key="recent_orders")
            st.page_link(PAGES["orders"], label=f"View all {ORDERS_LABEL.lower()}", icon=":material/arrow_forward:")


@st.fragment(run_every=5)
def activity_feed() -> None:
    """Re-renders every 5 s; each run reads the activity (which grows by one event every >=4 s)."""
    items = "".join(
        f'<li class="od-activity__item" data-event-id="{e["id"]}"><span class="od-activity__dot"></span>'
        f'<div><p class="od-activity__text">{html.escape(e["text"])}</p>'
        f'<time class="od-activity__time" datetime="{e["at"]}">{fmt_ago(e["at"])}</time></div></li>'
        for e in store.activity()
    )
    st.html(f'<ul class="od-activity">{items}</ul>')


def _open_selected(grid_key: str, ids: list[str]) -> None:
    state = st.session_state.get(grid_key)
    if not state:
        return
    sel = state.selection
    pos = sel.rows[0] if sel.rows else (sel.cells[0][0] if sel.cells else None)
    if pos is not None and 0 <= pos < len(ids):
        st.query_params["id"] = ids[pos]


def orders_page() -> None:
    order_id = st.query_params.get("id")
    if order_id:
        order_detail(order_id)
        return

    # Toolbar: search + status filter.
    if V2:
        with st.container(key="sales_filter_bar", border=True):
            with st.container(key="sales_filter_fields", horizontal=True, vertical_alignment="center"):
                q = st.text_input("Find", placeholder="Find an order", key="find_order", type="search",
                                  icon=":material/search:", live=True, label_visibility="collapsed",
                                  width=420, persist_state="session")
                status = st.selectbox("Status", STATUS_OPTIONS, key="sales_status", width=200,
                                      label_visibility="collapsed", persist_state="session")
    else:
        with st.container(key="orders_toolbar", horizontal=True, vertical_alignment="center"):
            q = st.text_input("Search", placeholder="Search orders", key="order_search", type="search",
                              icon=":material/search:", live=True, label_visibility="collapsed",
                              width=360, persist_state="session")
            status = st.selectbox("Status", STATUS_OPTIONS, key="status_filter", width=180,
                                  label_visibility="collapsed", persist_state="session")

    rows = store.query("" if status == "All" else status, q or "")
    amount_label = "Total" if V2 else "Amount"
    df = orders_frame(rows, amount_label)
    order = ["Order", "Customer", "Total", "Status", "Channel", "Date"] if V2 else \
            ["Order", "Customer", "Status", "Channel", "Date", "Amount"]
    df = df[order]
    ids = list(df["Order"])
    count = f'<div class="od-count">{len(rows)} {"order" if len(rows) == 1 else "orders"}</div>'
    grid_key = "sales_grid_table" if V2 else "orders_grid"

    def grid() -> None:
        st.dataframe(frame_for_display(df), hide_index=True, column_config=table_config(amount_label),
                     column_order=order, key=grid_key, on_select=partial(_open_selected, grid_key, ids),
                     selection_mode="single-cell", height=min(38 + 35 * max(len(rows), 1), 640),
                     placeholder="No orders match your filters.")

    if V2:
        with st.container(key="sales_grid_card", border=True):
            with st.container(key="sales_grid_wrap"):
                grid()
            st.html(count)
    else:
        with st.container(key="orders_table"):
            grid()
            st.html(count)
    st.caption("Click a row to open the order. Click a column header to sort.")


def _ship(order_id: str) -> None:
    store.ship(order_id)
    st.toast(f"{order_id} marked as shipped", icon=":material/local_shipping:")


def _back_to_list() -> None:
    st.query_params.pop("id", None)


def order_detail(order_id: str) -> None:
    # A page_link to the current page would keep ?id= in the URL, so the back link is a tertiary
    # (link-styled) button that drops the query param.
    st.button("Back to Orders", icon=":material/arrow_back:", type="tertiary", key="back_to_orders",
              on_click=_back_to_list)
    order = store.get(order_id)
    if order is None:
        st.error(f"Order {order_id} not found.", icon=":material/error:")
        return

    with st.container(key="order_header", border=True, horizontal=True, vertical_alignment="center"):
        with st.container(horizontal=True, vertical_alignment="center", gap="medium"):
            st.html(f'<h2 class="od-order-id">{order["id"]}</h2>', width="content")
            status_badge(order["status"])
        if order["status"] != "shipped":
            st.button("Mark as shipped", type="primary", icon=":material/local_shipping:", key="ship_order",
                      on_click=_ship, args=(order["id"],))
    st.html(f'<div class="od-meta">Placed {fmt_date(order["createdAt"])} · {order["channel"].capitalize()} order'
            f' · {len(order["items"])} {"item" if len(order["items"]) == 1 else "items"}</div>')

    left, right = st.columns([1, 2])
    with left:
        with st.container(border=True, key="customer_card"):
            c = order["customer"]
            country = f'{COUNTRIES.get(order["country"], order["country"])} ({order["country"]})'
            rows = "".join(
                f'<div class="od-fields__row"><dt>{k}</dt><dd>{html.escape(v)}</dd></div>'
                for k, v in [("Name", c["name"]), ("Email", c["email"]), ("Company", c["company"]), ("Country", country)]
            )
            st.html(f'<div class="od-card-title"><span>Customer</span></div><dl class="od-fields">{rows}</dl>')
    with right:
        with st.container(border=True, key="items_card"):
            st.html('<div class="od-card-title"><span>Items</span></div>')
            items = pd.DataFrame({
                "Item": [it["name"] for it in order["items"]],
                "SKU": [it["sku"] for it in order["items"]],
                "Qty": [it["qty"] for it in order["items"]],
                "Price": [float(it["price"]) for it in order["items"]],
                "Line total": [float(it["qty"] * it["price"]) for it in order["items"]],
            })
            st.dataframe(items, hide_index=True, key="items_table", column_config={
                "Price": st.column_config.NumberColumn("Price", format="dollar"),
                "Line total": st.column_config.NumberColumn("Line total", format="dollar"),
            })
            st.html(f'<div class="od-total">Order total {money(order["amount"])}</div>')


def settings_page() -> None:
    user = current_user()
    with st.form("settings_form", border=True, enter_to_submit=False, width=640):
        st.html('<div class="od-card-title"><span>Preferences</span></div>')
        st.text_input("Display name", value=user["name"], key="display_name")
        st.checkbox("Email notifications", value=True, key="email_notifications",
                    help="Get an email when an order needs attention.")
        st.selectbox("Timezone", TIMEZONES, key="timezone")
        with st.container(horizontal=True, vertical_alignment="center"):
            submitted = st.form_submit_button("Save", type="primary")
            saved = st.empty()
    if submitted:
        saved.success("Saved", icon=":material/check:", width=160)
        time.sleep(2)
        saved.empty()


# ------------------------------------------------------------ app shell ----

PAGES = {
    "overview": st.Page(overview_page, title="Overview", icon=":material/space_dashboard:", default=True),
    "orders": st.Page(orders_page, title=ORDERS_LABEL, icon=":material/receipt_long:", url_path="orders"),
    "settings": st.Page(settings_page, title="Settings", icon=":material/settings:", url_path="settings"),
}
TITLES = {"overview": "Overview", "orders": "Orders", "settings": "Settings"}

page = st.navigation(list(PAGES.values()), position="hidden")
page_key = next(k for k, p in PAGES.items() if p.url_path == page.url_path)
user = current_user()

with st.sidebar:
    st.html(
        '<div class="od-brand"><span class="od-brand__mark">OD</span>'
        '<span class="od-brand__name">Ops Desk</span></div>'
    )
    with st.container(key="od_nav"):
        st.page_link(PAGES["overview"], label="Overview", icon=":material/space_dashboard:")
        st.page_link(PAGES["orders"], label=ORDERS_LABEL, icon=":material/receipt_long:")
        st.page_link(PAGES["settings"], label="Settings", icon=":material/settings:")
    st.html(f'<div class="od-release">Release {DEMO_VERSION}.0 · Streamlit</div>')
    if st.session_state.pop("_set_cookie", None):
        # Mirror the other stacks: ?as=<user> also sets the demo_user cookie.
        st.html(f"<script>document.cookie='demo_user={user['id']}; path=/; max-age=31536000; SameSite=Lax';</script>",
                unsafe_allow_javascript=True)

title = TITLES[page_key]
if page_key == "orders" and st.query_params.get("id"):
    title = f"Order {st.query_params.get('id')}"
with st.container(key="od_topbar", horizontal=True, vertical_alignment="center"):
    st.title(title, anchor=False)
    st.html(f'<div class="od-user" title="{html.escape(user["email"])}"><span class="od-user__avatar">'
            f'{initials(user["name"])}</span><span class="od-user__name">{html.escape(user["name"])}</span></div>',
            width="content")

page.run()
