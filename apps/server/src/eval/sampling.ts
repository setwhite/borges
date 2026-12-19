export const MAX_ANSWER_LENGTH = 80;

export function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export function unique<T>(values: readonly T[]): T[] {
  return [...new Set(values)];
}

export function assertCount(
  value: number,
  name: string,
  minimum: number,
): void {
  if (!Number.isInteger(value) || value < minimum) {
    throw new Error(
      `${name} must be an integer >= ${minimum}, received ${value}`,
    );
  }
}

// Keep the generator and draw order stable so the same seed reproduces the dataset.
export function createRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state += 0x6d2b79f5;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

export function shuffle<T>(values: readonly T[], random: () => number): T[] {
  const result = [...values];
  for (let index = result.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1));
    const current = result[index];
    const target = result[swap];
    if (current === undefined || target === undefined) {
      continue;
    }
    result[index] = target;
    result[swap] = current;
  }
  return result;
}
