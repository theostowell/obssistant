import type { ClaudianSettings } from '@/core/types/settings';
import type { FeatureHost } from '@/features/FeatureHost';
import type { DebouncedSettingsWriter } from '@/shared/settings/DebouncedSettingsWriter';

/** What a settings section needs from the settings tab that renders it. */
export interface SettingsSectionContext {
  readonly host: FeatureHost;
  /** The tab's debounced writer for text fields; it owns their drafts across re-renders. */
  readonly textEdits: DebouncedSettingsWriter<ClaudianSettings>;
  /** Re-renders the whole pane, after a change that shows or hides other controls. */
  rerender(): void;
  /** Registers the title model menu's refresh, so catalog changes reach it. */
  setTitleModelRefresher(refresh: () => void): void;
}
