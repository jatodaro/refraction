export type QwenStatus = {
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
