import type { BotAuthReason, TelegramSettings } from './botClient';

export type TelegramAuth = 'ok' | BotAuthReason;

export class TelegramStatus {
  lastSyncAt: number | null = null;
  lastSyncError: { at: number; message: string } | null = null;
  auth: TelegramAuth | null = null;
  settings: TelegramSettings | null = null;
  alertWallet: string | null = null;
  unlinkedWallet: string | null = null;

  setSynced(at: number, settings: TelegramSettings, wallet: string | null = null): void {
    this.lastSyncAt = at;
    this.alertWallet = wallet;
    this.unlinkedWallet = null;
    this.lastSyncError = null;
    this.auth = 'ok';
    this.settings = settings;
  }

  setSyncError(at: number, message: string): void {
    this.lastSyncError = { at, message };
  }

  /** A new key or wallet has no sync yet: what the last one left would read as its own. */
  clearSync(): void {
    this.lastSyncAt = null;
    this.lastSyncError = null;
    this.settings = null;
    this.alertWallet = null;
  }

  setUnlinkedWallet(wallet: string | null): void {
    this.unlinkedWallet = wallet;
  }

  setAuth(auth: TelegramAuth | null): void {
    this.auth = auth;
  }

  setSettings(settings: TelegramSettings | null): void {
    this.settings = settings;
  }
}
