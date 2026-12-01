// What `flutter run` prints (print/debugPrint show up here), kept per app.
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";

const KEEP = 5000;
const SHOW = 500;

export class AppLog {
  private lines: string[] = [];
  /** How many lines have ever been added, and how many were already taken. */
  private total = 0;
  private taken = 0;

  follow(stream: Readable): void {
    const decoder = new StringDecoder("utf8"); // a character can straddle chunks
    let partial = "";
    stream.on("data", (chunk: Buffer) => {
      const parts = (partial + decoder.write(chunk)).split(/\r?\n/);
      partial = parts.pop()!;
      for (const line of parts) this.add(line);
    });
    stream.on("end", () => partial && this.add(partial));
  }

  private add(line: string): void {
    this.lines.push(line);
    this.total++;
    if (this.lines.length > KEEP) this.lines.shift();
  }

  tail(count = 40): string {
    return this.lines.slice(-count).join("\n");
  }

  /** Lines since the last take(), newest kept when there are too many. */
  take(): string {
    const fresh = this.total - this.taken;
    this.taken = this.total;
    if (fresh === 0) return "";
    const shown = this.lines.slice(-Math.min(fresh, SHOW));
    const omitted = fresh - shown.length;
    return (omitted > 0 ? [`(${omitted} earlier lines omitted)`, ...shown] : shown).join("\n");
  }
}
