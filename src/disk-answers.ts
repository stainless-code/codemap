export class DiskAnswers {
  #kept: Map<string, unknown> | undefined;

  keep(): void {
    this.#kept = new Map();
  }

  forget(): void {
    this.#kept = undefined;
  }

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
