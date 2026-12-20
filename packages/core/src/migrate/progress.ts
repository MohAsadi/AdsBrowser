/** Secret-free progress of the (single) running move operation. */
export type MovePhase = 'idle' | 'preparing' | 'collecting' | 'packing' | 'sealing' | 'reading' | 'extracting' | 'applying' | 'done' | 'error' | 'aborted';
export interface MoveStatus {
  kind: 'export' | 'import' | 'restore' | 'inspect' | null;
  phase: MovePhase;
  profilesDone: number; profilesTotal: number;
  bytes: number; bytesTotal?: number;
  currentProfile?: string;
  startedAt?: number; finishedAt?: number;
  /** Fixed, secret-free message of a failed run. */
  error?: string;
}

export class MoveProgress {
  private s: MoveStatus = { kind: null, phase: 'idle', profilesDone: 0, profilesTotal: 0, bytes: 0 };
  private ac?: AbortController;
  get busy(): boolean { return !!this.ac; }
  get signal(): AbortSignal | undefined { return this.ac?.signal; }
  snapshot(): MoveStatus { return { ...this.s }; }
  begin(kind: MoveStatus['kind']): AbortSignal {
    this.ac = new AbortController();
    this.s = { kind, phase: 'preparing', profilesDone: 0, profilesTotal: 0, bytes: 0, startedAt: Date.now() };
    return this.ac.signal;
  }
  set(p: Partial<MoveStatus>): void { Object.assign(this.s, p); }
  add(bytes: number): void { this.s.bytes += bytes; }
  abort(): boolean { if (!this.ac) return false; this.ac.abort(); return true; }
  end(phase: 'done' | 'error' | 'aborted', error?: string): void {
    this.ac = undefined; this.s.phase = phase; this.s.finishedAt = Date.now(); delete this.s.currentProfile;
    if (error) this.s.error = error;
  }
}
