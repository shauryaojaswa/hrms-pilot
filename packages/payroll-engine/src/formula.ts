/**
 * A tiny, safe, deterministic expression language for salary formulas.
 *
 * Deliberately NOT `eval` / `new Function`: formulas are authored by HR admins
 * and stored as data, so they must be parseable, dependency-analysable (for the
 * DAG) and impossible to escape into the host runtime.
 *
 * Grammar (all values are Decimal, in PAISE units for money):
 *   expr    := term (('+' | '-') term)*
 *   term    := factor (('*' | '/' | '%') factor)*
 *   factor  := ('-' | '+') factor | primary
 *   primary := NUMBER | IDENT | IDENT '(' args ')' | '(' expr ')'
 *   args    := expr (',' expr)*
 *
 * Functions: min, max, round (to paise), floor, ceil, abs.
 */
import { Decimal } from '@hrms/money';

export class FormulaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FormulaError';
  }
}

type TokenType = 'number' | 'ident' | 'op' | 'lparen' | 'rparen' | 'comma';
interface Token {
  type: TokenType;
  value: string;
  pos: number;
}

const FUNCTIONS = new Set(['min', 'max', 'round', 'floor', 'ceil', 'abs']);

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (/\d/.test(ch) || (ch === '.' && /\d/.test(source[i + 1] ?? ''))) {
      let j = i;
      while (j < source.length && /[\d.]/.test(source[j]!)) j++;
      const raw = source.slice(i, j);
      if ((raw.match(/\./g) ?? []).length > 1) {
        throw new FormulaError(`Malformed number "${raw}" at position ${i}`);
      }
      tokens.push({ type: 'number', value: raw, pos: i });
      i = j;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i;
      while (j < source.length && /[A-Za-z0-9_]/.test(source[j]!)) j++;
      tokens.push({ type: 'ident', value: source.slice(i, j), pos: i });
      i = j;
      continue;
    }
    if ('+-*/%'.includes(ch)) {
      tokens.push({ type: 'op', value: ch, pos: i });
      i++;
      continue;
    }
    if (ch === '(') {
      tokens.push({ type: 'lparen', value: ch, pos: i });
      i++;
      continue;
    }
    if (ch === ')') {
      tokens.push({ type: 'rparen', value: ch, pos: i });
      i++;
      continue;
    }
    if (ch === ',') {
      tokens.push({ type: 'comma', value: ch, pos: i });
      i++;
      continue;
    }
    throw new FormulaError(`Unexpected character "${ch}" at position ${i} in formula "${source}"`);
  }
  return tokens;
}

/**
 * Identifiers a formula READS (component codes / variables), excluding
 * function names. Used to build the dependency DAG.
 */
export function extractDependencies(source: string): string[] {
  const tokens = tokenize(source);
  const deps = new Set<string>();
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.type !== 'ident') continue;
    const next = tokens[i + 1];
    const isFunctionCall = next?.type === 'lparen';
    if (isFunctionCall) {
      if (!FUNCTIONS.has(token.value)) {
        throw new FormulaError(`Unknown function "${token.value}" in formula "${source}"`);
      }
      continue;
    }
    deps.add(token.value);
  }
  return [...deps];
}

class Parser {
  private index = 0;
  constructor(
    private readonly tokens: Token[],
    private readonly scope: Record<string, Decimal>,
    private readonly source: string,
  ) {}

  parse(): Decimal {
    const value = this.expr();
    if (this.index < this.tokens.length) {
      const token = this.tokens[this.index]!;
      throw new FormulaError(`Unexpected token "${token.value}" at position ${token.pos} in "${this.source}"`);
    }
    return value;
  }

  private peek(): Token | undefined {
    return this.tokens[this.index];
  }

  private expr(): Decimal {
    let left = this.term();
    for (;;) {
      const token = this.peek();
      if (token?.type === 'op' && (token.value === '+' || token.value === '-')) {
        this.index++;
        const right = this.term();
        left = token.value === '+' ? left.plus(right) : left.minus(right);
      } else {
        return left;
      }
    }
  }

  private term(): Decimal {
    let left = this.factor();
    for (;;) {
      const token = this.peek();
      if (token?.type === 'op' && (token.value === '*' || token.value === '/' || token.value === '%')) {
        this.index++;
        const right = this.factor();
        if ((token.value === '/' || token.value === '%') && right.isZero()) {
          throw new FormulaError(`Division by zero in formula "${this.source}"`);
        }
        left = token.value === '*' ? left.mul(right) : token.value === '/' ? left.div(right) : left.mod(right);
      } else {
        return left;
      }
    }
  }

  private factor(): Decimal {
    const token = this.peek();
    if (token?.type === 'op' && (token.value === '-' || token.value === '+')) {
      this.index++;
      const value = this.factor();
      return token.value === '-' ? value.negated() : value;
    }
    return this.primary();
  }

  private primary(): Decimal {
    const token = this.peek();
    if (!token) throw new FormulaError(`Unexpected end of formula "${this.source}"`);

    if (token.type === 'number') {
      this.index++;
      return new Decimal(token.value);
    }

    if (token.type === 'lparen') {
      this.index++;
      const value = this.expr();
      const close = this.peek();
      if (close?.type !== 'rparen') {
        throw new FormulaError(`Missing ")" in formula "${this.source}"`);
      }
      this.index++;
      return value;
    }

    if (token.type === 'ident') {
      this.index++;
      const next = this.peek();
      if (next?.type === 'lparen') {
        this.index++; // consume "("
        const args: Decimal[] = [];
        if (this.peek()?.type !== 'rparen') {
          args.push(this.expr());
          while (this.peek()?.type === 'comma') {
            this.index++;
            args.push(this.expr());
          }
        }
        if (this.peek()?.type !== 'rparen') {
          throw new FormulaError(`Missing ")" after ${token.value}(...) in "${this.source}"`);
        }
        this.index++;
        return this.call(token.value, args);
      }
      const value = this.scope[token.value];
      if (value === undefined) {
        throw new FormulaError(`Unknown identifier "${token.value}" in formula "${this.source}"`);
      }
      return value;
    }

    throw new FormulaError(`Unexpected token "${token.value}" at position ${token.pos} in "${this.source}"`);
  }

  private call(name: string, args: Decimal[]): Decimal {
    const arity = (min: number, max = min) => {
      if (args.length < min || args.length > max) {
        throw new FormulaError(`${name}() expects ${min === max ? min : `${min}-${max}`} argument(s), got ${args.length}`);
      }
    };
    switch (name) {
      case 'min':
        arity(2, 32);
        return args.reduce((a, b) => (a.lte(b) ? a : b));
      case 'max':
        arity(2, 32);
        return args.reduce((a, b) => (a.gte(b) ? a : b));
      case 'round':
        arity(1);
        return args[0]!.toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
      case 'floor':
        arity(1);
        return args[0]!.toDecimalPlaces(0, Decimal.ROUND_FLOOR);
      case 'ceil':
        arity(1);
        return args[0]!.toDecimalPlaces(0, Decimal.ROUND_CEIL);
      case 'abs':
        arity(1);
        return args[0]!.abs();
      default:
        throw new FormulaError(`Unknown function "${name}"`);
    }
  }
}

/** Evaluate a formula against a scope of Decimal values. Throws FormulaError. */
export function evaluateFormula(source: string, scope: Record<string, Decimal>): Decimal {
  if (source.trim() === '') throw new FormulaError('Empty formula');
  return new Parser(tokenize(source), scope, source).parse();
}
