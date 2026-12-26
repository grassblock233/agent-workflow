import { Fragment } from 'react';
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from '@/components/ui/breadcrumb';
import { cn } from 'cn';

export type CanvasCrumb = {
  key: string;
  label: string;
  title?: string;
  current?: boolean;
  onSelect: () => void;
};

/** 画布/团队/运行/编辑共用的路径面包屑：项目统一为卡片药丸，当前项使用主题浅底与主色文字。 */
const crumbClass =
  'pointer-events-auto inline-flex min-h-7 min-w-0 max-w-[18em] items-center rounded-xl border px-2.5 text-xs leading-normal shadow-sm pointer-coarse:min-h-11 pointer-coarse:min-w-11';

export function CanvasBreadcrumb({
  label,
  crumbs,
  className,
}: {
  label: string;
  crumbs: CanvasCrumb[];
  className?: string;
}) {
  return (
    <Breadcrumb className={cn('canvas-bar run-breadcrumb', className)} aria-label={label}>
      <BreadcrumbList className="gap-1 text-xs">
        {crumbs.map((crumb, index) => (
          <Fragment key={crumb.key}>
            {index > 0 && <BreadcrumbSeparator />}
            <BreadcrumbItem className="min-w-0">
              {crumb.current ? (
                <BreadcrumbPage
                  title={crumb.title ?? crumb.label}
                  className={cn(crumbClass, 'border-transparent bg-primary/10 font-semibold text-primary')}
                >
                  <span className="min-w-0 truncate">{crumb.label}</span>
                </BreadcrumbPage>
              ) : (
                <BreadcrumbLink
                  render={
                    <button
                      type="button"
                      title={crumb.title ?? crumb.label}
                      className={cn(
                        crumbClass,
                        'border-border bg-card font-normal text-foreground hover:bg-muted',
                      )}
                      onClick={crumb.onSelect}
                    />
                  }
                >
                  <span className="min-w-0 truncate">{crumb.label}</span>
                </BreadcrumbLink>
              )}
            </BreadcrumbItem>
          </Fragment>
        ))}
      </BreadcrumbList>
    </Breadcrumb>
  );
}
