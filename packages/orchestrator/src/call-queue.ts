/**
 * Runs calls one at a time, so a tap can't interleave with an observe on the
 * same app. close() rejects everything at once, including a hung call.
 */
export class CallQueue {
  private tail: Promise<unknown> = Promise.resolve();
  private reason?: string;
  private closed: Promise<never>;
  private rejectAll!: (err: Error) => void;

  constructor() {
    this.closed = new Promise<never>((_, reject) => (this.rejectAll = reject));
    this.closed.catch(() => {});
  }

  run<T>(call: () => Promise<T> | T): Promise<T> {
    const turn = this.tail.then(() => {
      if (this.reason) throw new Error(this.reason);
      return call();
    });
    this.tail = turn.catch(() => {});
    return Promise.race([turn, this.closed]);
  }

  close(reason: string): void {
    this.reason = reason;
    this.rejectAll(new Error(reason));
  }
}
