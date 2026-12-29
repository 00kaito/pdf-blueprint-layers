import React from 'react';
import {APP_COMMIT, APP_VERSION} from '@/lib/version';
import {cn} from '@/lib/utils';

/** The app version (goes up with every commit); the commit hash on hover. */
export const AppVersion = ({ className }: { className?: string }) => (
  <span
    className={cn("font-mono text-[11px] text-muted-foreground select-none", className)}
    title={APP_COMMIT ? `Version ${APP_VERSION} (commit ${APP_COMMIT})` : `Version ${APP_VERSION}`}
    data-testid="app-version"
  >
    v{APP_VERSION}
  </span>
);
