/**
 * The part of DynamoDB's expression language the fakes need, so a fake table refuses a conditional write as the real
 * one does (docs/TESTING.md: the rules rest on conditional writes, and a mock that ignores the condition proves nothing).
 * It reads conditions (`attribute_exists`, `attribute_not_exists`, `begins_with`, `contains`, `size`, the comparisons,
 * `BETWEEN`, `IN`, `AND`, `OR`, `NOT`, brackets) and updates (`SET` with `+`, `-`, `if_not_exists` and `list_append`,
 * `REMOVE`, `ADD`). Anything else throws, so a fake that cannot read an expression says so instead of passing it.
 */

export type StoredItem = Record<string, unknown>;

export interface ExpressionContext {
  names?: Record<string, string>;
  values?: Record<string, unknown>;
}

const TOKEN = /<>|<=|>=|[#:]?[A-Za-z_]\w*|\d+|[()=<>,+-]/gu;
const COMPARATORS = new Set(['=', '<>', '<', '<=', '>', '>=']);
const SECTIONS = new Set(['SET', 'REMOVE', 'ADD', 'DELETE']);

function tokenize(text: string): string[] {
  const tokens = text.match(TOKEN) ?? [];
  if (tokens.join('') !== text.replaceAll(/\s+/gu, '')) {
    throw new Error(`the fake cannot read the expression: ${text}`);
  }
  return tokens;
}

/** A stream of tokens with the operands both kinds of expression share. */
class Reader {
  readonly text: string;
  private readonly tokens: string[];
  private readonly context: ExpressionContext;
  private position = 0;

  constructor(text: string, context: ExpressionContext) {
    this.text = text;
    this.tokens = tokenize(text);
    this.context = context;
  }

  atEnd(): boolean {
    return this.position >= this.tokens.length;
  }

  peek(): string | undefined {
    return this.tokens.at(this.position);
  }

  peekUpper(): string | undefined {
    return this.peek()?.toUpperCase();
  }

  take(): string {
    const token = this.peek();
    if (token === undefined) throw new Error(`the expression ends too soon: ${this.text}`);
    this.position += 1;
    return token;
  }

  expect(token: string): void {
    const taken = this.take();
    if (taken !== token) throw new Error(`expected ${token} but found ${taken} in: ${this.text}`);
  }

  /** The name an attribute token stands for, or `undefined` when the token is not a name. */
  nameOf(token: string): string | undefined {
    if (token.startsWith(':') || /^\d/u.test(token)) return undefined;
    if (!token.startsWith('#')) return token;
    const name = this.context.names?.[token];
    if (name === undefined) throw new Error(`the name ${token} has no value in: ${this.text}`);
    return name;
  }

  valueOf(token: string): unknown {
    if (!token.startsWith(':')) return undefined;
    const values = this.context.values ?? {};
    if (!(token in values)) throw new Error(`the value ${token} is missing in: ${this.text}`);
    return values[token];
  }
}

const isList = (value: unknown): value is unknown[] => Array.isArray(value);

const same = (left: unknown, right: unknown): boolean =>
  JSON.stringify(left) === JSON.stringify(right);

/** How two numbers or two strings order (below 0, 0, above 0), or `undefined` for anything else: those never order. */
function order(left: unknown, right: unknown): number | undefined {
  if (typeof left === 'number' && typeof right === 'number') return left - right;
  if (typeof left === 'string' && typeof right === 'string') {
    return Number(left > right) - Number(left < right);
  }
  return undefined;
}

const COMPARISONS: Partial<Record<string, (left: unknown, right: unknown) => boolean>> = {
  '=': (left, right) => left !== undefined && same(left, right),
  // A missing attribute is different from everything
  '<>': (left, right) => left === undefined || !same(left, right),
  '<': (left, right) => (order(left, right) ?? 1) < 0,
  '<=': (left, right) => (order(left, right) ?? 1) <= 0,
  '>': (left, right) => (order(left, right) ?? -1) > 0,
  '>=': (left, right) => (order(left, right) ?? -1) >= 0,
};

function compare(left: unknown, comparator: string, right: unknown): boolean {
  const comparison = COMPARISONS[comparator];
  if (comparison === undefined) throw new Error(`the fake cannot compare with ${comparator}`);
  return comparison(left, right);
}

/** The two-argument condition functions: the first is the stored value, the second what it is tested against. */
const TWO_ARGUMENT_FUNCTIONS: Record<string, (value: unknown, other: unknown) => boolean> = {
  begins_with: (value, other) =>
    typeof value === 'string' && typeof other === 'string' && value.startsWith(other),
  contains: (value, other) =>
    (typeof value === 'string' && typeof other === 'string' && value.includes(other)) ||
    (isList(value) && value.some((entry) => same(entry, other))),
};
const unknownFunction = (name: string) => (): never => {
  throw new Error(`the fake does not know the function ${name}`);
};
const CONDITION_FUNCTIONS = new Set([
  'attribute_exists',
  'attribute_not_exists',
  'begins_with',
  'contains',
]);

/** What ADD makes of a stored value: numbers add up and sets join. Anything else the fake refuses. */
function addedTo(name: string, current: unknown, amount: unknown): unknown {
  if (typeof amount === 'number' && (current === undefined || typeof current === 'number')) {
    return (current ?? 0) + amount;
  }
  if (amount instanceof Set && (current === undefined || current instanceof Set)) {
    return new Set([...(current ?? []), ...amount]);
  }
  throw new Error(`the fake cannot ADD that to ${name}`);
}

function sizeOf(value: unknown): number {
  if (typeof value === 'string' || Array.isArray(value)) return value.length;
  if (value instanceof Set) return value.size;
  if (value !== null && typeof value === 'object') return Object.keys(value).length;
  throw new Error('size() of something with no size');
}

/** Whether `item` (`undefined` when there is none) meets a condition or filter expression. */
export function meetsCondition(
  text: string | undefined,
  item: StoredItem | undefined,
  context: ExpressionContext
): boolean {
  if (text === undefined) return true;
  const reader = new Reader(text, context);
  const attribute = (token: string): unknown => {
    const name = reader.nameOf(token);
    return name === undefined || item === undefined ? undefined : item[name];
  };

  const operand = (): unknown => {
    const token = reader.take();
    if (token === 'size') {
      reader.expect('(');
      const value = attribute(reader.take());
      reader.expect(')');
      return value === undefined ? undefined : sizeOf(value);
    }
    if (token.startsWith(':')) return reader.valueOf(token);
    return attribute(token);
  };

  const fn = (name: string): boolean => {
    reader.expect('(');
    const value = attribute(reader.take());
    let result: boolean;
    if (name === 'attribute_exists') result = value !== undefined;
    else if (name === 'attribute_not_exists') result = value === undefined;
    else {
      reader.expect(',');
      result = (TWO_ARGUMENT_FUNCTIONS[name] ?? unknownFunction(name))(value, operand());
    }
    reader.expect(')');
    return result;
  };

  const between = (left: unknown): boolean => {
    reader.take();
    const low = operand();
    if (reader.take().toUpperCase() !== 'AND') throw new Error(`BETWEEN needs AND: ${reader.text}`);
    const high = operand();
    return compare(left, '>=', low) && compare(left, '<=', high);
  };

  const among = (left: unknown): boolean => {
    reader.take();
    reader.expect('(');
    const options = [operand()];
    while (reader.peek() === ',') {
      reader.take();
      options.push(operand());
    }
    reader.expect(')');
    return options.some((option) => compare(left, '=', option));
  };

  const primary = (): boolean => {
    const next = reader.peek();
    if (next === '(') {
      reader.take();
      const inside = or();
      reader.expect(')');
      return inside;
    }
    if (next !== undefined && CONDITION_FUNCTIONS.has(next)) {
      reader.take();
      return fn(next);
    }
    const left = operand();
    const word = reader.peekUpper();
    if (word === 'BETWEEN') return between(left);
    if (word === 'IN') return among(left);
    const comparator = reader.take();
    if (!COMPARATORS.has(comparator)) {
      throw new Error(`the fake cannot read ${comparator} in: ${reader.text}`);
    }
    return compare(left, comparator, operand());
  };

  const not = (): boolean => {
    if (reader.peekUpper() === 'NOT') {
      reader.take();
      return !not();
    }
    return primary();
  };

  const and = (): boolean => {
    let result = not();
    while (reader.peekUpper() === 'AND') {
      reader.take();
      const right = not();
      result = result && right;
    }
    return result;
  };

  function or(): boolean {
    let result = and();
    while (reader.peekUpper() === 'OR') {
      reader.take();
      const right = and();
      result = result || right;
    }
    return result;
  }

  const result = or();
  if (!reader.atEnd()) throw new Error(`the fake cannot read the end of: ${text}`);
  return result;
}

/** The item as an update expression leaves it. The input is not changed; every value is read from the old item. */
export function applyUpdate(
  text: string,
  old: StoredItem | undefined,
  context: ExpressionContext
): StoredItem {
  const reader = new Reader(text, context);
  const before: StoredItem = old ?? {};
  const after: StoredItem = { ...before };

  const nameOf = (token: string): string => {
    const name = reader.nameOf(token);
    if (name === undefined) throw new Error(`${token} is not an attribute in: ${text}`);
    return name;
  };

  const term = (): unknown => {
    const token = reader.take();
    if (token === 'if_not_exists') {
      reader.expect('(');
      const current = before[nameOf(reader.take())];
      reader.expect(',');
      const fallback = sum();
      reader.expect(')');
      return current === undefined ? fallback : current;
    }
    if (token === 'list_append') {
      reader.expect('(');
      const first = sum();
      reader.expect(',');
      const second = sum();
      reader.expect(')');
      if (!isList(first) || !isList(second)) throw new Error('list_append of a non-list');
      return [...first, ...second];
    }
    if (token.startsWith(':')) return reader.valueOf(token);
    return before[nameOf(token)];
  };

  function sum(): unknown {
    let total = term();
    while (reader.peek() === '+' || reader.peek() === '-') {
      const sign = reader.take();
      const right = term();
      if (typeof total !== 'number' || typeof right !== 'number') {
        throw new Error(`a sum of something that is not a number in: ${text}`);
      }
      total = sign === '+' ? total + right : total - right;
    }
    return total;
  }

  const setActions = (): void => {
    do {
      const name = nameOf(reader.take());
      reader.expect('=');
      after[name] = sum();
    } while (reader.peek() === ',' && reader.take() === ',');
  };

  const removeActions = (): void => {
    do {
      Reflect.deleteProperty(after, nameOf(reader.take()));
    } while (reader.peek() === ',' && reader.take() === ',');
  };

  const addActions = (): void => {
    do {
      const name = nameOf(reader.take());
      after[name] = addedTo(name, before[name], reader.valueOf(reader.take()));
    } while (reader.peek() === ',' && reader.take() === ',');
  };

  while (!reader.atEnd()) {
    const section = reader.take().toUpperCase();
    if (!SECTIONS.has(section)) throw new Error(`expected SET, REMOVE or ADD, found ${section}`);
    if (section === 'SET') setActions();
    else if (section === 'REMOVE') removeActions();
    else if (section === 'ADD') addActions();
    else throw new Error('the fake does not do DELETE');
  }
  return after;
}
