import { Badge } from '@/components/ui/badge';
import { cn } from 'cn';
import { describeNodeStatus, type NodeOverlay } from './nodeStatus';

const toneVariants = {
  idle: 'secondary',
  muted: 'secondary',
  active: 'info',
  waiting: 'warning',
  paused: 'warning',
  done: 'success',
  error: 'destructive',
} as const;

/**
 * Fixed node-header status slot. Uses icon + short text (never color alone) and keeps the
 * selected style independent from the execution state. Statuses without a current-round slot
 * are simply absent: `overlay` is undefined and nothing is rendered.
 */
export default function NodeStatusBadge({
  overlay,
  showRound = true,
}: {
  overlay?: NodeOverlay;
  showRound?: boolean;
}) {
  if (!overlay) return null;
  const description = describeNodeStatus(overlay);
  const StatusIcon = description.icon;
  const detail = [
    description.label,
    overlay.round !== undefined ? '第 ' + overlay.round + ' 轮' : '',
    overlay.reason ?? '',
    overlay.fromLastRun ? '来自上次运行' : '',
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <Badge
      variant={toneVariants[description.tone]}
      className={cn('node-status', 'is-' + description.tone)}
      data-status={overlay.status}
      aria-label={detail}
      title={detail}
    >
      <StatusIcon aria-hidden="true" />
      <span>{description.label}</span>
      {showRound && overlay.round !== undefined && <small>第 {overlay.round} 轮</small>}
    </Badge>
  );
}
