export type SourceRange = { start: number; end: number };
export type ReviewWord = SourceRange & { text: string; clip: number };
export type Phrase = { first: number; last: number; reason: string };
export type TakeProposal = {
  phrases: Phrase[];
  notes: string;
  words: ReviewWord[];
};
export type ReviewStatus = {
  supported: boolean;
  limitation: string;
  launcher: string | null;
  managed: boolean;
  verified: boolean;
  progress: string;
  running: boolean;
  diskGB: number;
  memoryGB: number;
  installedGB: number;
  externalGB: number;
  downloadGB: number;
};
