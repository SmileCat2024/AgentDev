import { randomUUID } from 'node:crypto';

const HISTORY_LIMIT = 128;

type MessageSyncReply =
  | { kind: 'snapshot'; version: string }
  | { kind: 'unchanged'; version: string }
  | { kind: 'patch'; version: string; base: string; keep: number };

/** Bounded proof of unchanged prefixes for one Viewer projection. No old bodies. */
export class MessageSyncHistory {
  private readonly epoch = randomUUID();
  private revision = 0;
  private readonly prefixes: number[] = [];

  /** Record the prefix shared by the old and new window, including timestamps. */
  advance(keep: number): void {
    this.revision++;
    this.prefixes.push(keep);
    if (this.prefixes.length > HISTORY_LIMIT) this.prefixes.shift();
  }

  describe(base: string | null): MessageSyncReply {
    const version = `${this.epoch}.${this.revision}`;
    if (base === version) return { kind: 'unchanged', version };
    if (base?.startsWith(`${this.epoch}.`)) {
      const offset = base.slice(this.epoch.length + 1);
      const revision = Number(offset);
      const first = this.revision - this.prefixes.length;
      if (String(revision) === offset && Number.isSafeInteger(revision)
        && revision >= first && revision < this.revision) {
        let keep = Infinity;
        for (let i = revision - first; i < this.prefixes.length; i++) {
          keep = Math.min(keep, this.prefixes[i]);
          if (keep === 0) break;
        }
        if (keep > 0) return { kind: 'patch', base, version, keep };
      }
    }
    return { kind: 'snapshot', version };
  }
}
