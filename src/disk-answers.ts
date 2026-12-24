/**
 * Answers that were looked up on disk. An index run asks the same questions
 * thousands of times and keeps them until it ends. Between two runs files come
 * and go without notice, so then every question goes to the disk.
 */
export class DiskAnswers {
  #kept: Map<string, unknown> | undefined;

  keep(): void {
    this.#kept = new Map();
  }

  forget(): void {
    this.#kept = undefined;
  }

  /** Looks everything up again, but keeps on keeping. */
  refresh(): void {
    if (this.#kept !== undefined) this.keep();
  }

  /** `find` has to be the only one that answers `question`. */
  get<T>(question: string, find: () => T): T {
    if (this.#kept === undefined) return find();
    if (!this.#kept.has(question)) this.#kept.set(question, find());
    return this.#kept.get(question) as T;
  }
}
