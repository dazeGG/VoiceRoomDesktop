// Globals the shell's own pages share: classic scripts and their preload bridges.
// Files opt in to type checking with `// @ts-check` (npm run typecheck).

type VoiceRoomMarkKind = 'scan' | 'load' | 'install' | 'error' | 'lost';

interface Window {
  voiceRoomCatalog: {
    isLocale(value: unknown): boolean;
    translate(locale: string, key: string, values?: Record<string, unknown>): string;
  };
  voiceRoomI18n: {
    t(key: string, values?: Record<string, unknown>): string;
    subscribe(listener: (locale?: string) => void): () => void;
  };
  voiceRoomTheme: {
    set(theme: unknown): void;
  };
  voiceRoomMark: {
    set(node: Element, kind: VoiceRoomMarkKind, percent?: number): void;
  };
  voiceRoomUpdateGate?: {
    onState(handler: (state: any) => void): () => void;
    proceed(): Promise<unknown>;
    quit(): Promise<unknown>;
    retry(): Promise<unknown>;
  };
  voiceRoomRecovery?: {
    reload(): Promise<{ ok: boolean }>;
    openLogs(): Promise<unknown>;
  };
  voiceRoomScreenPicker?: {
    cancel(): Promise<unknown>;
    getState(): Promise<any>;
    refresh(): Promise<any>;
    select(selection: Record<string, unknown>): Promise<any>;
  };
  voiceRoomOverlay?: {
    onState(handler: (state: any) => void): () => void;
    ready(): Promise<unknown>;
    reportSize(size: { height: number; width: number }): Promise<unknown>;
  };
  voiceRoomContextMenu?: {
    onOpen(handler: (menu: any) => void): () => void;
    choose(id: string): Promise<unknown>;
    close(): Promise<unknown>;
    reportSize(size: { height: number; width: number }): Promise<unknown>;
  };
  voiceRoomPickerIcons?: { render(root?: ParentNode): void };
}
