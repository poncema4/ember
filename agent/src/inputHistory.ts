// Up/Down recall of earlier inputs in this session (kept in memory only, never written to disk).

export class InputHistory {
  private readonly items: string[] = [];
  // Position while browsing: items.length means "not browsing" (the line being typed).
  private index = 0;
  private draft = "";

  constructor(private readonly limit = 200) {}

  /** Remember a submitted line (blank lines and an exact repeat of the last one are skipped). */
  push(line: string): void {
    const t = line.trim();
    if (t && this.items[this.items.length - 1] !== t) {
      this.items.push(t);
      if (this.items.length > this.limit) this.items.shift();
    }
    this.index = this.items.length;
    this.draft = "";
  }

  /** The earlier input to show after Up, or null when there is none. `current` is kept as the draft. */
  up(current: string): string | null {
    if (this.index === 0) return null;
    if (this.index === this.items.length) this.draft = current;
    this.index--;
    return this.items[this.index]!;
  }

  /** The later input after Down; past the newest one it gives back the draft. Null when not browsing. */
  down(): string | null {
    if (this.index >= this.items.length) return null;
    this.index++;
    return this.index === this.items.length ? this.draft : this.items[this.index]!;
  }

  get size(): number {
    return this.items.length;
  }
}
