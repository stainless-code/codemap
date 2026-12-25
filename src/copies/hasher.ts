const FIRST_PRIME = 0x01000193;
const SECOND_PRIME = 0x5bd1e995;
const PART_END = 0x1ffff;

export class Hasher {
  #first = 0x811c9dc5;
  #second = 0x2f0b4c47;

  text(text: string): this {
    for (let at = 0; at < text.length; at++) this.#mix(text.charCodeAt(at));
    this.#mix(PART_END);
    return this;
  }

  number(value: number): this {
    this.#mix(value | 0);
    this.#mix((value / 2 ** 32) | 0);
    return this;
  }

  kind(kind: number): this {
    this.#mix(kind);
    return this;
  }

  bits32(): number {
    return (this.#first ^ this.#second) >>> 0;
  }

  bits53(): number {
    return (this.#second >>> 11) * 2 ** 32 + (this.#first >>> 0);
  }

  #mix(code: number): void {
    this.#first = Math.imul(this.#first ^ code, FIRST_PRIME);
    this.#first ^= this.#first >>> 15;
    this.#second = Math.imul(this.#second ^ code, SECOND_PRIME);
    this.#second ^= this.#second >>> 13;
  }
}
