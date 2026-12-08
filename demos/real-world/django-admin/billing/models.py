from datetime import date
from decimal import Decimal

from django.db import models
from django.db.models import Sum


class Customer(models.Model):
    class Tier(models.TextChoices):
        FREE = "free", "Free"
        PRO = "pro", "Pro"
        ENTERPRISE = "enterprise", "Enterprise"

    name = models.CharField(max_length=120)
    email = models.EmailField(unique=True)
    company = models.CharField(max_length=120, blank=True)
    country = models.CharField(max_length=60)
    tier = models.CharField(max_length=20, choices=Tier.choices, default=Tier.FREE)
    is_active = models.BooleanField(default=True)
    notes = models.TextField(blank=True)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["name"]

    def __str__(self):
        return f"{self.name} ({self.company})" if self.company else self.name

    @property
    def outstanding(self):
        total = self.invoices.filter(status__in=[Invoice.Status.SENT, Invoice.Status.OVERDUE]).aggregate(s=Sum("amount"))["s"]
        return total or Decimal("0")


class Invoice(models.Model):
    class Status(models.TextChoices):
        DRAFT = "draft", "Draft"
        SENT = "sent", "Sent"
        PAID = "paid", "Paid"
        OVERDUE = "overdue", "Overdue"
        VOID = "void", "Void"

    customer = models.ForeignKey(Customer, on_delete=models.CASCADE, related_name="invoices")
    number = models.CharField(max_length=20, unique=True)
    status = models.CharField(max_length=10, choices=Status.choices, default=Status.DRAFT)
    amount = models.DecimalField(max_digits=10, decimal_places=2)
    currency = models.CharField(max_length=3, default="USD")
    issued_on = models.DateField()
    due_date = models.DateField()
    description = models.CharField(max_length=200, blank=True)

    class Meta:
        ordering = ["-issued_on", "number"]

    def __str__(self):
        return self.number

    @property
    def is_past_due(self):
        return self.status in (self.Status.SENT, self.Status.OVERDUE) and self.due_date < date.today()
