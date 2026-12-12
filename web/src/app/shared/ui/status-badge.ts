import { Component, computed, input } from '@angular/core';
import type { MovieStatus } from '../../core/api/api.types';

const STYLES: Record<MovieStatus, string> = {
  draft: 'bg-amber-50 text-amber-800 ring-amber-200',
  published: 'bg-emerald-50 text-emerald-800 ring-emerald-200',
  archived: 'bg-slate-100 text-slate-700 ring-slate-300',
};

/** Status as text (not color only — WCAG 1.4.1). */
@Component({
  selector: 'app-status-badge',
  template: `<span
    class="inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset"
    [class]="classes()"
    >{{ status() }}</span
  >`,
})
export class StatusBadge {
  readonly status = input.required<MovieStatus>();
  protected readonly classes = computed(() => STYLES[this.status()]);
}
