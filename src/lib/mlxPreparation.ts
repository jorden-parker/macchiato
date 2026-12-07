import type { MlxPreparation } from "./runtimeStatus";

type Target = { baseUrl: string; model: string; connection: number };

/** A probe belongs to one uninterrupted connection, not merely a URL. */
export class MlxModelProbe {
  state: MlxPreparation | null = null;
  private attempt: Target | null = null;
  private connection = 0;
  private active: { target: Target; done: Promise<void> } | null = null;
  constructor(
    private prepare: (baseUrl: string, model: string) => Promise<void>,
    private publish: (state: MlxPreparation | null) => void,
  ) {}

  reset() {
    this.connection++;
    this.attempt = null;
    if (this.state) this.update(null);
  }

  private update(state: MlxPreparation | null) {
    this.state = state;
    this.publish(state);
  }

  async ensure(baseUrl: string, model: string, retry = false) {
    if (
      this.attempt?.baseUrl === baseUrl &&
      this.attempt.model === model &&
      !(retry && this.state?.phase === "failed")
    )
      return;
    const attempt = { baseUrl, model, connection: this.connection };
    this.attempt = attempt;
    this.update({ phase: "preparing" });
    try {
      const active = this.active;
      if (
        active &&
        active.target.connection === attempt.connection &&
        active.target.baseUrl === baseUrl &&
        active.target.model === model
      ) {
        await active.done;
      } else {
        // A reset invalidates results, but does not cancel the native call.
        if (active) {
          try {
            await active.done;
          } catch {
            // An obsolete failure must not prevent the latest request from starting.
          }
        }
        if (this.attempt !== attempt) return;
        const done = this.prepare(baseUrl, model).finally(() => {
          this.active = null;
        });
        this.active = { target: attempt, done };
        await done;
      }
      if (this.attempt === attempt) this.update({ phase: "ready" });
    } catch (err) {
      if (this.attempt === attempt)
        this.update({ phase: "failed", error: err instanceof Error ? err.message : String(err) });
    }
  }
}
