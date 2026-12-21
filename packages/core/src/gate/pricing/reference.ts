export function costUsd(promptTokens: number, completionTokens: number, price: { inputPerM?: number; outputPerM?: number }): number {
  return (promptTokens * (price.inputPerM ?? 0) + completionTokens * (price.outputPerM ?? 0)) / 1_000_000;
}
