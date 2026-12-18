/**
 * Which boxes Pocket Mini holds awake, and until when. instabox does not list a machine's leases,
 * so this is Pocket Mini's own memory of the ones it took. It survives a restart: the lease does too.
 */
export class LeaseBook {
  #until = new Map<string, number>();

  constructor(readonly path?: string) {}

  async load(): Promise<void> {
    if (!this.path) return;
    try {
      const data: Record<string, unknown> = JSON.parse(
        await Deno.readTextFile(this.path),
      );
      for (const [id, until] of Object.entries(data)) {
        if (typeof until === "number" && until > Date.now()) {
          this.#until.set(id, until);
        }
      }
    } catch {
      // No book yet, or an unreadable one: start empty.
    }
  }

  /** When our lease on this box ends, if one is still in force. */
  active(id: string): string | undefined {
    const until = this.#until.get(id);
    return until !== undefined && until > Date.now() ? new Date(until).toISOString() : undefined;
  }

  /** Every lease still in force, as `{id: until}`. The agent serves this to the Worker. */
  entries(): Record<string, string> {
    const held: Record<string, string> = {};
    for (const [id, until] of this.#until) {
      if (until > Date.now()) held[id] = new Date(until).toISOString();
    }
    return held;
  }

  set(id: string, expiresAt: string): void {
    this.#until.set(id, Date.parse(expiresAt));
    this.#save();
  }

  clear(id: string): void {
    this.#until.delete(id);
    this.#save();
  }

  #save(): void {
    if (!this.path) return;
    Deno.writeTextFile(
      this.path,
      JSON.stringify(Object.fromEntries(this.#until)),
    ).catch(() => {});
  }
}
