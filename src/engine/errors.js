/** Thrown when an outcome contract or its inputs are invalid. `errors` lists every problem found. */
export class ContractError extends Error {
  constructor(errors) {
    super(`Invalid outcome contract: ${errors.join(' | ')}`);
    this.name = 'ContractError';
    this.errors = errors;
  }
}
