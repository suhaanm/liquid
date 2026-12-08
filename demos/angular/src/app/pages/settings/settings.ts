import { Component, DestroyRef, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { UserService } from '../../core/user.service';

@Component({
  selector: 'app-settings',
  imports: [FormsModule],
  templateUrl: './settings.html',
  styleUrl: './settings.css',
})
export class SettingsPage {
  private timer: ReturnType<typeof setTimeout> | undefined;

  readonly timezones = ['UTC', 'Europe/London', 'Europe/Berlin', 'America/New_York', 'America/Los_Angeles', 'Asia/Kolkata', 'Asia/Tokyo'];
  displayName = inject(UserService).user()?.name ?? '';
  emailNotifications = true;
  timezone = 'Europe/London';
  readonly saved = signal(false);

  constructor() {
    inject(DestroyRef).onDestroy(() => clearTimeout(this.timer));
  }

  save() {
    // No persistence needed: just confirm for two seconds.
    this.saved.set(true);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.saved.set(false), 2000);
  }
}
