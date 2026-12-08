from django.contrib import admin, messages
from django.db.models import Count, Q, Sum
from django.utils.html import format_html

from .models import Customer, Invoice

admin.site.site_header = "Acme Billing"
admin.site.site_title = "Acme Billing admin"
admin.site.index_title = "Billing administration"

STATUS_COLORS = {
    "draft": "#6b7280",
    "sent": "#2563eb",
    "paid": "#16a34a",
    "overdue": "#dc2626",
    "void": "#9ca3af",
}


class InvoiceInline(admin.TabularInline):
    model = Invoice
    extra = 1
    fields = ("number", "status", "amount", "currency", "issued_on", "due_date", "description")
    show_change_link = True


@admin.register(Customer)
class CustomerAdmin(admin.ModelAdmin):
    list_display = ("name", "company", "email", "country", "tier", "is_active", "invoice_count", "outstanding_total")
    list_display_links = ("name",)
    list_filter = ("tier", "is_active", "country", "created_at")
    search_fields = ("name", "email", "company")
    list_per_page = 25
    inlines = [InvoiceInline]
    fieldsets = (
        (None, {"fields": ("name", "email", "company")}),
        ("Account", {"fields": ("country", "tier", "is_active")}),
        ("Notes", {"fields": ("notes",), "classes": ("collapse",)}),
    )

    def get_queryset(self, request):
        return (
            super()
            .get_queryset(request)
            .annotate(
                _invoice_count=Count("invoices", distinct=True),
                _outstanding=Sum("invoices__amount", filter=Q(invoices__status__in=["sent", "overdue"])),
            )
        )

    @admin.display(description="Invoices", ordering="_invoice_count")
    def invoice_count(self, obj):
        return obj._invoice_count

    @admin.display(description="Outstanding", ordering="_outstanding")
    def outstanding_total(self, obj):
        return f"${obj._outstanding:,.2f}" if obj._outstanding else "-"


@admin.register(Invoice)
class InvoiceAdmin(admin.ModelAdmin):
    list_display = ("number", "customer", "status_badge", "status", "amount", "currency", "issued_on", "due_date")
    list_display_links = ("number",)
    list_editable = ("status",)
    list_filter = ("status", "currency", "due_date", "customer__tier")
    search_fields = ("number", "description", "customer__name", "customer__email", "customer__company")
    date_hierarchy = "due_date"
    list_select_related = ("customer",)
    autocomplete_fields = ("customer",)
    list_per_page = 25
    actions = ("mark_paid", "mark_overdue")

    @admin.display(description="State", ordering="status")
    def status_badge(self, obj):
        color = STATUS_COLORS.get(obj.status, "#6b7280")
        return format_html(
            '<span style="display:inline-block;padding:2px 8px;border-radius:999px;background:{};color:#fff;font-size:11px;font-weight:600">{}</span>',
            color,
            obj.get_status_display(),
        )

    @admin.action(description="Mark selected invoices as paid")
    def mark_paid(self, request, queryset):
        n = queryset.update(status=Invoice.Status.PAID)
        self.message_user(request, f"{n} invoice(s) marked as paid.", messages.SUCCESS)

    @admin.action(description="Mark selected invoices as overdue")
    def mark_overdue(self, request, queryset):
        n = queryset.update(status=Invoice.Status.OVERDUE)
        self.message_user(request, f"{n} invoice(s) marked as overdue.", messages.WARNING)
