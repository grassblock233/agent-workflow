import type { ReactNode, ComponentProps } from 'react';
import { cn } from 'cn';
import { Badge } from '@/components/ui/badge';
import type { TeamTaskStatus } from './teamLogic';

type BadgeVariant = NonNullable<ComponentProps<typeof Badge>['variant']>;

const taskVariant: Record<TeamTaskStatus, BadgeVariant> = {
  verified: 'success',
  blocked: 'destructive',
  waiting: 'warning',
  running: 'info',
  claimed: 'info',
  unclaimed: 'secondary',
};

/** Task state badge shared by the task board and the dependency inspector. */
export function TeamTaskStatusBadge({ status }: { status: { state: TeamTaskStatus; label: string } }) {
  return (
    <Badge
      variant={taskVariant[status.state]}
      data-state={status.state}
      className={cn('team-task-status font-normal', 'is-' + status.state)}
    >
      {status.label}
    </Badge>
  );
}

const badgeTone: Record<string, BadgeVariant> = {
  neutral: 'outline',
  preview: 'warning',
  readonly: 'secondary',
  offline: 'warning',
  update: 'warning',
};

/**
 * Team record badge with semantic tone. Keeps the historical `team-badge is-<tone>` hooks so
 * existing team selectors and tests can still target the same status rows.
 */
export function TeamBadge({ tone = 'neutral', className, children }: {
  tone?: keyof typeof badgeTone;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Badge
      variant={badgeTone[tone] ?? 'outline'}
      className={cn('team-badge font-normal', tone !== 'neutral' && 'is-' + tone, className)}
    >
      {children}
    </Badge>
  );
}
