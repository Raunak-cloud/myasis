export interface LowMatchesNotice {
  runLabel: string;
  reviewed: number;
  matches: number;
  submitted: number;
  preferencesSummary: string;
}

export interface LowMatchesNoticeStatus {
  shownAt: string | null;
  dismissed: boolean;
  dismissedAt: string | null;
}
